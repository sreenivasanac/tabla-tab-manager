import Foundation
import TablaCore
import TablaRuntime
import TablaTestSupport
import Testing

private let deviceA = "DEVICEA0000000000000000001"
private let deviceB = "DEVICEB0000000000000000002"
private func isHello(_ message: BridgeMessage) -> Bool { if case .hello = message { true } else { false } }
private func item(_ id: String, _ title: String, n: Int, filler: Int = 0) throws -> SyncItem { try SyncItem(store: .tabs, fields: Synthetic.tab(id, space: "S1", title: title, n: n, filler: filler).objectValue!) }

private final class Batches: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [[(id: String, title: String)]] = []
    var all: [[(id: String, title: String)]] { lock.withLock { seen } }
    func add(_ batch: [(id: String, title: String)]) { lock.withLock { seen.append(batch) } }
}

private func connected(batchBytes: Int? = nil) async throws -> (rig: Rig, peer: Peer) {
    let rig = try Rig(remoteDeltaBatchBytes: batchBytes)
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

/// Checks for the defects found in review round 3.
@Suite(.serialized) struct ReviewRound3 {
    /// A device back after a long time has much to hear. It all went in one transfer, which the
    /// bridge refuses above 32 MiB, and the same transfer was then tried again for ever.
    @Test func aLongCatchUpGoesToTheBrowserInBatchesWithEachEntityOnce() async throws {
        let (rig, peer) = try await connected(batchBytes: 20_000) // small, so a small library shows the batching
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        let batches = Batches()
        peer.autoReplies["library.remoteDelta"] = { payload in
            let items = payload["items"]?.arrayValue ?? []
            batches.add(items.map { ($0["entityId"]?.stringValue ?? "", $0["payload"]?["title"]?.stringValue ?? "") })
            let keys = items.compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": .int(Int64(items.count)), "acceptedKeys": .array(keys)])
        }
        // Other tabs, several batches' worth, and one tab edited four times.
        let other = FolderSyncStore(root: folder, deviceId: deviceB)
        try other.append(try (0..<4).map { try item("R0", "Edit \($0)", n: 100 + $0) })
        try other.append(try (1...60).map { try item("R\($0)", "Remote \($0)", n: 1_000 + $0, filler: 1_000) })
        await rig.core.pullFromFolder(deviceA)
        let seen = batches.all
        #expect(seen.count >= 3, "\(seen.count) transfer(s)")
        let ids = seen.flatMap { $0.map(\.id) }
        #expect(ids.count == 61 && Set(ids).count == 61)
        #expect(seen.flatMap { $0 }.first { $0.id == "R0" }?.title.hasPrefix("Edit 3") == true)
        #expect(await rig.core.snapshot().profiles.first?.tabs == 62)
        // Nothing is owed afterwards.
        await rig.core.pullFromFolder(deviceA)
        #expect(batches.all.count == seen.count)
    }

    /// The browser's answer to a merge can arrive after a newer revision from the browser itself.
    @Test func aLateMergeAnswerDoesNotMoveTheRevisionBackwards() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        let newest = Synthetic.hlc(9_000)
        let edit = try JSON.value(from: JSON.encode(try item("T1", "Made in the browser", n: 50)))
        #expect(peer.request("library.delta", ["items": [edit], "libraryHlc": .string(newest)]) != nil)
        peer.autoReplies["library.remoteDelta"] = { payload in
            let keys = (payload["items"]?.arrayValue ?? []).compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": 1, "libraryHlc": .string(Synthetic.hlc(7_000)), "acceptedKeys": .array(keys)])
        }
        try FolderSyncStore(root: folder, deviceId: deviceB).append([try item("R1", "From the other Mac", n: 1)])
        await rig.core.pullFromFolder(deviceA)
        #expect(await rig.core.snapshot().profiles.first?.libraryHlc == newest)
    }

    /// An item the browser skipped (not in `acceptedKeys`) must never merge into the Mac library.
    @Test func itemsRejectedByTheBrowserDoNotMergeIntoTheMacLibrary() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        peer.autoReplies["library.remoteDelta"] = { _ in .reply(id: "", ["applied": 1, "acceptedKeys": .array([.string("tab/KEEP1")])]) }
        try FolderSyncStore(root: folder, deviceId: deviceB).append([
            try item("KEEP1", "Accepted", n: 10),
            try item("DROP2", "Rejected", n: 11),
        ])
        await rig.core.pullFromFolder(deviceA)
        // Initial T0 + KEEP1 must remain; DROP2 must not have merged.
        let tabIds = Set((await rig.core.libraryBackup(deviceA)?["tabs"]?.arrayValue ?? []).compactMap { $0["id"]?.stringValue })
        #expect(tabIds == ["T0", "KEEP1"])
    }

    /// A reply omitting `acceptedKeys` must not acknowledge delivery or advance folder offsets.
    @Test func missingAcceptedKeysDoesNotAcknowledgeOrAdvanceOffsets() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        peer.autoReplies["library.remoteDelta"] = { _ in .reply(id: "", ["applied": 1]) }
        try FolderSyncStore(root: folder, deviceId: deviceB).append([try item("M1", "Wait for retry", n: 10)])
        await rig.core.pullFromFolder(deviceA)
        let afterMissing = Set((await rig.core.libraryBackup(deviceA)?["tabs"]?.arrayValue ?? []).compactMap { $0["id"]?.stringValue })
        #expect(afterMissing == ["T0"])
        // Once the browser replies with acceptedKeys, the unacknowledged item is delivered on retry.
        peer.autoReplies["library.remoteDelta"] = { _ in .reply(id: "", ["applied": 1, "acceptedKeys": .array([.string("tab/M1")])]) }
        await rig.core.pullFromFolder(deviceA)
        let afterRetry = Set((await rig.core.libraryBackup(deviceA)?["tabs"]?.arrayValue ?? []).compactMap { $0["id"]?.stringValue })
        #expect(afterRetry == ["T0", "M1"])
    }

    /// If persisting config fails, the change must throw and leave the previous setting active.
    @Test func failedConfigSaveDoesNotAcknowledgeFolderSyncChange() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        let configUrl = rig.supportDirectory.appendingPathComponent("config.json")
        try? FileManager.default.removeItem(at: configUrl)
        try FileManager.default.createDirectory(at: configUrl, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: configUrl.appendingPathComponent("keep"))
        var failed = false
        do { try await rig.core.configureFolderSync(deviceA, mode: "off", path: nil) } catch { failed = true }
        #expect(failed, "configureFolderSync must throw when config.json cannot be written")
        #expect(await rig.core.snapshot().profiles.first?.folderSync?.path == folder.path)
    }
}
