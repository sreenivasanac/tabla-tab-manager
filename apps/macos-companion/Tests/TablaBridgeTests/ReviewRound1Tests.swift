import Foundation
import TablaCore
import TablaRuntime
import TablaTestSupport
import Testing

private let deviceA = "DEVICEA0000000000000000001"
private let deviceB = "DEVICEB0000000000000000002"
private func isHello(_ message: BridgeMessage) -> Bool { if case .hello = message { true } else { false } }
private func isRemoteDelta(_ message: BridgeMessage) -> Bool { if case .domain("library.remoteDelta", _, _) = message { true } else { false } }
private func item(_ id: String, _ title: String, n: Int) throws -> SyncItem { try SyncItem(store: .tabs, fields: Synthetic.tab(id, space: "S1", title: title, n: n).objectValue!) }

/// A Mac app with one connected browser profile holding one Space with one tab.
private func connected() async throws -> (rig: Rig, peer: Peer) {
    let rig = try Rig()
    let peer = try Peer(socketPath: rig.socketPath)
    peer.autoReplies["library.remoteDelta"] = { payload in
        let items = payload["items"]?.arrayValue ?? []
        let keys = items.compactMap { i -> JSONValue? in
            guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
            return .string("\(t)/\(id)")
        }
        return .reply(id: "", ["applied": .int(Int64(items.count)), "acceptedKeys": .array(keys)])
    }
    peer.hello(deviceId: deviceA, profileLabel: "Comet")
    _ = peer.next(where: isHello)
    #expect(peer.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(5)), "backup": Synthetic.backup(spaces: [Synthetic.space("S1", title: "Recipes")], tabs: [Synthetic.tab("T0", space: "S1", title: "Sourdough starter")])]) != nil)
    return (rig, peer)
}

/// Checks for the defects found in review round 1.
@Suite(.serialized) struct ReviewRound1 {
    @Test func aBackupFileNeverHoldsAShareLinkKey() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(socketPath: rig.socketPath)
        defer { peer.close() }
        peer.hello(deviceId: deviceA, profileLabel: "Comet")
        _ = peer.next(where: isHello)
        // The extension's snapshot is stored as sent, share link and all.
        let share = "https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42"
        var tab = Synthetic.tab("T0", space: "S1", title: "Shared \(share)", url: share).objectValue!
        tab["favIconUrl"] = .string(share)
        #expect(peer.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(5)), "backup": Synthetic.backup(spaces: [Synthetic.space("S1", title: "Recipes")], tabs: [.object(tab)])]) != nil)
        guard case .domain("reply", _, let written)? = peer.request("backup.write", [:]) else { Issue.record("no backup"); return }
        let folder = URL(fileURLWithPath: try #require(written["path"]?.stringValue)).deletingLastPathComponent()
        for name in try FileManager.default.contentsOfDirectory(atPath: folder.path) {
            let text = try String(contentsOf: folder.appendingPathComponent(name), encoding: .utf8)
            #expect(!text.contains("SENTINELKEY42"), "\(name)")
            #expect(text.contains("https://tabla.pragnyalabs.com/s/tok"), "\(name)")
        }
    }

    @Test func aChangeTheSyncFolderRefusedIsWrittenOnceTheFolderIsBack() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        // The folder cannot be made: a plain file is in the way (an unmounted drive, a full disk).
        let blocker = rig.home.appendingPathComponent("drive")
        try Data("x".utf8).write(to: blocker)
        let folder = blocker.appendingPathComponent("Tabla")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        let edit = try JSON.value(from: JSON.encode(try item("T1", "Made while the folder was away", n: 50)))
        #expect(peer.request("library.delta", ["items": [edit], "libraryHlc": .string(Synthetic.hlc(50))]) != nil)
        #expect(await rig.core.snapshot().profiles.first?.folderSyncError != nil)

        // Kept across a restart of the Mac app, too.
        await rig.core.flush()
        peer.close()
        rig.stopServer(fresh: true)
        await rig.core.warmUp()
        try rig.startServer()
        let again = try Peer(socketPath: rig.socketPath)
        defer { again.close() }
        again.autoReplies["library.remoteDelta"] = { _ in .reply(id: "", ["applied": 0, "acceptedKeys": .array([])]) }
        again.hello(deviceId: deviceA, profileLabel: "Comet")
        _ = again.next(where: isHello)

