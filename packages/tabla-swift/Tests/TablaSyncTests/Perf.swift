import Foundation
import TablaCore
import TablaIntake
import Testing

@testable import TablaSync

// Size of the owner's imported library (README): 608 Spaces, 6,729 tabs.
@MainActor @Test(.enabled(if: ProcessInfo.processInfo.environment["TABLA_PERF"] == "1")) func perfLargeLibrary() async throws {
  let store = try Store(root: temp())
  let stamp: JSONValue = "1797830892999:0000:abcdefgh"
  var rows = [SyncItem]()
  var spaces = [String]()
  func row(_ type: String, _ id: String, _ fields: [String: JSONValue]) -> SyncItem {
    var p = fields
    p["fieldHlcs"] = .object(fields.mapValues { _ in stamp })
    return SyncItem(entityType: type, entityId: id, hlc: stamp.stringValue!, state: 0, payload: .object(p))
  }
  for i in 0..<608 {
    let id = ID.next()
    spaces.append(id)
    rows.append(row("space", id, ["title": .string("Space \(i)"), "color": "blue", "order": .int(Int64(i)), "groupId": .null,
      "isTemporary": false, "spaceKind": "work", "spaceKindSource": "default", "koshaSyncEnabled": false, "createdAt": 1]))
  }
  for i in 0..<6729 {
    let url = "https://example.org/page/\(i)?q=\(i)"
    rows.append(row("tab", ID.next(), ["spaceId": .string(spaces[i % 608]), "title": .string("Tab number \(i)"), "url": .string(url),
      "strictUrlKey": .string(URLKeys.strict(url)), "looseUrlKey": .string(URLKeys.loose(url)), "order": .int(Int64(i)),
      "pinned": false, "pinnedScope": "window", "keepRunning": false]))
  }
  let clock = ContinuousClock()
  var seed = store.disk
  seed.library.apply(rows)
  seed.sent = [:]
  try store.commit(seed)
  for item in store.library.syncItems() { seed.sent[item.route] = try item.fingerprint }
  try store.commit(seed)

  // What every sync cycle does before it can decide nothing is owed (Engine.sync), on the main actor.
  var t = try clock.measure {
    _ = try store.library.syncItems().filter { try store.disk.sent[$0.route] != $0.fingerprint }
  }
  print("PROBE dirty scan with nothing to send: \(t)")
  var items = [SyncItem]()
  t = clock.measure { items = store.library.syncItems() }
  print("PROBE  of which syncItems(): \(t)")
  t = try clock.measure { for i in items { _ = try i.fingerprint } }
  print("PROBE  of which fingerprints: \(t)")
  t = clock.measure { for _ in 0..<100_000 { _ = UserDefaults(suiteName: "group.probe")?.stringArray(forKey: "shareHostHistory") } }
  print("PROBE 100k App Group defaults reads (iOS does one per string field): \(t)")
  t = try clock.measure { try store.patch(.spaces, spaces[0], ["title": "Renamed"]) }
  print("PROBE one rename (commit): \(t)")
  let root = try temp()
  t = try clock.measure { try store.index(IntakeQueue(root: root)) }
  print("PROBE write spaces index: \(t)")
  let folder = try temp()
  try await store.folder(folder, key: nil)
  t = try await clock.measure { try await store.folder(folder, key: nil) }
  print("PROBE idle folder pass: \(t)")
  // Longest stretch the main actor was busy, which is what freezes the UI.
  func longestMainBlock(_ work: () async throws -> Void) async rethrows -> Duration {
    var gap = Duration.zero
    let ticker = Task { @MainActor in
      var last = clock.now
      while !Task.isCancelled {
        await Task.yield()
        let now = clock.now
        gap = max(gap, now - last)
        last = now
      }
    }
    try await work()
    ticker.cancel()
    return gap
  }
  try store.patch(.spaces, spaces[1], ["title": "Renamed again"])
  t = try await longestMainBlock { try await store.folder(folder, key: nil) }
  print("PROBE main-actor block, folder pass after an edit: \(t)")
  let fake = FakeServer()
  let server = try fake.server()
  try store.configure(server)
  var cleanSent = store.disk
  for item in store.library.syncItems() { cleanSent.sent[item.route] = try item.fingerprint; fake.put(item) }
  try store.commit(cleanSent)
  try await store.sync(server, key: nil)
  t = try await longestMainBlock { try await store.sync(server, key: nil) }
  print("PROBE main-actor block, server sync with nothing to send: \(t)")
}
