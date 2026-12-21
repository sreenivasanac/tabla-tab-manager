import Foundation
import TablaCore

extension SyncItem {
  var validClocks: Bool {
    guard let clocks = payload["fieldHlcs"] else { return true }
    guard let fields = clocks.objectValue else { return false }
    return fields.values.allSatisfy { value in
      guard let stamp = value.stringValue else { return false }
      return HLC.isValid(stamp) && stamp <= hlc
    }
  }
  var fingerprint: String { get throws { JSON.sha256Hex(try JSON.canonical(self)) } }
}
extension Store {
  public var blocked: Int { disk.blocked?.count ?? 0 }
  public func retryBlocked() throws {
    var next = disk
    next.blocked = nil
    next.strikes = nil
    try commit(next)
  }
  public func unlock(_ secret: String) async throws -> Data {
    guard let sample = disk.sample, let salt = sample.payload["saltB64"]?.stringValue else {
      throw Issue.locked
    }
    let version = epoch
    let key = try await Cipher.derive(secret, salt: salt)
    guard version == epoch, disk.sample == sample, (try? sample.opened(key)) != nil else {
      throw Issue.locked
    }
    var next = disk
    next.locked = false
    try commit(next)
    return key
  }
  // Persist the encrypted probe even after unlocking, so loss of the Keychain entry is recoverable.
  // offerDisable is written in the same commit as the cursor: a separate later write could fail
  // and leave the cursor past the readable rows, so the offer would never be made again.
  func merge(
    _ items: [SyncItem], key: Data?, cursor: String? = nil, generation: String? = nil,
    offerDisable: Bool = false
  ) throws {
    // Nothing to apply and no cursor to advance: skip rewriting the whole library file.
    if items.isEmpty && cursor == nil { return }
    var next = disk
    // Encrypted rows after a declined disable mean the library is consistent again.
    if next.disableOffered == false && items.contains(where: \.encrypted) { next.disableOffered = nil }
    var plain = [SyncItem]()
    var known = [SyncItem]()
    for wire in items {
      var item = wire
      if wire.encrypted {
        guard let key, let opened = try? wire.opened(key) else {
          var lock = disk
          if lock.sample == nil {
            lock.sent = [:]
            lock.folderSent = [:]
            lock.blocked = nil
            lock.strikes = nil
          }
          lock.sample = wire
          lock.locked = true
          try commit(lock)
          epoch += 1
          throw Issue.locked
        }
        if next.sample == nil {
          next.sent = [:]
          next.blocked = nil
          next.strikes = nil
          next.folderSent = [:]
        }
        next.verifiedOrigin = disk.origin
        next.encryptedRoutes = (next.encryptedRoutes ?? []).union([wire.route])
        next.sample = wire
        next.locked = false
        item = opened
      }
      item.payload = ShareKey.clean(item.payload)
      guard item.validClocks else { throw Issue.invalid }
      if EntityStore(syncType: wire.entityType) == nil {
        guard HLC.isValid(wire.hlc), (0...2).contains(wire.state), item.payload.objectValue != nil,
          !wire.entityId.isEmpty
        else { throw Issue.invalid }
        if next.unsupported == nil { next.unsupported = [:] }
        next.unsupported?[wire.route] = wire.encrypted ? wire : item
        continue
      }
      known.append(wire)
      guard item.entityFields() != nil else { throw Issue.invalid }
      plain.append(item)
    }
    next.library.apply(plain)
    if let cursor {
      next.cursor = cursor
      next.storeID = generation
      for (wire, item) in zip(known, plain) where wire.encrypted == (next.sample != nil) {
        next.sent[item.route] = try item.fingerprint
      }
    }
    if offerDisable { next.disableOffered = true }
    try commit(next)
  }
  func outbound(_ items: [SyncItem], key: Data?) throws -> [SyncItem] {
    guard let probe = disk.sample else { return items }
    // Sends stay paused until the person answers on this phone.
    if disk.disableOffered == true { throw Issue.confirmDisable }
    guard !locked, let key, let salt = probe.payload["saltB64"]?.stringValue, !salt.isEmpty,
      (try? probe.opened(key)) != nil
    else {
      var lock = disk
      lock.locked = true
      try commit(lock)
      throw Issue.locked
    }
    return try items.map { try $0.sealed(key, salt: salt) }
  }
  func pull(_ server: Server, key: Data?, version: Int) async throws {
    while true {
      let page = try await server.call(
        "/api/v1/sync/pull?cursor=" + disk.cursor + "&limit=" + String(Tabla.syncPullLimit))
      guard version == epoch else { throw CancellationError() }
      guard page["schemaVersion"] == 1, let cursor = page["serverCursor"]?.stringValue,
        let seq = UInt64(cursor), let more = page["hasMore"]?.boolValue, let rows = page["items"]
      else { throw Issue.invalid }
      let generation = page["storeId"]?.stringValue
      if (disk.storeID != nil && generation != disk.storeID) || seq < (UInt64(disk.cursor) ?? 0) {
        var next = disk
        next.cursor = "0"
        next.storeID = nil
        next.sent = [:]
        next.blocked = nil
        next.strikes = nil
        try commit(next)
        continue
      }
      guard !more || cursor != disk.cursor else { throw Issue.invalid }
      let changes = try JSON.decode([SyncItem].self, from: JSON.encode(rows))
      // configure() clears storeID, so a first pull after "Save and test" checks too.
      if let sample = disk.sample, disk.disableOffered == nil, generation != nil,
        disk.storeID == nil || generation == disk.storeID,
        changes.contains(where: { !$0.encrypted }) {
        // Incremental pages cannot distinguish mixed data from completed disable.
        var scan = "0"
        var replacements = Set<String>()
        var complete = true
        repeat {
          let full = try await server.call("/api/v1/sync/pull?cursor=" + scan + "&limit=" + String(Tabla.syncPullLimit))
          guard version == epoch else { throw CancellationError() }
          guard full["schemaVersion"] == 1, full["storeId"]?.stringValue == generation,
            let end = full["serverCursor"]?.stringValue, let number = UInt64(end),
            let hasMore = full["hasMore"]?.boolValue, let data = full["items"],
            !hasMore || number > (UInt64(scan) ?? 0) else { throw Issue.invalid }
          let batch = try JSON.decode([SyncItem].self, from: JSON.encode(data))
          for row in batch {
            guard !row.encrypted else { complete = false; break }
            guard row.validClocks else { throw Issue.invalid }
            // A newer client's type cannot be field-checked here, but its readable row still
            // replaces an encrypted one; merge() validates it before applying.
            if EntityStore(syncType: row.entityType) != nil {
              guard row.entityFields() != nil else { throw Issue.invalid }
            }
            replacements.insert(row.route)
          }
          scan = end
          if !hasMore || !complete { break }
        } while true
        let required = (disk.encryptedRoutes ?? []).union([sample.route])
        // The server sees routes in clear and could forge this, so only the person can confirm it.
        if complete && required.isSubset(of: replacements) && !more && scan == cursor {
          try merge(changes, key: key, cursor: cursor, generation: generation, offerDisable: true)
          return
        }
      }
      try merge(changes, key: key, cursor: cursor, generation: generation)
      if !more { return }
    }
  }
  // A receipt names the sent version. A concurrent edit has a different fingerprint and remains dirty.
  func acknowledge(_ reply: JSONValue, batch: [SyncItem]) throws -> Bool {
    guard let seq = reply["serverCursor"]?.stringValue, UInt64(seq) != nil,
      let rejects = reply["rejected"]?.arrayValue, let conflicts = reply["conflicts"]?.arrayValue,
      reply["accepted"]?.intValue == batch.count - rejects.count - conflicts.count
    else { throw Issue.invalid }
    var pending = Dictionary(uniqueKeysWithValues: batch.map { ($0.route, $0) })
    var next = disk
    var blockedItems = disk.blocked ?? [:]
    var strikes = disk.strikes ?? [:]
    for (index, row) in (rejects + conflicts).enumerated() {
      guard let type = row["entityType"]?.stringValue, let id = row["entityId"]?.stringValue,
        let match = pending.removeValue(forKey: type + "/" + id)
      else { throw Issue.invalid }
      if index >= rejects.count {
        guard let other = row["serverItem"],
          let conflict = try? JSON.decode(SyncItem.self, from: JSON.encode(other)),
          (try? SyncEnvelope.validateItem(conflict)) != nil
        else { throw Issue.invalid }
        guard other["entityId"]?.stringValue == id, other["entityType"]?.stringValue == type else {
          throw Issue.invalid
        }
      } else {
        guard row["hlc"]?.stringValue == match.hlc, let code = row["code"]?.stringValue,
          ["conflict", "invalid", "too_large", "schema"].contains(code),
          row["message"]?.stringValue != nil
        else { throw Issue.invalid }
        let version = try match.fingerprint
        if code == "invalid" { strikes[version, default: 0] += 1 }
        if code == "too_large" || code == "schema"
          || strikes[version, default: 0] >= Tabla.syncInvalidStrikes
        {
          blockedItems[match.route] = version
        }
      }
    }
    next.strikes = strikes
    for item in pending.values {
      next.sent[item.route] = try item.fingerprint
      // An accepted version supersedes a block on an older one, which would otherwise be
      // reported as rejected on every later sync.
      blockedItems.removeValue(forKey: item.route)
    }
    next.blocked = blockedItems
    try commit(next)
    if !rejects.isEmpty { throw Issue.rejected }
    return !conflicts.isEmpty
  }
  // Records whose current version was neither acknowledged nor blocked, parents first.
  nonisolated static func owed(_ library: Library, sent: [String: String], blocked: [String: String])
    throws -> [SyncItem]
  {
    let order = ["group", "space", "tabGroup", "tab"]
    return try library.syncItems().filter { item in
      let version = try item.fingerprint
      return sent[item.route] != version && blocked[item.route] != version
    }.sorted {
      (order.firstIndex(of: $0.entityType) ?? 4) < (order.firstIndex(of: $1.entityType) ?? 4)
    }
  }
  public func sync(_ server: Server, key: Data?) async throws {
    guard !running, server.origin == origin else { throw CancellationError() }
    running = true
    defer { running = false }
    let version = epoch
    try await pull(server, key: key, version: version)
    if disk.disableOffered == true { throw Issue.confirmDisable }
    for _ in 0..<Tabla.syncMaxRounds {
      // Encoding and hashing the whole library runs off the main actor so edits stay responsive.
      let snapshot = library, sent = disk.sent, held = disk.blocked ?? [:]
      let dirty = try await Task.detached { try Store.owed(snapshot, sent: sent, blocked: held) }.value
      guard version == epoch else { throw CancellationError() }
      if dirty.isEmpty {
        if blocked > 0 { throw Issue.rejected }
        return
      }
      var start = 0
      var limit = Tabla.syncPullLimit
      while start < dirty.count {
        guard version == epoch else { throw CancellationError() }
        let batch = Array(dirty[start...].prefix(limit))
        let wire = try outbound(batch, key: key)
        let request: JSONValue = [
          "schemaVersion": 1, "deviceId": .string(library.deviceId), "batchId": .string(ID.next()),
          "baseServerCursor": .string(disk.cursor),
          "items": try JSON.value(from: JSON.encode(wire)),
        ]
        let body = try JSON.encode(request)
        do {
          guard body.count <= Tabla.syncPushMaxBytes else { throw Issue.http(413) }
          let response = try await server.call("/api/v1/sync/push", body)
          guard epoch == version else { throw CancellationError() }
          if try acknowledge(response, batch: batch) { break }
          start += batch.count
        } catch Issue.http(413) {
          guard epoch == version else { throw CancellationError() }
          guard batch.count > 1 else {
            var next = disk
            var blockedItems = disk.blocked ?? [:]
            blockedItems[batch[0].route] = try batch[0].fingerprint
            next.blocked = blockedItems
            try commit(next)
            throw Issue.oversize
          }
          limit = batch.count / 2
        }
      }
      try await pull(server, key: key, version: version)
    }
    throw Issue.rejected
  }
}
