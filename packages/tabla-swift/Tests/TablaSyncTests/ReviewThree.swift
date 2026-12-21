import Foundation
import TablaCore
import TablaIntake
import Testing

@testable import TablaSync

// In-memory copy of the Rust server's push/pull rules that matter here.
@MainActor final class FakeServer {
  var rows: [String: (SyncItem, Int)] = [:]
  var seq = 0
  var pushed = [Data]()
  func put(_ i: SyncItem) { seq += 1; rows[i.route] = (i, seq) }
  func handle(_ path: String, _ body: Data?) throws -> JSONValue {
    if let body {
      pushed.append(body)
      let req = try JSON.value(from: body)
      let items = try JSON.decode([SyncItem].self, from: JSON.encode(req["items"]!))
      for i in items where rows[i.route]?.0 != i { put(i) }
      return ["accepted": .int(Int64(items.count)), "serverCursor": .string(String(seq)), "rejected": [], "conflicts": []]
    }
    let c = URLComponents(string: "http://x" + path)!
    let cursor = Int(c.queryItems!.first { $0.name == "cursor" }!.value!)!
    let limit = Int(c.queryItems?.first { $0.name == "limit" }?.value ?? "500")!
    let after = rows.values.filter { $0.1 > cursor }.sorted { $0.1 < $1.1 }
    let page = Array(after.prefix(limit))
    let more = after.count > limit
    return ["schemaVersion": 1, "serverCursor": .string(String(more ? page.last!.1 : seq)), "storeId": "s1",
      "hasMore": .bool(more), "items": try JSON.value(from: JSON.encode(page.map(\.0)))]
  }
  func server() throws -> Server {
    var s = try Server("https://fake.example.org", token: "t")
    s.transport = { path, body in try await self.handle(path, body) }
    return s
  }
  var encryptedCount: Int { rows.values.filter { $0.0.encrypted }.count }
}

@MainActor func encryptedPhone() async throws -> (FakeServer, Server, Store, [SyncItem], Data) {
  let fake = FakeServer()
  let server = try fake.server()
  let desktop = try Store(root: temp())
  try desktop.create("Work", links: [("https://example.org/1", "One"), ("https://example.org/2", "Two")])
  let plain = desktop.library.syncItems()
  let key = Data(repeating: 9, count: 32)
  let salt = Data(repeating: 4, count: 16).base64EncodedString()
  for item in plain { fake.put(try item.sealed(key, salt: salt)) }
  let phone = try Store(root: temp())
  try phone.configure(server)
  try await phone.sync(server, key: key)
  #expect(phone.encrypted)
  return (fake, server, phone, plain, key)
}

// The server sees routes in clear, so plaintext rows alone must never switch encryption off.
@MainActor @Test func forgedPlaintextNeedsConfirmationBeforeAnyReadableSend() async throws {
  let (fake, server, phone, plain, key) = try await encryptedPhone()
  let space = try #require(plain.first { $0.entityType == "space" })
  try phone.patch(.spaces, space.entityId, ["title": "Private edit made with encryption on"])
  for item in plain { fake.put(item) }
  fake.pushed = []
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  #expect(phone.encrypted)
  #expect(phone.disableOffered)
  let readable = fake.pushed.map { String(decoding: $0, as: UTF8.self) }
  #expect(!readable.contains { $0.contains("Private edit made with encryption on") })
  // Declining keeps encryption on and re-encrypts, like the extension.
  try phone.answerDisable(confirm: false)
  try await phone.sync(server, key: key)
  #expect(fake.encryptedCount == fake.rows.count)
  let stored = try #require(fake.rows[space.route]?.0)
  #expect(try stored.opened(key).payload["title"] == "Private edit made with encryption on")
}

@MainActor @Test func confirmedDesktopDisableStopsEncrypting() async throws {
  let (fake, server, phone, plain, key) = try await encryptedPhone()
  for item in plain { fake.put(item) }
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  try phone.answerDisable(confirm: true)
  try await phone.sync(server, key: key)
  #expect(!phone.encrypted)
  #expect(fake.encryptedCount == 0)
}

// configure() clears storeID; the first pull after "Save and test" must still notice the disable.
@MainActor @Test func saveAndTestAfterDesktopDisableStillDetectsIt() async throws {
  let (fake, server, phone, plain, key) = try await encryptedPhone()
  for item in plain { fake.put(item) }
  try phone.configure(server)
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  #expect(phone.disableOffered)
  #expect(fake.encryptedCount == 0)
}

@MainActor @Test func unknownPlainTypeDoesNotStopEncryptedSync() async throws {
  let (fake, server, phone, _, key) = try await encryptedPhone()
  fake.put(SyncItem(entityType: "future", entityId: ID.next(), hlc: "1797830892999:0000:abcdefgh", state: 0, payload: ["a": "b"]))
  try await phone.sync(server, key: key)
  #expect(phone.encrypted)
}

