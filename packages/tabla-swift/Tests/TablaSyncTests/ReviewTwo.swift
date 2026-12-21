import Foundation
import TablaCore
import TablaIntake
import Testing
@testable import TablaSync

@Test func r2UrlParity() {
  #expect(URLKeys.strict("https://[::1]/a") == "https://[::1]/a")
  #expect(URLKeys.strict("https://127.1/a") == "https://127.0.0.1/a")
  #expect(URLKeys.loose("https://example.org/?q=a%20%") == "example.org?q=a%20%25")
  #expect(URLKeys.loose("https://example.org/?q=%FF") == "example.org?q=%EF%BF%BD")
}
@MainActor @Test func r2CorruptSnapshotBlocksOtherFolderPeers() async throws {
  let root = try temp()
  let writer = try Store(root: temp())
  let reader = try Store(root: temp())
  let id = try writer.create("Available")
  try await writer.folder(root, key: nil)
  try Data("{".utf8).write(to: root.appending(path: "snapshots/BROKEN-latest.json"))
  #expect(FolderSyncStore(root: root, deviceId: reader.library.deviceId).otherSnapshots().count == 1)
  try await reader.folder(root, key: nil)
  #expect(reader.library.get(.spaces, id) != nil)
}
@MainActor @Test func r2PendingShareCorruption() throws {
  let root = try temp()
  let q = IntakeQueue(root: root)
  let file = root.appending(path: "pending-share.json")
  try Data("{".utf8).write(to: file)
  _ = try? q.takeShare()
  #expect(!FileManager.default.fileExists(atPath: file.path))
}
@MainActor @Test func r2FolderDropsUnknownJournalType() async throws {
  let root = try temp()
  let store = try Store(root: temp())
  let writer = FolderSyncStore(root: root, deviceId: "peer")
  let newer = SyncItem(entityType: "future", entityId: ID.next(),
      hlc: "1797830892999:0000:abcdefgh", state: 0, payload: ["label": "Future"])
  try writer.append([newer])
  try await store.folder(root, key: nil)
  #expect(store.disk.unsupported?[newer.route] != nil)
}
@MainActor @Test func r2NewOriginInheritsOldLibraryLock() throws {
  let store = try Store(root: temp())
  let old = try Server("https://old.example.org", token: "")
  let new = try Server("https://new.example.org", token: "")
  try store.configure(old)
  try store.create("Reading")
  let item = try #require(store.library.syncItems().first)
  let encrypted = try item.sealed(Data(repeating: 9, count: 32),
      salt: Data(repeating: 4, count: 16).base64EncodedString())
  #expect(throws: TablaSync.Issue.self) { try store.merge([encrypted], key: nil) }
  try store.configure(new)
  #expect(!store.locked)
  _ = try store.outbound(store.library.syncItems(), key: nil)
}
@MainActor @Test func r2UnknownPlainTypePersistsShareFragment() throws {
  let root = try temp()
  let store = try Store(root: root)
  let row = SyncItem(entityType: "future", entityId: ID.next(),
      hlc: "1797830892999:0000:abcdefgh", state: 0,
      payload: ["extra": ["url": "https://tabla.pragnyalabs.com/s/demo#k=SYNTHETIC_SENTINEL"]])
  try store.merge([row], key: nil, cursor: "1")
  let stored = try String(contentsOf: root.appending(path: "phone.json"), encoding: .utf8)
  #expect(!stored.contains("SYNTHETIC_SENTINEL"))
}

@MainActor @Test func r2DefaultSpaceDoesNotPinClassification() throws {
  let store = try Store(root: temp())
  let new = try store.create("Untyped")
  let imported = try store.create("Imported", links: [("https://example.org", "Example")])
  let sources = [new, imported].map { store.library.get(.spaces, $0)?["spaceKindSource"] }
  #expect(sources == ["default", "default"])
}

