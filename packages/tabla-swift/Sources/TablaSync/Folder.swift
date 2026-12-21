import Foundation
import TablaCore

extension Store {
  // Read complete peer journals each pass. HLC merge makes replay safe across iCloud replacements.
  public func folder(_ root: URL, key: Data?, allowPlainFolder: Bool = false) throws {
    let folder = FolderSyncStore(root: root, deviceId: library.deviceId)
    try folder.prepare()
    var incoming = [SyncItem]()
    var offsets = disk.offsets ?? [:]
    var prefixes = disk.prefixes ?? [:]
    var damaged = 0
    var waiting = 0
    for sub in ["ops", "snapshots"] {
      let dir = root.appending(path: sub)
      for url in try FileManager.default.contentsOfDirectory(
        at: dir, includingPropertiesForKeys: [.ubiquitousItemDownloadingStatusKey])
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
        let status = try url.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
          .ubiquitousItemDownloadingStatus
        if placeholder || (status != nil && status != .current) {
          try? FileManager.default.startDownloadingUbiquitousItem(at: real)
          waiting += 1
          continue
        }
        var error: NSError?
        var result: Result<Data, Error>?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error) { file in
          result = Result { try Data(contentsOf: file) }
        }
        if let error { throw error }
        guard let bytes = try result?.get() else { throw Issue.invalid }
        if sub == "ops" {
          // Only a newline commits a row. Replay a torn tail once its writer finishes.
          if let end = bytes.lastIndex(of: 10) {
            let path = url.path
            var start = offsets[path] ?? 0
            if start > end + 1 || prefixes[path] != JSON.sha256Hex(Data(bytes.prefix(start))) { start = 0 }
            offsets[path] = end + 1
            prefixes[path] = JSON.sha256Hex(Data(bytes.prefix(end + 1)))
            for line in bytes[start..<(end+1)].split(separator: 10) {
              if let op = try? JSON.decode(FolderSyncStore.Op.self, from: Data(line)),
                op.item.validClocks, HLC.isValid(op.item.hlc), op.item.payload.objectValue != nil, (0...2).contains(op.item.state), !op.item.entityId.isEmpty
              {
                incoming.append(op.item)
              }
            }
          }
        } else {
          guard let snapshot = try? JSON.decode(FolderSyncStore.Snapshot.self, from: bytes),
            snapshot.schemaVersion == 1, snapshot.items.allSatisfy({ $0.validClocks && ($0.encrypted || $0.entityFields() != nil) })
          else { damaged += 1; continue }
          incoming += snapshot.items
        }
      }
    }
    guard !incoming.contains(where: \.encrypted) else { throw Issue.folderFormat }
    try merge(incoming, key: nil)
    // Mac FolderSyncV1 has no decryptor. Never silently downgrade encrypted libraries.
    if encrypted {
      guard allowPlainFolder else { throw Issue.folderFormat }
      _ = try outbound([], key: key)
    }
    var next = disk
    next.offsets = offsets
    next.prefixes = prefixes
    if next.folderID != root.path {
      next.folderID = root.path
      next.folderSent = [:]
    }
    let all = library.syncItems()
    let dirty = try all.filter { try next.folderSent[$0.route] != $0.fingerprint }
    if !dirty.isEmpty || !FileManager.default.fileExists(atPath: folder.ownSnapshotFile.path) {
      try folder.append(dirty)
      try folder.writeSnapshot(
        items: all, libraryHlc: library.libraryHlc, nowMs: ID.now)
      try folder.touchManifest(label: "iPhone", nowMs: ID.now)
      for item in dirty { next.folderSent[item.route] = try item.fingerprint }
    }
    try commit(next)
    folderWarning = damaged == 0 ? nil : "Skipped \(damaged) damaged snapshots. Check the folder on the source device."
    if waiting > 0 { throw Issue.waiting(waiting) }
  }
}
