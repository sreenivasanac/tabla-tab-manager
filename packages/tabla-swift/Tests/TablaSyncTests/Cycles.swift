import Foundation
import TablaCore
import TablaIntake
import Testing

@testable import TablaSync

@MainActor @Test func lockPersistsWithoutCursorAdvance() async throws {
  let root = try temp()
  let store = try Store(root: root)
  let item = SyncItem(
    entityType: "space", entityId: "01JFGOLDENSPACE00000000001", hlc: "1766000000000:0000:dev00001",
    state: 0, encrypted: true, payload: try fixture("golden-encrypted"))
  #expect(throws: Issue.self) { try store.merge([item], key: nil, cursor: "4", generation: "a") }
  let reopened = try Store(root: root)
  #expect(reopened.locked)
  #expect(reopened.disk.cursor == "0")
  await #expect(throws: Issue.self) { try await reopened.unlock("wrong") }
  let key = try await reopened.unlock("correct horse battery staple")
  try reopened.merge([item], key: key, cursor: "4", generation: "a")
  #expect(reopened.disk.cursor == "4")
  #expect(reopened.library.get(.spaces, item.entityId)?["title"] == "Reading list")
}
@MainActor @Test func folderPeers() async throws {
  let a = try Store(root: temp())
  let b = try Store(root: temp())
  let dir = try temp()
  let id = try a.create("From Mac")
  try await a.folder(dir, key: nil)
  try await b.folder(dir, key: nil)
  #expect(b.library.spaces().first?.id == id)
  try Data().write(to: dir.appending(path: "ops/.DEVICE.jsonl.icloud"))
  try Data().write(to: dir.appending(path: "snapshots/.DEVICE-latest.json.icloud"))
  await #expect(throws: Issue.self) { try await b.folder(dir, key: nil) }
}
@MainActor @Test(.enabled(if: ProcessInfo.processInfo.environment["TABLA_TEST_PORT"] != nil))
func roundTrip() async throws {
  let server = try Server(
    "http://127.0.0.1:" + ProcessInfo.processInfo.environment["TABLA_TEST_PORT"]!,
    token: "local-integration-only")
  let a = try Store(root: temp())
  let b = try Store(root: temp())
  try a.configure(server)
  try b.configure(server)
  let id = try a.create("Reading")
  try a.accept(ShareIntakeItem(url: "https://example.org/a", title: "Example", target: id))
  try await a.sync(server, key: nil)
  try await b.sync(server, key: nil)
  #expect(b.library.tabs(of: id).count == 1)
  try b.patch(.spaces, id, ["title": "Reading together"])
  try await b.sync(server, key: nil)
  try await a.sync(server, key: nil)
  let s = try #require(a.library.spaces().first { $0.id == id })
  #expect(s.title == "Reading together")
  let link = try await server.share(s, tabs: a.library.tabs(of: id), days: 30, passcode: "123456")
  #expect(try await Server.preview(link) == nil)
  #expect(
    try await Server.preview(link, passcode: "123456")?.links.first?.0 == "https://example.org/a")
}

@MainActor @Test func ackIsVersionSpecific() throws {
  let store = try Store(root: temp())
  let id = try store.create("Original")
  let batch = store.library.syncItems()
  try store.patch(.spaces, id, ["title": "Newer"])
  let foreign: JSONValue = [
    "accepted": 0, "serverCursor": "1",
    "rejected": [
      ["entityId": "other", "entityType": "space", "hlc": .string(batch[0].hlc), "code": "schema"]
    ], "conflicts": [],
  ]
  #expect(throws: Issue.self) { try store.acknowledge(foreign, batch: batch) }
  #expect(store.disk.sent.isEmpty)
  _ = try store.acknowledge(
    ["accepted": 1, "serverCursor": "1", "rejected": [], "conflicts": []], batch: batch)
  #expect(try store.disk.sent[batch[0].route] != store.library.syncItems()[0].fingerprint)
  let current = store.library.syncItems()
  let poison: JSONValue = [
    "accepted": 0, "serverCursor": "2",
    "rejected": [
      [
        "entityId": .string(id), "entityType": "space", "hlc": .string(current[0].hlc),
        "code": "schema", "message": "invalid",
      ]
    ], "conflicts": [],
  ]
  #expect(throws: Issue.self) { try store.acknowledge(poison, batch: current) }
  #expect(store.blocked == 1)
  try store.retryBlocked()
  #expect(store.blocked == 0)
}

