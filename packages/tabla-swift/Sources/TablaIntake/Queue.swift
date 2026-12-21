import Foundation
import TablaCore

public struct ShareIntakeItem: Codable, Sendable, Equatable, Identifiable {
  public let schemaVersion: Int, id: String, url: String, title: String, createdAt: Int64
  public var targetSpaceId: String
  public var lastError: String?
  public init(url: String, title: String, target: String, id: String = TablaCore.ID.next()) {
    self.id = id
    schemaVersion = 1
    createdAt = TablaCore.ID.now
    targetSpaceId = target
    self.url = ShareKey.clean(.string(url)).stringValue ?? ""
    self.title = ShareKey.clean(.string(title)).stringValue ?? ""
  }
}
public struct Destination: Codable, Sendable, Identifiable {
  public let id: String, title: String, color: String, spaceKind: String, tabCount: Int,
    groupTitle: String?, groupId: String?, archived: Bool
  public let groupOrder: Double?
  // A Space whose group is missing or deleted shows at the top level, as on desktop.
  public init(_ s: Space, count: Int, group: String?, groupOrder: Double? = nil) {
    id = s.id
    title = s.title
    color = s.color
    spaceKind = s.spaceKind
    tabCount = count
    groupTitle = group
    groupId = group == nil ? nil : s.groupId
    archived = s.state == 1
    self.groupOrder = group == nil ? nil : groupOrder
  }
}
public struct SpacesIndex: Codable, Sendable {
  public let schemaVersion: Int, updatedAt: Int64, spaces: [Destination]
  public init(_ library: Library) {
    schemaVersion = 1
    updatedAt = TablaCore.ID.now
    let counts = Dictionary(
      grouping: library.all(.tabs).filter { $0["state"] == 0 },
      by: { $0["spaceId"]?.stringValue ?? "" })
    // Unsaved windows (isTemporary) are not save or move targets; desktop clears them in bulk.
    spaces = library.spaces().filter { !$0.isTemporary }.map { s in
      let group = s.groupId.flatMap { library.get(.spaceGroups, $0) }.flatMap { $0["state"] == 0 ? $0 : nil }
      return Destination(
        s, count: counts[s.id]?.count ?? 0, group: group?["title"]?.stringValue,
        groupOrder: group?["order"]?.doubleValue)
    }
  }
  // Where a save or move may go: archived Spaces only show under Search > Archived.
  public var targets: [Destination] { spaces.filter { !$0.archived } }
  // Ungrouped Spaces first, then groups in desktop order, as the desktop sidebar lists them.
  public func sections(_ rows: [Destination]) -> [[Destination]] {
    Dictionary(grouping: rows, by: { $0.groupId ?? "" }).values.sorted { a, b in
      let x = a[0], y = b[0]
      if (x.groupId == nil) != (y.groupId == nil) { return x.groupId == nil }
      return (x.groupOrder ?? 0, x.groupId ?? "") < (y.groupOrder ?? 0, y.groupId ?? "")
    }
  }
}
public struct IntakeQueue: Sendable {
  public let root: URL
  public init(root: URL) { self.root = root }
  public var index: URL { root.appending(path: "spaces-index.json") }
  private var pending: URL { root.appending(path: "pending-share.json") }
  private func folder(_ failed: Bool) -> URL {
    root.appending(path: failed ? "intake-failed" : "intake")
  }
  private func file(_ item: ShareIntakeItem, _ failed: Bool) throws -> URL {
    guard item.id.wholeMatch(of: /[0-7][0-9A-HJKMNP-TV-Z]{25}/) != nil else {
      throw CocoaError(.fileReadCorruptFile)
    }
    return folder(failed).appending(path: item.id + ".json")
  }
  // Coordinate the verification too, so a foreground drain cannot unlink a just-written record.
  private func coordinated<T>(_ url: URL, _ body: (URL) throws -> T) throws -> T {
    var failure: NSError?
    var result: Result<T, Error>?
    NSFileCoordinator().coordinate(writingItemAt: url, options: [], error: &failure) { u in
      result = Result { try body(u) }
    }
    if let failure { throw failure }
    guard let result else { throw CocoaError(.fileWriteUnknown) }
    return try result.get()
  }
  private func put(_ data: Data, _ url: URL) throws {
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try coordinated(url) { u in
      #if os(iOS)
        try data.write(to: u, options: [.atomic, .completeFileProtection])
      #else
        try data.write(to: u, options: .atomic)
      #endif
      guard try Data(contentsOf: u) == data else { throw CocoaError(.fileWriteUnknown) }
    }
  }
  public func save(_ item: ShareIntakeItem, failed: Bool = false) throws {
    try put(JSON.encode(item), file(item, failed))
  }
  public func remove(_ item: ShareIntakeItem, failed: Bool = false) throws {
    try coordinated(file(item, failed)) { try FileManager.default.removeItem(at: $0) }
  }
  // Keep damaged data for recovery, but acknowledge each notice only once.
  public func acknowledgeDamage() throws {
    let dir = folder(true)
    // No failed save has ever been written, so there is nothing to acknowledge.
    guard FileManager.default.fileExists(atPath: dir.path) else { return }
    for url in try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
      where url.pathExtension == "damaged" {
      try FileManager.default.moveItem(at: url, to: url.appendingPathExtension("seen"))
    }
  }
  public func quarantinedCount() throws -> Int {
    let dir = folder(true)
    guard FileManager.default.fileExists(atPath: dir.path) else { return 0 }
    return try FileManager.default.contentsOfDirectory(atPath: dir.path).filter {
      $0.hasSuffix(".damaged")
    }.count
  }
  public func items(failed: Bool = false) throws -> [ShareIntakeItem] {
    let dir = folder(failed)
    guard FileManager.default.fileExists(atPath: dir.path) else { return [] }
    return try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "json" }.compactMap { url -> ShareIntakeItem? in
        // Protected files can be temporarily unavailable. Retry those on the next drain.
        guard let bytes = try? Data(contentsOf: url) else { return nil }
        if let item = try? JSON.decode(ShareIntakeItem.self, from: bytes),
          (try? file(item, failed).lastPathComponent) == url.lastPathComponent
        {
          return item
        }
        if !failed {
          let quarantine = folder(true)
          try? FileManager.default.createDirectory(
            at: quarantine, withIntermediateDirectories: true)
          try? FileManager.default.moveItem(
            at: url, to: quarantine.appending(path: url.lastPathComponent + ".damaged"))
        }
        return nil
      }.sorted { $0.createdAt < $1.createdAt }
  }
  // Share links wait in one file as a list, oldest first, so a second share made before Tabla
  // opens does not replace the first. A single string is the older one-link format.
  // Read errors throw (a protected file can be unreadable for now); only bytes that were read
  // but do not decode count as damage, which returns nil.
  private func links(_ u: URL) throws -> [String]? {
    guard FileManager.default.fileExists(atPath: u.path) else { return [] }
    let bytes = try Data(contentsOf: u)
    return (try? JSON.decode([String].self, from: bytes))
      ?? (try? JSON.decode(String.self, from: bytes)).map { [$0] }
  }
  private func write(_ links: [String], _ u: URL) throws {
    guard !links.isEmpty else { return try FileManager.default.removeItem(at: u) }
    let data = try JSON.encode(links)
    #if os(iOS)
      try data.write(to: u, options: [.atomic, .completeFileProtection])
    #else
      try data.write(to: u, options: .atomic)
    #endif
  }
  public func handoff(_ link: String) throws {
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try coordinated(pending) { u in
      // A damaged file cannot be read back, so the new link starts a fresh list.
      let waiting = try links(u) ?? []
      try write(waiting.contains(link) ? waiting : waiting + [link], u)
      guard try links(u)?.contains(link) == true else { throw CocoaError(.fileWriteUnknown) }
    }
  }
  public func takeShare() throws -> String? {
    guard FileManager.default.fileExists(atPath: pending.path) else { return nil }
    return try coordinated(pending) { u in
      guard let waiting = try links(u) else {
        try FileManager.default.removeItem(at: u)
        throw CocoaError(.fileReadCorruptFile)
      }
      guard let first = waiting.first else {
        try write([], u)
        return nil
      }
      try write(Array(waiting.dropFirst()), u)
      return first
    }
  }
}
