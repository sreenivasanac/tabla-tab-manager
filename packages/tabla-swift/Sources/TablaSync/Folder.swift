import Foundation
import TablaCore

// What one read of the peer files found. Built off the main actor.
struct FolderRead: Sendable {
  var incoming = [SyncItem]()
  var offsets = [String: Int]()
  var prefixes = [String: String]()
  // Size and modification date of each peer file read, so an unchanged file is not read again.
  var seen = [String: String]()
  var damaged = 0
  var waiting = 0

  // Read peer journals from their saved offsets and changed peer snapshots. HLC merge makes replay safe.
  static func scan(
    _ folder: FolderSyncStore, offsets: [String: Int], prefixes: [String: String],
    seen: [String: String]
  ) throws -> FolderRead {
    var read = FolderRead(offsets: offsets, prefixes: prefixes, seen: seen)
    for sub in ["ops", "snapshots"] {
      let dir = folder.root.appending(path: sub)
      for url in try FileManager.default.contentsOfDirectory(
        at: dir,
        includingPropertiesForKeys: [
          .ubiquitousItemDownloadingStatusKey, .fileSizeKey, .contentModificationDateKey,
        ])
      {
        let name = url.lastPathComponent
        let placeholder = name.hasPrefix(".") && name.hasSuffix(".icloud")
        let real = placeholder ? dir.appending(path: String(name.dropFirst().dropLast(7))) : url
        guard real.lastPathComponent.hasSuffix(sub == "ops" ? ".jsonl" : "-latest.json") else {
          continue
        }
        if real.lastPathComponent
          == (sub == "ops" ? folder.ownOpsFile : folder.ownSnapshotFile).lastPathComponent
        {
          continue
        }
        let values = try url.resourceValues(forKeys: [
          .ubiquitousItemDownloadingStatusKey, .fileSizeKey, .contentModificationDateKey,
        ])
        let status = values.ubiquitousItemDownloadingStatus
        if placeholder || (status != nil && status != .current) {
          try? FileManager.default.startDownloadingUbiquitousItem(at: real)
          read.waiting += 1
          continue
        }
        let stamp =
          "\(values.fileSize ?? -1):\(values.contentModificationDate?.timeIntervalSince1970 ?? 0)"
        if read.seen[url.path] == stamp { continue }
        var error: NSError?
        var result: Result<Data, Error>?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error) { file in
          result = Result { try Data(contentsOf: file) }
        }
        if let error { throw error }
        guard let bytes = try result?.get() else { throw Issue.invalid }
        read.seen[url.path] = stamp
        if sub == "ops" {
          // Only a newline commits a row. Replay a torn tail once its writer finishes.
          if let end = bytes.lastIndex(of: 10) {
            let path = url.path
            var start = read.offsets[path] ?? 0
            if start > end + 1 || read.prefixes[path] != JSON.sha256Hex(Data(bytes.prefix(start))) {
              start = 0
            }
            read.offsets[path] = end + 1
            read.prefixes[path] = JSON.sha256Hex(Data(bytes.prefix(end + 1)))
            for line in bytes[start..<(end + 1)].split(separator: 10) {
              if let op = try? JSON.decode(FolderSyncStore.Op.self, from: Data(line)),
                op.item.validClocks, HLC.isValid(op.item.hlc), op.item.payload.objectValue != nil,
                (0...2).contains(op.item.state), !op.item.entityId.isEmpty
              {
                read.incoming.append(op.item)
              } else {
                read.damaged += 1
              }
            }
          }
        } else {
          // A type this build does not know is kept by merge, like a journal row; only bad rows count.
          guard let snapshot = try? JSON.decode(FolderSyncStore.Snapshot.self, from: bytes),
            snapshot.schemaVersion == 1,
            snapshot.items.allSatisfy({
              $0.validClocks
                && ($0.encrypted || EntityStore(syncType: $0.entityType) == nil
                  || $0.entityFields() != nil)
            })
          else {
            read.damaged += 1
            continue
          }
          read.incoming += snapshot.items
        }
      }
    }
    return read
  }

  // Write what this phone owes the folder. Returns the fingerprints written.
  static func publish(
    _ folder: FolderSyncStore, library: Library, sent: [String: String], force: Bool
  ) throws -> [String: String] {
    let all = library.syncItems()
    var written = [String: String]()
    var dirty = [SyncItem]()
    for item in all {
      let print = try item.fingerprint
      if sent[item.route] != print {
        dirty.append(item)
        written[item.route] = print
      }
    }
    if !dirty.isEmpty || force {
      try folder.append(dirty)
      try folder.writeSnapshot(items: all, libraryHlc: library.libraryHlc, nowMs: ID.now)
      try folder.touchManifest(label: "iPhone", nowMs: ID.now)
    }
    return written
  }
}

extension Store {
  // File reads, encoding and hashing run off the main actor; only the merge and commit run on it.
  public func folder(_ root: URL, key: Data?, allowPlainFolder: Bool = false) async throws {
    guard disk.folderDetached != true else { throw Issue.folderDetached }
    guard !folderRunning else { throw CancellationError() }
    folderRunning = true
    defer { folderRunning = false }
    let version = epoch
    let folder = FolderSyncStore(root: root, deviceId: library.deviceId)
    let sameFolder = disk.folderID == root.path
    let offsets = sameFolder ? disk.offsets ?? [:] : [:]
    let prefixes = sameFolder ? disk.prefixes ?? [:] : [:]
    let seen = sameFolder ? folderSeen : [:]
    let read = try await Task.detached {
      try folder.prepare()
      return try FolderRead.scan(folder, offsets: offsets, prefixes: prefixes, seen: seen)
    }.value
    guard version == epoch else { throw CancellationError() }
    guard !read.incoming.contains(where: \.encrypted) else { throw Issue.folderFormat }
    try merge(read.incoming, key: nil)
    // Mac FolderSyncV1 has no decryptor. Never silently downgrade encrypted libraries.
    if encrypted {
      guard allowPlainFolder else { throw Issue.folderFormat }
      _ = try outbound([], key: key)
    }
    let library = self.library
    let sent = sameFolder ? disk.folderSent : [:]
    let force = !FileManager.default.fileExists(atPath: folder.ownSnapshotFile.path)
    // An unchanged library (same storage, so the comparison is cheap) owes the folder nothing.
    let unchanged = !force && sameFolder && folderPublished == library
    let written =
      unchanged
      ? [:]
      : try await Task.detached {
        try FolderRead.publish(folder, library: library, sent: sent, force: force)
      }.value
    guard version == epoch else { throw CancellationError() }
    // Re-read disk: edits made during the awaits stay, and stay dirty for the next pass.
    var next = disk
    if next.folderID != root.path {
      next.folderID = root.path
      next.folderSent = [:]
    }
    next.offsets = read.offsets
    next.prefixes = read.prefixes
    next.folderSent.merge(written) { _, new in new }
    let idle =
      written.isEmpty && next.folderID == disk.folderID && next.offsets == disk.offsets
      && next.prefixes == disk.prefixes
    if !idle { try commit(next) }
    folderSeen = read.seen
    folderPublished = library
    folderWarning =
      read.damaged == 0
      ? nil : "Skipped \(read.damaged) damaged records. Check the folder on the source device."
    if read.waiting > 0 { throw Issue.waiting(read.waiting) }
  }
}
