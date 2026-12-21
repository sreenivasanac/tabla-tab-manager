import Foundation
import TablaCore
import TablaIntake
import Testing

@testable import TablaSync

@MainActor @Test func reviewCorruptIntakeDoesNotBlockValidSave() throws {
  let root = try temp()
  let queue = IntakeQueue(root: root)
  let store = try Store(root: root)
  let id = try store.create("Inbox")
  let item = ShareIntakeItem(url: "https://example.org", title: "Valid save", target: id)
  try queue.save(item)
  try Data("{".utf8).write(to: root.appending(path: "intake/01J00000000000000000000000.json"))
  try store.drain(queue)
  #expect(try queue.quarantinedCount() == 1)
  try queue.acknowledgeDamage()
  #expect(try IntakeQueue(root: root).quarantinedCount() == 0)
  try Data("{".utf8).write(to: root.appending(path: "intake/01J00000000000000000000001.json"))
  try store.drain(queue)
  #expect(try queue.quarantinedCount() == 1)
  #expect(try queue.items(failed: true).isEmpty)
  #expect(store.library.tabs(of: id).count == 1)
}
@MainActor @Test func reviewDamagedFolderJournalDoesNotBlockPeers() async throws {
  let root = try temp()
  let a = try Store(root: temp())
  let b = try Store(root: temp())
  let id = try a.create("Mac writing")
  try await a.folder(root, key: nil)
  let file = FolderSyncStore(root: root, deviceId: a.library.deviceId).ownOpsFile
  let handle = try FileHandle(forWritingTo: file)
  try handle.seekToEnd()
  try handle.write(contentsOf: Data("{\n".utf8))
  try handle.close()
  var offsets = [String: UInt64]()
  let mac = FolderSyncStore(root: root, deviceId: b.library.deviceId)
  #expect(mac.readNew(offsets: &offsets).contains { $0.entityId == id })
  try await b.folder(root, key: nil)
  #expect(b.library.spaces().contains { $0.id == id })
}
@MainActor @Test func reviewMalformedConflictIsRejectedWithoutAcknowledgingOtherRows() throws {
  let store = try Store(root: temp())
  try store.create("First")
  try store.create("Second")
  let batch = store.library.syncItems()
  let bad = SyncItem(
    entityType: "space", entityId: batch[1].entityId, hlc: "invalid", state: 0, payload: .null)
  let reply: JSONValue = [
    "accepted": 1, "serverCursor": "1", "rejected": [],
    "conflicts": [
      [
        "entityType": "space", "entityId": .string(bad.entityId),
        "serverItem": try JSON.value(from: JSON.encode(bad)),
      ]
    ],
  ]
  #expect(throws: Issue.self) { try store.acknowledge(reply, batch: batch) }
  #expect(store.disk.sent.isEmpty)
}
@Test func reviewKeysMatchBrowserNormalization() {
  #expect(URLKeys.strict("https://example.org/a/../b") == "https://example.org/b")
  #expect(URLKeys.strict("https://example.org/%2e%2e/b") == "https://example.org/b")
  #expect(URLKeys.loose("https://example.org/?b=2&&a=1") == "example.org?a=1&b=2")
}
@MainActor @Test func reviewPhoneTitleFitsBrowserContract() throws {
  let store = try Store(root: temp())
  let target = try store.create("Reading")
  try store.accept(
    ShareIntakeItem(
      url: "https://example.org", title: String(repeating: "👨‍👩‍👧‍👦", count: 1000), target: target))
  let tab = try #require(store.library.syncItems().first { $0.entityType == "tab" })
  let title = try #require(tab.payload["title"]?.stringValue)
  #expect(title == String(repeating: "👨‍👩‍👧‍👦", count: 186))
  #expect(title.utf16.count <= Tabla.maxTitleLength)
}
@MainActor @Test func reviewDownloadedFolderPeerMergesWhileAnotherDownloads() async throws {
  let root = try temp()
  let mac = try Store(root: temp())
  let phone = try Store(root: temp())
  let id = try mac.create("Locally available")
  try await mac.folder(root, key: nil)
  try Data().write(to: root.appending(path: "ops/.OTHER.jsonl.icloud"))
  do {
    try await phone.folder(root, key: nil)
    Testing.Issue.record("Expected one pending file")
  } catch {
    guard let issue = error as? TablaSync.Issue, case .waiting(let count) = issue else {
      throw error
    }
    #expect(count == 1)
  }
  #expect(phone.library.spaces().contains { $0.id == id })
}
@Test func reviewIntakePreservesOtherSitesAnchors() {
  let raw = "https://example.org/#k=section"
  let item = ShareIntakeItem(url: raw, title: "Book", target: "space")
  #expect(item.url == raw)
}
@MainActor @Test func reviewMacReaderCanConsumePhoneFolderEditsAfterServerUnlock() async throws {
  let phone = try Store(root: temp())
  let original = try Store(root: temp())
  let folder = try temp()
  let space = try original.create("Reading together")
  let key = Data(repeating: 3, count: 32)
  let salt = Data(repeating: 4, count: 16).base64EncodedString()
  try phone.merge(original.library.syncItems().map { try $0.sealed(key, salt: salt) }, key: key)
  let item = ShareIntakeItem(url: "https://example.org/phone", title: "From phone", target: space)
  try phone.accept(item)
  await #expect(throws: Issue.self) { try await phone.folder(folder, key: key) }
  try await phone.folder(folder, key: key, allowPlainFolder: true)
  let reader = FolderSyncStore(root: folder, deviceId: original.library.deviceId)
  var offset = [String: UInt64]()
  var mac = original.library
  mac.apply(reader.otherSnapshots().flatMap(\.items) + reader.readNew(offsets: &offset))
  #expect(mac.tabs(of: space).contains { $0.id == item.id })
}
@Test func pastedOrigin() throws {
  #expect(try Server(" Https://EXAMPLE.org/\n", token: "").origin == "https://example.org")
}
@Test func preserveNotes() {
  #expect(ShareKey.clean("Notes #k=draft title") == "Notes #k=draft title")
}