@MainActor @Test func unsavedWindowsAreNotSaveOrMoveTargets() throws {
  let store = try Store(root: temp())
  _ = try store.create("Saved space")
  let unsaved = try store.create("example.org + 3")
  try store.patch(.spaces, unsaved, ["isTemporary": true, "closedAt": 1])
  #expect(SpacesIndex(store.library).spaces.map(\.title) == ["Saved space"])
}

@MainActor @Test func groupsFollowDesktopOrderAndDeletedGroupsAreUngrouped() throws {
  let store = try Store(root: temp())
  var next = store.disk
  let a = "01A00000000000000000000000", b = "01B00000000000000000000000", c = "01C00000000000000000000000"
  try Store.edit(&next.library, .spaceGroups, a, ["title": "Second on desktop", "order": 2, "state": 0, "collapsed": false])
  try Store.edit(&next.library, .spaceGroups, b, ["title": "First on desktop", "order": 1, "state": 0, "collapsed": false])
  try Store.edit(&next.library, .spaceGroups, c, ["title": "Deleted", "order": 0, "state": 2, "collapsed": false])
  try store.commit(next)
  for g in [a, b, c] {
    let id = try store.create("In " + g)
    try store.patch(.spaces, id, ["groupId": .string(g)])
  }
  let sections = SpacesIndex(store.library).sections(SpacesIndex(store.library).spaces)
  #expect(sections.map { $0.first?.groupTitle } == [nil, "First on desktop", "Second on desktop"])
  #expect(sections.first?.map(\.title) == ["In " + c])
}

// The key belongs to the library, so disconnecting the server keeps folder sync unlocked.
@MainActor @Test func keyScopeSurvivesDisconnect() async throws {
  let (_, _, phone, _, _) = try await encryptedPhone()
  let scope = phone.keyScope
  try phone.configure(nil)
  #expect(phone.keyScope == scope)
}

@MainActor @Test func forgettingABoundLibraryAllowsANewServer() async throws {
  let (_, _, phone, _, _) = try await encryptedPhone()
  let other = try Server("https://other.example.org", token: "")
  #expect(throws: TablaSync.Issue.self) { try phone.configure(other) }
  try phone.forgetLibrary()
  try phone.configure(other)
  #expect(!phone.encrypted)
  #expect(phone.library.spaces().isEmpty)
}

@MainActor @Test func snapshotWithANewerTypeStillMerges() async throws {
  let root = try temp()
  let writer = try Store(root: temp())
  let id = try writer.create("Available")
  var items = writer.library.syncItems()
  items.append(SyncItem(entityType: "future", entityId: ID.next(), hlc: "1797830892999:0000:abcdefgh", state: 0, payload: ["a": "b"]))
  try FolderSyncStore(root: root, deviceId: "peer").prepare()
  try FolderSyncStore(root: root, deviceId: "peer").writeSnapshot(items: items, libraryHlc: writer.library.libraryHlc, nowMs: ID.now)
  let reader = try Store(root: temp())
  try await reader.folder(root, key: nil)
  #expect(reader.library.get(.spaces, id) != nil)
  #expect(reader.folderWarning == nil)
}

// Every save or move picker lists `targets`: an archived Space would swallow the link out of sight.
@MainActor @Test func archivedSpacesAreNotSaveTargets() throws {
  let store = try Store(root: temp())
  _ = try store.create("Live space")
  let shelf = try store.create("Trimmed shelf")
  try store.patch(.spaces, shelf, ["state": 1])
  let index = SpacesIndex(store.library)
  #expect(index.spaces.count == 2)
  #expect(index.targets.map(\.title) == ["Live space"])
}

// A route only a newer client knows still counts once the desktop rewrote it readable.
@MainActor @Test func unknownTypeReplacementStillOffersDisable() async throws {
  let (fake, server, phone, plain, key) = try await encryptedPhone()
  let salt = Data(repeating: 4, count: 16).base64EncodedString()
  let future = SyncItem(
    entityType: "future", entityId: ID.next(), hlc: "1797830892999:0000:abcdefgh", state: 0,
    payload: ["a": "b"])
  fake.put(try future.sealed(key, salt: salt))
  try await phone.sync(server, key: key)
  #expect(phone.disk.encryptedRoutes?.contains(future.route) == true)
  for item in plain + [future] { fake.put(item) }
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  #expect(phone.disableOffered)
}

// The offer is written with the cursor: a relaunch cannot lose it and send readable data.
@MainActor @Test func disableOfferSurvivesWithTheCursor() async throws {
  let (fake, server, phone, plain, key) = try await encryptedPhone()
  for item in plain { fake.put(item) }
  await #expect(throws: TablaSync.Issue.self) { try await phone.sync(server, key: key) }
  let again = try Store(root: phone.file.deletingLastPathComponent())
  #expect(again.disk.cursor == phone.disk.cursor)
  #expect(again.disableOffered)
}