@MainActor @Test(.enabled(if: ProcessInfo.processInfo.environment["TABLA_VERIFY_PHONE"] == "1"))
func verifyPhoneFromSecondDevice() async throws {
  let server = try Server("http://127.0.0.1:18746", token: "local-integration-only")
  let peer = try Store(root: temp())
  try peer.configure(server)
  try await peer.sync(server, key: nil)
  try await peer.sync(server, key: nil)
  let tabs = peer.library.liveTabs().filter { $0.url == "http://127.0.0.1:18746/healthz" }
  #expect(tabs.count == 1)
  let tab = try #require(tabs.first)
  #expect(tab.strictUrlKey == "http://127.0.0.1:18746/healthz")
  #expect(tab.looseUrlKey == "127.0.0.1:18746/healthz")
  #expect(peer.library.get(.spaces, tab.spaceId)?["title"] == "Reading together")
  if let path = ProcessInfo.processInfo.environment["TABLA_UI_GROUP"] {
    let queue = IntakeQueue(root: URL(filePath: path))
    if ProcessInfo.processInfo.environment["TABLA_UI_LOCK"] == "1" {
      try queue.save(
        ShareIntakeItem(url: "https://example.org/missing", title: "Reading", target: ID.next()))
      let source = try Store(root: temp())
      try source.create("Encrypted")
      let salt = Data(repeating: 9, count: 16).base64EncodedString()
      let wire = try source.library.syncItems().map {
        try $0.sealed(Data(repeating: 8, count: 32), salt: salt)
      }
      let request: JSONValue = [
        "schemaVersion": 1, "deviceId": "desktop", "batchId": .string(ID.next()),
        "items": try JSON.value(from: JSON.encode(wire)),
      ]
      _ = try await server.call("/api/v1/sync/push", JSON.encode(request))
      return
    }
    let space = try #require(peer.library.spaces().first { $0.id == tab.spaceId })
    let desktop = "chrome://settings"
    let item = ShareIntakeItem(
      url: "https://example.org/settings", title: "Browser settings", target: space.id)
    try peer.accept(item)
    try peer.patch(
      .tabs, item.id,
      ["url": .string(desktop), "strictUrlKey": .string(desktop), "looseUrlKey": .string(desktop)])
    try await peer.sync(server, key: nil)
    let link = try await server.share(
      space, tabs: peer.library.tabs(of: space.id), days: 1, passcode: "")
    if let destination = ProcessInfo.processInfo.environment["TABLA_SAFARI_LINK"] {
      try Data(link.utf8).write(to: URL(filePath: destination), options: .atomic)
    } else {
      try queue.handoff(link)
    }
  }
}

@Test func importLimit() throws {
  let tabs = [JSONValue](
    repeating: ["title": "Example", "url": "https://example.org"], count: 5001)
  let bundle: JSONValue = [
    "schemaVersion": 1, "createdAt": 1, "title": "Shared", "shareId": "id",
    "spaces": [
      [
        "title": "Shared", "color": "blue",
        "tabs": .array([["title": "Unsafe", "url": "file:///tmp/"]] + tabs),
      ]
    ],
  ]
  let plan = try Preview(JSON.decode(ShareBundle.self, from: JSON.encode(bundle)))
  #expect(plan.links.count == 5000)
  #expect(plan.links.allSatisfy { $0.0 == "https://example.org" })
}

@MainActor @Test(.enabled(if: ProcessInfo.processInfo.environment["TABLA_CIPHER_PORT"] != nil))
func encryptedServer() async throws {
  let server = try Server(
    "http://127.0.0.1:" + ProcessInfo.processInfo.environment["TABLA_CIPHER_PORT"]!,
    token: "local-integration-only")
  let source = try Store(root: temp())
  let target = try source.create("Confidential reference")
  let salt = Data(repeating: 3, count: 16).base64EncodedString()
  let key = try await Cipher.derive("A Ｔabla passphrase", salt: salt)
  let wire = try source.library.syncItems().map { try $0.sealed(key, salt: salt) }
  let req: JSONValue = [
    "schemaVersion": 1, "deviceId": "desktop", "batchId": .string(ID.next()),
    "items": try JSON.value(from: JSON.encode(wire)),
  ]
  _ = try await server.call("/api/v1/sync/push", JSON.encode(req))
  let dir = try temp()
  let phone = try Store(root: dir)
  try phone.configure(server)
  await #expect(throws: Issue.self) { try await phone.sync(server, key: nil) }
  let restarted = try Store(root: dir)
  let recovered = try await restarted.unlock("A Tabla passphrase")
  try await restarted.sync(server, key: recovered)
  try restarted.accept(
    ShareIntakeItem(url: "https://private.example.org", title: "Private headline", target: target))
  try await restarted.sync(server, key: recovered)
  let page = try await server.call("/api/v1/sync/pull?cursor=0")
  let rows = try JSON.decode([SyncItem].self, from: JSON.encode(page["items"]!))
  #expect(rows.allSatisfy { $0.encrypted })
  let saved = try #require(rows.first { $0.entityType == "tab" })
  #expect(try saved.opened(key).payload["title"] == "Private headline")
}

// A block names one version. Once a newer version is accepted, sync must not report it.
@MainActor @Test func acceptedNewerVersionClearsOldBlock() throws {
  let store = try Store(root: temp())
  let id = try store.create("Original")
  let first = store.library.syncItems()
  let reject: JSONValue = [
    "accepted": 0, "serverCursor": "1",
    "rejected": [
      [
        "entityId": .string(id), "entityType": "space", "hlc": .string(first[0].hlc),
        "code": "schema", "message": "invalid",
      ]
    ], "conflicts": [],
  ]
  // The person edits again while the rejected push is still in flight.
  try store.patch(.spaces, id, ["title": "Fixed"])
  #expect(throws: Issue.self) { try store.acknowledge(reject, batch: first) }
  #expect(store.blocked == 1)
  let newer = store.library.syncItems()
  _ = try store.acknowledge(
    ["accepted": 1, "serverCursor": "2", "rejected": [], "conflicts": []], batch: newer)
  #expect(store.blocked == 0)
}