@MainActor @Test func renamePreservesPeerClassification() throws {
  let store = try Store(root: temp())
  let id = try store.create("Old")
  let original = try #require(store.library.spaces().first)
  try store.patch(.spaces, id, ["color": "red", "spaceKind": "knowledge", "spaceKindSource": "ai"])
  let clock = store.library.get(.spaces, id)?["fieldHlcs"]?["color"]
  try store.updateSpace(original, name: "New", color: original.color, kind: original.spaceKind)
  let row = try #require(store.library.get(.spaces, id))
  #expect(row["title"] == "New")
  #expect(row["color"] == "red")
  #expect(row["fieldHlcs"]?["color"] == clock)
  #expect(row["spaceKindSource"] == "ai")
  #expect(row["spaceKind"] == "knowledge")
}

@MainActor @Test func invalidThreeTimesBlocksOnlyThatVersion() throws {
  let store = try Store(root: temp())
  let id = try store.create("A")
  let batch = store.library.syncItems()
  let reply: JSONValue = [
    "serverCursor": "1", "accepted": 0, "conflicts": [],
    "rejected": [
      [
        "entityType": "space", "entityId": .string(id), "code": "invalid", "message": "invalid",
        "hlc": .string(batch[0].hlc),
      ]
    ],
  ]
  for i in 1...3 {
    #expect(throws: Issue.self) { try store.acknowledge(reply, batch: batch) }
    #expect(store.blocked == (i == 3 ? 1 : 0))
  }
  try store.patch(.spaces, id, ["title": "B"])
  #expect(store.blocked == 0)
}

private actor ResetPeer {
  var sizes = [Int]()
  var pulls = [String]()
  func reply(_ path: String, _ body: Data?) throws -> JSONValue {
    guard let body else {
      pulls.append(path)
      return [
        "schemaVersion": 1, "serverCursor": "5", "hasMore": false, "storeId": "new", "items": [],
      ]
    }
    let count = try JSON.value(from: body)["items"]?.arrayValue?.count ?? 0
    sizes.append(count)
    if count > 1 { throw TablaSync.Issue.http(413) }
    return ["accepted": 1, "serverCursor": "5", "rejected": [], "conflicts": []]
  }
}

