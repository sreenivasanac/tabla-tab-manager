import Foundation
import Testing
@testable import TablaCore

@Suite struct SyncItemTests {
    @Test func localOnlyFieldsAndShareKeysNeverLeave() throws {
        let share = "https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42"
        let fields = tabFields(id: "T1", title: "Shared: \(share)", url: share, hlc: "1766000000000:0000:dev0000a", extra: ["pushedHlcByBackend": ["folder": "1766000000000:0000:dev0000a"]])
        let item = try SyncItem(store: .tabs, fields: fields)
        let text = String(decoding: try JSON.encode(item), as: UTF8.self)
        #expect(!text.contains("SENTINELKEY42"))
        #expect(!text.contains("lastActiveAt"))
        #expect(!text.contains("pushedHlcByBackend"))
        #expect(item.entityType == "tab" && item.entityId == "T1" && item.state == 0)
        let back = try #require(item.entityFields())
        #expect(back.store == .tabs)
        #expect(back.fields["title"] == "Shared: https://tabla.pragnyalabs.com/s/tok")
    }

    @Test func aLookalikeHostIsNotAShareLink() {
        #expect(ShareKey.redact("https://evil-tabla.pragnyalabs.com/s/tok#k=abc") == "https://evil-tabla.pragnyalabs.com/s/tok#k=abc")
        #expect(ShareKey.redact("see TABLA.pragnyalabs.com/s/tok#k=abc now") == "see TABLA.pragnyalabs.com/s/tok now")
        #expect(!ShareKey.isPresent(in: "https://example.com/#section"))
    }

    @Test func anEncryptedOrMalformedItemYieldsNoEntity() {
        #expect(SyncItem(entityType: "tab", entityId: "T", hlc: "1766000000000:0000:dev0000a", state: 0, encrypted: true, payload: [:]).entityFields() == nil)
        #expect(SyncItem(entityType: "resource", entityId: "T", hlc: "1766000000000:0000:dev0000a", state: 0, payload: [:]).entityFields() == nil)
        #expect(SyncItem(entityType: "tab", entityId: "T", hlc: "nope", state: 0, payload: [:]).entityFields() == nil)
        #expect(SyncItem(entityType: "tab", entityId: "T", hlc: "1766000000000:0000:dev0000a", state: 5, payload: [:]).entityFields() == nil)
    }
}

@Suite struct FolderSyncTests {
    private func item(_ id: String, _ title: String, _ hlc: String) throws -> SyncItem { try SyncItem(store: .tabs, fields: tabFields(id: id, title: title, hlc: hlc)) }

    @Test func twoDevicesConvergeAndEachOnlyEverAppendsToItsOwnFile() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let a = FolderSyncStore(root: root, deviceId: "DEVICEA")
        let b = FolderSyncStore(root: root, deviceId: "DEVICEB")
        var libA = Library(deviceId: "DEVICEA", profileLabel: "A")
        var libB = Library(deviceId: "DEVICEB", profileLabel: "B")

        // A creates a tab; B, not having seen it, creates another and later renames A's.
        let fromA = [try item("T1", "made on A", "1766000000000:0000:dev0000a")]
        libA.apply(fromA); try a.append(fromA)
        let fromB = [try item("T2", "made on B", "1766000000050:0000:dev0000b")]
        libB.apply(fromB); try b.append(fromB)
        let before = try Data(contentsOf: a.ownOpsFile)

        var offsetsA: [String: UInt64] = [:], offsetsB: [String: UInt64] = [:]
        libB.apply(b.readNew(offsets: &offsetsB))
        let rename = [try item("T1", "renamed on B", "1766000000100:0000:dev0000b")]
        libB.apply(rename); try b.append(rename)
        libA.apply(a.readNew(offsets: &offsetsA))

        #expect(libA.entities == libB.entities)
        #expect(libA.get(.tabs, "T1")?["title"] == "renamed on B")
        #expect(libA.get(.tabs, "T2")?["title"] == "made on B")
        // B's work never touched A's file, and reading again brings nothing new.
        #expect(try Data(contentsOf: a.ownOpsFile) == before)
        #expect(a.readNew(offsets: &offsetsA).isEmpty)
        #expect(Set((try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("ops").path))) == ["DEVICEA.jsonl", "DEVICEB.jsonl"])
    }

    @Test func aLineStillBeingWrittenWaitsAndADamagedLineIsSkipped() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let a = FolderSyncStore(root: root, deviceId: "DEVICEA")
        let b = FolderSyncStore(root: root, deviceId: "DEVICEB")
        try b.append([try item("T1", "one", "1766000000000:0000:dev0000b")])
        let handle = try FileHandle(forWritingTo: b.ownOpsFile)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("this is not json\n".utf8))
        let good = try JSON.encode(FolderSyncStore.Op(deviceId: "DEVICEB", hlc: "1766000000001:0000:dev0000b", item: try item("T2", "two", "1766000000001:0000:dev0000b")))
        try handle.write(contentsOf: good.prefix(40)) // half a line: the other device is mid-write
        var offsets: [String: UInt64] = [:]
        #expect(a.readNew(offsets: &offsets).map(\.entityId) == ["T1"])
        try handle.write(contentsOf: good.dropFirst(40) + Data("\n".utf8))
        try handle.close()
        #expect(a.readNew(offsets: &offsets).map(\.entityId) == ["T2"])
    }

    @Test func aSnapshotIsReplacedWholeAndLeavesNoPartialFile() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let a = FolderSyncStore(root: root, deviceId: "DEVICEA")
        let b = FolderSyncStore(root: root, deviceId: "DEVICEB")
        try a.writeSnapshot(items: [try item("T1", "v1", "1766000000000:0000:dev0000a")], libraryHlc: "1766000000000:0000:dev0000a", nowMs: 1)
        try a.writeSnapshot(items: [try item("T1", "v2", "1766000000001:0000:dev0000a"), try item("T2", "new", "1766000000001:0000:dev0000a")], libraryHlc: "1766000000001:0000:dev0000a", nowMs: 2)
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("snapshots").path) == ["DEVICEA-latest.json"])
        let seen = b.otherSnapshots()
        #expect(seen.count == 1)
        #expect(seen[0].items.count == 2 && seen[0].writtenAt == 2 && seen[0].libraryHlc == "1766000000001:0000:dev0000a")
        #expect(a.otherSnapshots().isEmpty) // a device does not read its own snapshot back
        // A file cut short (a copy still arriving from iCloud) is ignored, not half-read.
        try Data(#"{"schemaVersion":1,"deviceId":"DEVICEC","libr"#.utf8).write(to: root.appendingPathComponent("snapshots/DEVICEC-latest.json"))
        #expect(b.otherSnapshots().map(\.deviceId) == ["DEVICEA"])
    }

    @Test func theManifestKeepsEveryDevice() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        try FolderSyncStore(root: root, deviceId: "DEVICEA").touchManifest(label: "Comet", nowMs: 10)
        try FolderSyncStore(root: root, deviceId: "DEVICEB").touchManifest(label: "Chrome", nowMs: 20)
        let manifest = try #require(FolderSyncStore(root: root, deviceId: "DEVICEA").manifest())
        #expect(manifest.schemaVersion == 1)
        #expect(manifest.devices == ["DEVICEA": .init(label: "Comet", lastSeenAt: 10), "DEVICEB": .init(label: "Chrome", lastSeenAt: 20)])
    }
}