@MainActor @Test func r2InconsistentFieldClockDropsPhoneEdit() throws {
  let store = try Store(root: temp())
  let source = try Store(root: temp())
  let id = try source.create("Remote title")
  var row = try #require(source.library.syncItems().first)
  var fields = try #require(row.payload.objectValue)
  var clocks = try #require(fields["fieldHlcs"]?.objectValue)
  clocks["title"] = "9990000000000:0000:abcdefgh"
  fields["fieldHlcs"] = .object(clocks)
  row.payload = .object(fields)
  #expect(throws: TablaSync.Issue.self) { try store.merge([row], key: nil, cursor: "1") }
  #expect(store.disk.cursor == "0")
  #expect(store.library.get(.spaces,id) == nil)
}

@MainActor @Test(.enabled(if: ProcessInfo.processInfo.environment["TABLA_MIGRATION_TEST"] == "1")) func r2PhoneReencryptsDesktopPlaintextMigration() async throws {
  let server = try Server("http://127.0.0.1:18786", token: "local-integration-only")
  let desktop = try Store(root: temp())
  let phone = try Store(root: temp())
  try desktop.create("Test space")
  let items = desktop.library.syncItems()
  let key = Data(repeating: 9, count: 32)
  let salt = Data(repeating: 4, count: 16).base64EncodedString()
  func push(_ items: [SyncItem], cursor: String) async throws -> JSONValue {
    let request: JSONValue = ["schemaVersion": 1, "deviceId": "desktop",
      "batchId": .string(ID.next()), "baseServerCursor": .string(cursor),
      "items": try JSON.value(from: JSON.encode(items))]
    return try await server.call("/api/v1/sync/push", JSON.encode(request))
  }
  let first = try await push(items.map { try $0.sealed(key, salt: salt) }, cursor: "0")
  let cursor = try #require(first["serverCursor"]?.stringValue)
  try phone.configure(server)
  try await phone.sync(server, key: key)
  let migration = try await push(items, cursor: cursor)
  try phone.patch(.spaces, items[0].entityId, ["title": "Edit after migration"])

  #expect(migration["accepted"] == 1)
  // The phone pauses and asks rather than trusting the server's plaintext rows.
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  try phone.answerDisable(confirm: true)
  try await phone.sync(server, key: key)
  let page = try await server.call("/api/v1/sync/pull?cursor=0")
  let rows = try JSON.decode([SyncItem].self, from: JSON.encode(page["items"]!))
  #expect(rows.map(\.encrypted) == [false])
}

@Test func independentRetryDeadlines() {
  let now = Date()
  var server = SyncRetry()
  var folder = SyncRetry()
  server.record(TablaSync.Issue.retryAfter(300), now: now)
  folder.record(TablaSync.Issue.waiting(1), now: now)
  #expect(folder.deadline! < server.deadline!)
  #expect(!server.ready(at: folder.deadline!, scheduled: false))
  folder.record(CocoaError(.fileReadNoPermission), now: now)
  #expect(folder.deadline == nil)
  #expect(server.deadline == now.addingTimeInterval(300))
  server.record(nil, now: now)
  for _ in 0..<Tabla.syncInvalidStrikes {
    server.record(TablaSync.Issue.rejected, now: now)
    #expect(server.deadline != nil)
  }
  server.record(TablaSync.Issue.rejected, now: now)
  #expect(server.deadline == nil)
  server.record(nil, now: now)
  server.record(TablaSync.Issue.oversize, now: now)
  #expect(server.deadline != nil)
}

@MainActor @Test func spaceNamesAndWaitingMessage() throws {
  let store = try Store(root: temp())
  let id = try store.create("   Reading  ")
  #expect(store.library.get(.spaces, id)?["title"] == "Reading")
  let original = try #require(store.library.spaces().first)
  try store.updateSpace(original, name: "  Edited ", color: original.color, kind: original.spaceKind)
  #expect(store.library.get(.spaces, id)?["title"] == "Edited")
  #expect(TablaSync.Issue.waiting(1).localizedDescription == "Waiting for iCloud to download 1 file.")
}
