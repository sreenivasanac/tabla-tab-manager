import Foundation
import TablaCore
import TablaIntake
import Testing

let fixtures = URL(filePath: #filePath).deletingLastPathComponent().appending(
  path: "../../../../tests/fixtures")
@Test func parity() throws {
  for row in try JSON.decode(
    [[String]].self, from: Data(contentsOf: fixtures.appending(path: "golden-url-keys.json")))
  {
    #expect(URLKeys.strict(row[0]) == row[1])
    #expect(URLKeys.loose(row[0]) == row[2])
  }
  for scheme in ["chrome://settings", "file:///tmp", "javascript:alert(1)", "about:blank"] {
    #expect(!URLKeys.canOpenOnPhone(scheme))
  }
}
@Test func queue() throws {
  let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  let q = IntakeQueue(root: dir)
  let item = try JSON.decode(
    ShareIntakeItem.self, from: Data(contentsOf: fixtures.appending(path: "golden-intake.json")))
  try q.save(item)
  #expect(try q.items() == [item])
  try q.handoff("https://tabla.pragnyalabs.com/s/token#k=sentinel")
  #expect(try q.takeShare()?.hasSuffix("sentinel") == true)
  #expect(try q.takeShare() == nil)
  #expect(throws: (any Error).self) {
    try IntakeQueue(root: dir.appending(path: "intake/\(item.id).json")).save(item)
  }
}
@Test func nested() throws {
  let value: JSONValue = [
    "extra": [
      [
        "title": "https://custom.test/s/1#k=sentinel",
        "url": "https://tabla.pragnyalabs.com/s/2#k=sentinel",
      ]
    ]
  ]
  #expect(
    !String(decoding: try JSON.encode(ShareKey.clean(value, hosts: ["custom.test"])), as: UTF8.self)
      .contains("sentinel"))
}

@Test func extensionDependencies() throws {
  let spec = try String(
    contentsOf: fixtures.appending(path: "../../apps/ios/project.yml"), encoding: .utf8)
  let target = try #require(
    spec.components(separatedBy: "  TablaShareExtension:\n").last?.components(
      separatedBy: "  TablaUITests:\n"
    ).first)
  #expect(target.contains("products: [TablaCore, TablaIntake]"))
  #expect(!target.contains("TablaSync"))
}

@Test func desktopAddresses() {
  #expect(URLKeys.isRestorableUrl("chrome://extensions/"))
  #expect(!URLKeys.isRestorableUrl("chrome://quit"))
  #expect(
    URLKeys.displayTitle("https://example.org", "https://www.example.org/path") == "example.org")
}
// A fresh install has no failed-saves folder yet; dismissing the damage notice must not throw.
@Test func acknowledgeDamageWithoutFailedFolder() throws {
  let q = IntakeQueue(root: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
  try q.acknowledgeDamage()
  #expect(try q.quarantinedCount() == 0)
}
@Test func shareLinkHostIgnoresCase() {
  let hosts = Tabla.shareLinkHosts + ["Share.Example.org"]
  #expect(ShareKey.isShareLink("https://TABLA.pragnyalabs.com/s/abc#k=secret", hosts: hosts))
  #expect(ShareKey.isShareLink("https://share.example.org/s/abc#k=secret", hosts: hosts))
  #expect(!ShareKey.isShareLink("https://tabla.pragnyalabs.com/s/abc", hosts: hosts))
  #expect(!ShareKey.isShareLink("https://tabla.pragnyalabs.com/x/abc#k=secret", hosts: hosts))
  #expect(!ShareKey.isShareLink("https://evil-tabla.pragnyalabs.com/s/abc#k=secret", hosts: hosts))
}
@Test func secondHandoffKeepsTheFirstLink() throws {
  let q = IntakeQueue(root: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
  try q.handoff("https://tabla.pragnyalabs.com/s/first#k=a")
  try q.handoff("https://tabla.pragnyalabs.com/s/second#k=b")
  #expect(try q.takeShare() == "https://tabla.pragnyalabs.com/s/first#k=a")
  #expect(try q.takeShare() == "https://tabla.pragnyalabs.com/s/second#k=b")
  #expect(try q.takeShare() == nil)
}
// An unreadable file (locked data protection) is not damage: keep its links for the next try.
@Test func unreadableHandoffKeepsWaitingLinks() throws {
  let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  let q = IntakeQueue(root: root)
  try q.handoff("https://tabla.pragnyalabs.com/s/first#k=a")
  let file = root.appending(path: "pending-share.json")
  try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
  #expect(throws: (any Error).self) { try q.takeShare() }
  #expect(throws: (any Error).self) { try q.handoff("https://tabla.pragnyalabs.com/s/second#k=b") }
  try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
  #expect(try q.takeShare() == "https://tabla.pragnyalabs.com/s/first#k=a")
}