@Suite struct LibraryAndBackupTests {
    @Test func aBackupHoldsNoLocalOnlyFieldAndRestoresTheSameEntities() throws {
        var library = Library(deviceId: "01JFDEVICE0000000000ABCDEF", profileLabel: "Comet")
        library.apply([try SyncItem(store: .tabs, fields: tabFields(id: "T1", title: "one", hlc: "1766000000000:0000:dev0000a"))])
        let backup = library.backup(exportedAt: 5)
        let text = String(decoding: try JSON.canonical(backup), as: UTF8.self)
        #expect(!text.contains("lastActiveAt"))
        for key in BackupFile.excludedKeys { #expect(backup[key] == nil) }
        #expect(backup["deviceId8"] == "00abcdef")
        let file = try JSON.decode(BackupFile.self, from: JSON.encode(backup))
        try file.validate()
        var restored = Library(deviceId: "other", profileLabel: "x")
        restored.replace(withBackup: backup, libraryHlc: "h")
        #expect(restored.get(.tabs, "T1")?["title"] == "one")
        #expect(library.libraryHlc == "1766000000000:0000:dev0000a")
    }

    @Test func applyingReportsOnlyWhatChanged() throws {
        var library = Library(deviceId: "d", profileLabel: "p")
        let first = try SyncItem(store: .tabs, fields: tabFields(id: "T1", title: "one", hlc: "1766000000000:0000:dev0000a"))
        #expect(library.apply([first]).count == 1)
        #expect(library.apply([first]).isEmpty)
        let older = try SyncItem(store: .tabs, fields: tabFields(id: "T1", title: "older", hlc: "1765000000000:0000:dev0000a"))
        #expect(library.apply([older]).isEmpty)
        #expect(library.tabs(of: "S1").map(\.title) == ["one"])
    }

    @Test func hourlyBackupsKeepFourteenDaysAndStayInTheirOwnFolder() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let writer = NativeBackupWriter(root: root)
        var library = Library(deviceId: "01JFDEVICE0000000000ABCDEF", profileLabel: "Comet / Work")
        library.apply([try SyncItem(store: .tabs, fields: tabFields(id: "T1", title: "one", hlc: "1766000000000:0000:dev0000a"))])
        let day: Int64 = 86_400_000
        let start: Int64 = 1_766_000_000_000
        for i in 0..<20 {
            try writer.write(library, nowMs: start + Int64(i) * day)
            try writer.write(library, nowMs: start + Int64(i) * day + 3_600_000) // a second run the same day replaces that day's file
        }
        let dir = writer.folder(profileLabel: "Comet / Work", deviceId8: library.deviceId8)
        #expect(dir.lastPathComponent == "Comet-Work-00abcdef")
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path).sorted()
        #expect(names.count == 15)
        #expect(names.last == "latest.json")
        #expect(names.first == "2025-12-23.json") // the run starts 2025-12-17; days 0–5 were dropped, the newest 14 stay
        let latest = try JSON.value(from: Data(contentsOf: dir.appendingPathComponent("latest.json")))
        #expect(latest["tabs"]?.arrayValue?.count == 1)
        #expect(latest["exportedAt"]?.intValue == Int(start + 19 * day + 3_600_000))
    }

    @Test func aProfileLabelCannotClimbOutOfTheBackupFolder() {
        let writer = NativeBackupWriter(root: URL(fileURLWithPath: "/tmp/root"))
        #expect(writer.folder(profileLabel: "../../etc", deviceId8: "abcdef12").path == "/tmp/root/..-..-etc-abcdef12")
        #expect(NativeBackupWriter.safeLabel("..") == "Chromium")
        #expect(NativeBackupWriter.safeLabel("  ") == "Chromium")
        #expect(!NativeBackupWriter.safeLabel("a/b").contains("/"))
    }
}