@MainActor @Test func resetRewindsAndOversizeSplits() async throws {
  let store = try Store(root: temp())
  let peer = ResetPeer()
  var server = try Server("https://example.org", token: "")
  server.transport = { try await peer.reply($0, $1) }
  try store.configure(server)
  try store.create("First")
  try store.create("Second")
  try store.merge(store.library.syncItems(), key: nil, cursor: "3", generation: "old")
  try await store.sync(server, key: nil)
  let pulls = await peer.pulls
  #expect(pulls.first?.contains("cursor=3&") == true)
  #expect(pulls.dropFirst().first?.contains("cursor=0&") == true)
  #expect(await peer.sizes == [2, 1, 1])
  #expect(store.disk.storeID == "new")
}

@MainActor @Test func changedServerDropsInflightPull() async throws {
  let store = try Store(root: temp())
  var server = try Server("https://example.org", token: "")
  server.transport = { _, _ in
    try await store.configure(nil)
    return [
      "schemaVersion": 1, "serverCursor": "5", "hasMore": false, "storeId": "old", "items": [],
    ]
  }
  try store.configure(server)
  await #expect(throws: CancellationError.self) { try await store.sync(server, key: nil) }
  #expect(store.disk.cursor == "0")
}

@Test func shareResponses() throws {
  for status in [403, 404, 410, 429] {
    let response = try #require(
      HTTPURLResponse(
        url: URL(filePath: "/"), statusCode: status, httpVersion: nil,
        headerFields: ["Retry-After": "17"]))
    do {
      try Server.validate(response)
      Testing.Issue.record("Unexpected success")
    } catch let error as TablaSync.Issue {
      switch error {
      case .retryAfter(let seconds): #expect(status == 429 && seconds == 17)
      case .http(let code): #expect(code == status && status != 429)
      default: throw error
      }
    }
  }
}

@MainActor @Test func unknownTypeIsRetainedAlongsideKnownChanges() throws {
  let peer = try Store(root: temp())
  let dir = try temp()
  let id = try peer.create("Available")
  var future = peer.library.syncItems()[0]
  future.entityType = "future"
  let store = try Store(root: dir)
  try store.merge([future] + peer.library.syncItems(), key: nil, cursor: "2")
  let reopened = try Store(root: dir)
  #expect(reopened.disk.unsupported?[future.route] == future)
  #expect(reopened.library.spaces().first?.id == id)
  #expect(reopened.disk.cursor == "2")
}

@MainActor @Test func encryptedPeerPausesPlainPush() throws {
  let store = try Store(root: temp())
  try store.create("Local")
  let pending = store.library.syncItems()
  let row = try pending[0].sealed(
    Data(repeating: 4, count: 32), salt: Data(repeating: 9, count: 16).base64EncodedString())
  #expect(throws: Issue.self) { try store.merge([row], key: nil) }
  #expect(throws: Issue.self) { try store.outbound(pending, key: nil) }
  #expect(store.locked)
}

@MainActor @Test func largeShareStopsBeforeUpload() async throws {
  let store = try Store(root: temp())
  let id = try store.create("Large")
  try store.accept(
    ShareIntakeItem(
      url: "https://example.org", title: String(repeating: "x", count: 2048), target: id))
  let tab = try #require(store.library.tabs(of: id).first)
  let space = try #require(store.library.spaces().first)
  var server = try Server("https://example.org", token: "")
  server.transport = { _, _ in
    Testing.Issue.record("Oversize share reached transport")
    throw TablaSync.Issue.invalid
  }
  do {
    _ = try await server.share(
      space, tabs: Array(repeating: tab, count: 2100), days: 1, passcode: "")
    Testing.Issue.record("Expected oversize rejection")
  } catch TablaSync.Issue.oversize {}
}
