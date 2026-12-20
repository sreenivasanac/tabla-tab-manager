import Foundation
import TablaCore
import TablaIntake
import Testing

@testable import TablaSync

func fixture(_ name: String) throws -> JSONValue {
  try JSON.value(
    from: Data(
      contentsOf: URL(filePath: #filePath).deletingLastPathComponent().appending(
        path: "../../../../tests/fixtures/" + name + ".json")))
}
@Test func vectors() async throws {
  let v = try fixture("golden-encrypted.vector")
  let sample = try fixture("golden-encrypted")
  let key = try await Cipher.derive(
    v["sync"]!["passphrase"]!.stringValue!, salt: sample["saltB64"]!.stringValue!)
  #expect(key.base64EncodedString() == v["sync"]?["keyB64"]?.stringValue)
  let aad = sample["aad"]!.stringValue!
  #expect(
    try Cipher.open(sample, key: key, aad: aad)
      == JSON.value(from: Data(v["sync"]!["plaintext"]!.stringValue!.utf8)))
  #expect(throws: (any Error).self) { try Cipher.open(sample, key: key, aad: aad + "x") }
  let share = v["share"]!
  let k = try Cipher.linkKey(share["keyB64Url"]!.stringValue!)
  #expect(
    try Cipher.open(share["payload"]!, key: k, aad: "tabla-share:v1:sh_golden_1")
      == fixture("golden-share"))
  #expect(
    try await Cipher.derive("TBLA-" + String(repeating: "A", count: 52), salt: "")
      == Data(repeating: 0, count: 32))
}
func temp() throws -> URL {
  let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  return root
}
@MainActor @Test func replayAfterRestart() throws {
  let root = try temp()
  let q = IntakeQueue(root: root)
  var store = try Store(root: root)
  let target = try store.create("Research")
  let item = ShareIntakeItem(url: "https://example.org", title: "Example", target: target)
  try q.save(item)
  try store.drain(q)
  try store.patch(.tabs, item.id, ["title": "Edited after saving"])
  var evicted = store.disk
  evicted.drained = []
  try store.commit(evicted)
  try q.save(item)
  store = try Store(root: root)
  try store.drain(q)
  #expect(store.library.tabs(of: target).map(\.id) == [item.id])
  #expect(store.library.get(.tabs, item.id)?["title"] == "Edited after saving")
  var missing = ShareIntakeItem(url: "https://example.net", title: "Missing", target: "gone")
  try q.save(missing)
  try store.drain(q)
  #expect(try q.items(failed: true).first?.id == missing.id)
  missing.targetSpaceId = target
  try store.accept(missing)
  #expect(store.library.tabs(of: target).count == 2)
}
@Test func origins() throws {
  #expect(throws: (any Error).self) { try Server("http://example.org", token: "") }
  _ = try Server("http://localhost:8191", token: "")
  #expect(throws: (any Error).self) { try Server("https://user@example.org/#k=test", token: "") }
}
