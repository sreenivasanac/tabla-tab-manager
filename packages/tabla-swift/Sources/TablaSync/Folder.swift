import Foundation
import TablaCore

extension Store {
  // Read complete peer journals each pass. HLC merge makes replay safe across iCloud replacements.
  public func folder(_ root: URL, key: Data?, allowPlainFolder: Bool = false) throws {
    let folder = FolderSyncStore(root: root, deviceId: library.deviceId)
    try folder.prepare()
    var incoming = [SyncItem]()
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
            for line in bytes[..<end].split(separator: 10) {
              if let op = try? JSON.decode(FolderSyncStore.Op.self, from: Data(line)),
                (try? SyncEnvelope.validateItem(op.item)) != nil
              {
                incoming.append(op.item)
              }
            }
          }
        } else {
          let snapshot = try JSON.decode(FolderSyncStore.Snapshot.self, from: bytes)
          guard snapshot.schemaVersion == 1 else { throw Issue.invalid }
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
      try commit(next)
    }
    if waiting > 0 { throw Issue.waiting(waiting) }
  }
}