        try FileManager.default.removeItem(at: blocker)
        await rig.core.tick()
        var offsets: [String: UInt64] = [:]
        let seen = FolderSyncStore(root: folder, deviceId: deviceB).readNew(offsets: &offsets)
        #expect(seen.contains { $0.entityId == "T1" }, "the other device never hears of the edit")
        #expect(await rig.core.snapshot().profiles.first?.folderSyncError == nil)
        // Written once: the next look has nothing owed.
        await rig.core.tick()
        #expect(FolderSyncStore(root: folder, deviceId: deviceB).readNew(offsets: &offsets).isEmpty)
    }

    @Test func twoLooksAtTheFolderAtOnceSendItsChangesToTheBrowserOnce() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        // The browser takes a while to answer, as it does with a large change.
        peer.autoReplies["library.remoteDelta"] = { payload in
            Thread.sleep(forTimeInterval: 0.4)
            let items = payload["items"]?.arrayValue ?? []
            let keys = items.compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": .int(Int64(items.count)), "acceptedKeys": .array(keys)])
        }
        try FolderSyncStore(root: folder, deviceId: deviceB).append([try item("R1", "From the other Mac", n: 80)])
        async let first: Void = rig.core.pullFromFolder(deviceA)
        async let second: Void = rig.core.pullFromFolder(deviceA)
        _ = await (first, second)
        try await Task.sleep(for: .milliseconds(200))
        #expect(peer.received(isRemoteDelta) == 1)
        #expect(await rig.core.snapshot().profiles.first?.tabs == 2)
    }

    @Test func choosingAnotherFolderWhileTheBrowserAnswersDoesNotCarryTheOldFoldersPlaceOver() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let old = rig.home.appendingPathComponent("old"), new = rig.home.appendingPathComponent("new")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: old.path)
        try await Task.sleep(for: .milliseconds(200))
        let delivered = Titles()
        peer.autoReplies["library.remoteDelta"] = { payload in
            let titles = (payload["items"]?.arrayValue ?? []).compactMap { $0["entityId"]?.stringValue }
            if titles.contains("A1") { Thread.sleep(forTimeInterval: 0.4) } // the old folder's read is still being answered
            delivered.add(titles)
            let keys = (payload["items"]?.arrayValue ?? []).compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": .int(Int64(titles.count)), "acceptedKeys": .array(keys)])
        }
        // The other device wrote far more to the old folder than to the new one.
        try FolderSyncStore(root: old, deviceId: deviceB).append(try (1...6).map { try item("A\($0)", "In the old folder \($0)", n: 60 + $0) })
        try FolderSyncStore(root: new, deviceId: deviceB).append([try item("B1", "In the new folder", n: 80)])
        async let pull: Void = rig.core.pullFromFolder(deviceA)
        try await Task.sleep(for: .milliseconds(100))
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: new.path)
        await pull
        try await Task.sleep(for: .milliseconds(300))
        await rig.core.pullFromFolder(deviceA)
        #expect(delivered.all.contains("B1"))
        // A later line in the new folder sits before the old folder's last position: it must still be read.
        try FolderSyncStore(root: new, deviceId: deviceB).append([try item("B2", "Later, in the new folder", n: 90)])
        await rig.core.pullFromFolder(deviceA)
        #expect(delivered.all.contains("B2"))
        #expect(delivered.all.filter { $0 == "B1" }.count == 1)
    }

    @Test func aProfileIsIndexedAgainWhenTheModelForMeaningArrives() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        await rig.core.flush()
        try await Task.sleep(for: .milliseconds(600))
        let before = await rig.ai.indexCalls[deviceA] ?? 0
        await rig.core.tick()
        try await Task.sleep(for: .milliseconds(200))
        #expect(await rig.ai.indexCalls[deviceA] == before) // fully indexed: nothing to redo
        await rig.ai.setNothingEmbedded(true)
        await rig.core.tick()
        try await Task.sleep(for: .milliseconds(300))
        #expect(await rig.ai.indexCalls[deviceA] == before + 1)
    }
}

@Suite(.serialized) struct FolderWatcherTests {
    /// Review round 1: the old watch was on the `ops` directory, which reports files added or
    /// removed. Every ordinary change is a line appended to a file that already exists.
    @Test func aLineAppendedToAnExistingOpsFileIsNoticed() async throws {
        let root = URL(fileURLWithPath: "/tmp/tabla-watch-\(UUID().uuidString.prefix(8))", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let other = FolderSyncStore(root: root, deviceId: deviceB)
        try other.append([try item("R0", "Already there", n: 1)])
        let fired = Counter()
        let watcher = FolderWatcher { fired.bump() }
        defer { watcher.stop() }
        watcher.update([root])
        try await Task.sleep(for: .milliseconds(800)) // the stream's own start-up
        let quiet = fired.value
        try other.append([try item("R1", "Appended", n: 2)])
        #expect(await fired.waits(above: quiet, seconds: 10))
        // Asked to watch the same folders again, the stream is left alone and keeps reporting.
        watcher.update([root])
        let then = fired.value
        try other.append([try item("R2", "Appended again", n: 3)])
        #expect(await fired.waits(above: then, seconds: 10))
        // Stopped, it reports nothing.
        watcher.update([])
        try await Task.sleep(for: .milliseconds(600))
        let after = fired.value
        try other.append([try item("R3", "Nobody is watching", n: 4)])
        try await Task.sleep(for: .milliseconds(1200))
        #expect(fired.value == after)
    }
}

private final class Titles: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [String] = []
    var all: [String] { lock.withLock { seen } }
    func add(_ more: [String]) { lock.withLock { seen += more } }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func bump() { lock.withLock { count += 1 } }
    func waits(above floor: Int, seconds: Double) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if value > floor { return true }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return value > floor
    }
}
