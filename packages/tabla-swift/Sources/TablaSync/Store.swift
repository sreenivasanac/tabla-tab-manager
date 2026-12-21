import Foundation
import Observation
import TablaCore
import TablaIntake

struct Disk: Codable {
  var library = Library(deviceId: ID.next(), profileLabel: "iPhone")
  var drained = [String]()
  var cursor = "0", storeID: String?, origin: String?
  var blocked: [String: String]?
  var strikes: [String: Int]?
  var sent = [String: String]()
  var sample: SyncItem?
  var locked = false
  var verifiedOrigin: String?
  // nil: nothing to ask. true: another device's disable awaits confirmation. false: declined.
  var disableOffered: Bool?
  var encryptedRoutes: Set<String>?
  var offsets: [String: Int]?
  var prefixes: [String: String]?
  var folderSent = [String: String]()
  var folderID: String?
  // Set by forgetLibrary(): folder sync stays off until the person picks a folder again,
  // or the next refresh would read the removed records back from the folder's files.
  var folderDetached: Bool?
  var unsupported: [String: SyncItem]?
}
@Observable @MainActor public final class Store {
  let file: URL
  var disk: Disk
  var epoch = 0
  var running = false
  public internal(set) var folderWarning: String?
  var folderRunning = false
  var folderSeen = [String: String]()
  var folderPublished: Library?
  public var library: Library { disk.library }
  public var locked: Bool { disk.locked }
  public var encrypted: Bool { disk.sample != nil }
  public var disableOffered: Bool { disk.disableOffered == true }
  // The library key belongs to the library, not to whichever server is configured now.
  public var keyScope: String { disk.verifiedOrigin ?? disk.origin ?? "" }
  public var origin: String? { disk.origin }
  public init(root: URL) throws {
    file = root.appending(path: "phone.json")
    disk =
      FileManager.default.fileExists(atPath: file.path)
      ? try JSON.decode(Disk.self, from: Data(contentsOf: file)) : Disk()
  }
  // A failed disk write leaves the previous library, cursor and receipts together.
  func commit(_ next: Disk) throws {
    try JSON.encode(next).write(to: file, options: .atomic)
    disk = next
  }
  public func answerDisable(confirm: Bool) throws {
    guard disk.disableOffered == true else { return }
    var next = disk
    if confirm {
      next.sample = nil
      next.verifiedOrigin = nil
      next.encryptedRoutes = nil
      next.locked = false
      next.disableOffered = nil
    } else {
      // Readable copies on the server match what was sent before, so resend everything encrypted.
      next.disableOffered = false
      next.sent = [:]
    }
    try commit(next)
  }
  // The only way out of a library bound to a server that is gone. Unsynced edits are lost.
  public func forgetLibrary() throws {
    epoch += 1
    var fresh = Disk()
    fresh.folderDetached = true
    try commit(fresh)
    folderSeen = [:]
    folderPublished = nil
    folderWarning = nil
  }
  // The person picked a folder: folder sync may read and write it again.
  public func connectFolder() throws {
    guard disk.folderDetached != nil else { return }
    var next = disk
    next.folderDetached = nil
    try commit(next)
  }
  public func configure(_ server: Server?) throws {
    epoch += 1
    var next = disk
    // An unverified probe alone has not exposed any remote plaintext. Once decrypted,
    // keep that library isolated until the original server completes migration.
    if server?.origin != origin {
      if let bound = disk.verifiedOrigin, let server, server.origin != bound { throw Issue.boundLibrary }
      if disk.verifiedOrigin == nil && disk.locked {
        next.sample = nil
        next.locked = false
        next.encryptedRoutes = nil
      }
    }
    next.origin = server?.origin
    next.cursor = "0"
    next.storeID = nil
    next.sent = [:]
    next.blocked = nil
    next.strikes = nil
    try commit(next)
  }
  static func edit(
    _ lib: inout Library, _ store: EntityStore, _ id: String, _ fields: [String: JSONValue]
  ) throws {
    var clock = HLCClock(deviceId8: lib.deviceId8, seed: lib.libraryHlc)
    let stamp = clock.tick(now: ID.now)
    var row = lib.get(store, id) ?? [:]
    var clocks = row["fieldHlcs"]?.objectValue ?? [:]
    for (k, v) in fields {
      if v == .null && ["tabGroupId", "splitViewPairId"].contains(k) {
        row.removeValue(forKey: k)
      } else {
        if k == "title", let title = v.stringValue {
          var remaining = Tabla.maxTitleLength
          let bounded = title.prefix { character in
            remaining -= String(character).utf16.count
            return remaining >= 0
          }
          row[k] = ShareKey.clean(.string(String(bounded)))
        } else {
          row[k] = ShareKey.clean(v)
        }
      }
      clocks[k] = .string(stamp)
    }
    row["fieldHlcs"] = .object(clocks)
    row["id"] = .string(id)
    row["hlc"] = .string(stamp)
    lib.apply([try SyncItem(store: store, fields: row)])
  }
  public func patch(_ store: EntityStore, _ id: String, _ fields: [String: JSONValue]) throws {
    var next = disk
    guard next.library.get(store, id) != nil else { throw Issue.missing }
    try Self.edit(&next.library, store, id, fields)
    next.blocked?.removeValue(forKey: store.syncType + "/" + id)
    try commit(next)
  }
  public func updateSpace(_ original: Space, name: String, color: String, kind: String) throws {
    var changes = [String: JSONValue]()
    let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if name != original.title { changes["title"] = .string(name) }
    if color != original.color { changes["color"] = .string(color) }
    if kind != original.spaceKind {
      changes["spaceKind"] = .string(kind)
      changes["spaceKindSource"] = "user"
    }
    if !changes.isEmpty { try patch(.spaces, original.id, changes) }
  }
  public func reorder(_ ids: [String]) throws {
    var next = disk
    for (i, id) in ids.enumerated() {
      try Self.edit(&next.library, .tabs, id, ["order": .int(Int64(i))])
    }
    try commit(next)
  }
  @discardableResult public func create(
    _ title: String, color: String = "blue", kind: String? = nil, links: [(String, String)] = []
  ) throws -> String {
    let id = ID.next()
    let now = ID.now
    var next = disk
    try Self.edit(
      &next.library, .spaces, id,
      [
        "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)), "state": 0, "groupId": .null, "color": .string(color),
        "order": .int(now), "isTemporary": false, "spaceKind": .string(kind ?? "work"),
        "spaceKindSource": kind == nil ? "default" : "user", "koshaSyncEnabled": false, "createdAt": .int(now),
      ])
    for (i, link) in links.enumerated() {
      try Self.add(&next.library, ShareIntakeItem(url: link.0, title: link.1, target: id), order: i)
    }
    try commit(next)
    return id
  }
  static func add(_ library: inout Library, _ item: ShareIntakeItem, order: Int) throws {
    guard item.schemaVersion == 1, URLKeys.canOpenOnPhone(item.url) else { throw Issue.invalid }
    guard let state = library.get(.spaces, item.targetSpaceId)?["state"]?.intValue, state != 2
    else { throw Issue.missing }
    let url = item.url
    try edit(
      &library, .tabs, item.id,
      [
        "state": 0, "spaceId": .string(item.targetSpaceId),
        "title": .string(item.title), "url": .string(url),
        "strictUrlKey": .string(URLKeys.strict(url)), "looseUrlKey": .string(URLKeys.loose(url)),
        "order": .int(Int64(order)), "pinned": false, "pinnedScope": "window", "keepRunning": false,
      ])
  }
  public func accept(_ item: ShareIntakeItem) throws {
    guard !disk.drained.contains(item.id), library.get(.tabs, item.id) == nil else { return }
    var next = disk
    try Self.add(&next.library, item, order: Int(ID.now))
    next.drained = Array((next.drained + [item.id]).suffix(Tabla.drainedIntakeRetention))
    try commit(next)
  }
  public func drain(_ q: IntakeQueue) throws {
    for var item in try q.items() {
      do { try accept(item) } catch let error as Issue {
        item.lastError = error.localizedDescription
        try q.save(item, failed: true)
      }
      try q.remove(item)
    }
    try index(q)
  }
  public func index(_ q: IntakeQueue) throws {
    try JSON.encode(SpacesIndex(library)).write(to: q.index, options: .atomic)
  }
}
