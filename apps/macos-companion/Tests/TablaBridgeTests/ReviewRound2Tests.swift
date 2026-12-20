import Foundation
import TablaAI
import TablaCore
import TablaRuntime
import TablaTestSupport
import Testing

private let deviceA = "DEVICEA0000000000000000001"
private let deviceB = "DEVICEB0000000000000000002"
private func isHello(_ message: BridgeMessage) -> Bool { if case .hello = message { true } else { false } }
private func isReply(_ message: BridgeMessage?) -> Bool { if case .domain("reply", _, _)? = message { true } else { false } }
private func item(_ id: String, _ title: String, n: Int) throws -> SyncItem { try SyncItem(store: .tabs, fields: Synthetic.tab(id, space: "S1", title: title, n: n).objectValue!) }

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

/// Checks for the defects found in review round 2.
@Suite(.serialized) struct ReviewRound2 {
    /// The Mac app's copy of a Space can be one edit behind the browser's. A verdict about that copy
    /// was recorded by the browser against tabs the model never saw.
    @Test func aClassificationIsAboutTheTabsTheBrowserSent() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let sent: JSONValue = ["spaceId": "S1", "title": "Recipes, renamed", "tabs": [["id": "T0", "title": "Sourdough starter", "url": "https://example.com/T0"], ["id": "T9", "title": "Opened a moment ago", "url": "https://example.com/new"]]]
        #expect(isReply(peer.request("ai.classifySpace", sent)))
        let judged = try #require(await rig.ai.classified.last)
        #expect(judged == AISpace(id: "S1", title: "Recipes, renamed", tabs: [AITab(id: "T0", title: "Sourdough starter", url: "https://example.com/T0"), AITab(id: "T9", title: "Opened a moment ago", url: "https://example.com/new")]))
        // A tab without an address is a malformed request, not a smaller Space.
        guard case .error(_, let code, _)? = peer.request("ai.classifySpace", ["spaceId": "S1", "tabs": [["id": "T0"]]]) else { Issue.record("malformed tabs must be refused"); return }
        #expect(code == .badRequest)
        // Without tabs (an older extension) the Mac app's own copy is used, as before.
        #expect(isReply(peer.request("ai.classifySpace", ["spaceId": "S1"])))
        #expect(await rig.ai.classified.last?.tabs.map(\.id) == ["T0"])
    }

    /// The browser's revision moves on every merged change, also one older than its newest clock.
    /// The Mac app took the newest clock it had seen instead, so an approval given before the merge still matched.
    @Test func afterAMergeTheMacAppHoldsTheBrowsersNewRevision() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        try await Task.sleep(for: .milliseconds(200))
        let before = try #require(await rig.core.snapshot().profiles.first?.libraryHlc)
        let proposalId = try #require(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [["op": "close_tabs", "spaceId": "S1", "tabIds": ["T0"]]]])["proposalId"]?.stringValue)
        // Another device's change, older than the library's newest clock. The browser merges it and says where its revision is now.
        let merged = Synthetic.hlc(5_000, device: "dev0000a")
        peer.autoReplies["library.remoteDelta"] = { payload in
            let keys = (payload["items"]?.arrayValue ?? []).compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": 1, "libraryHlc": .string(merged), "acceptedKeys": .array(keys)])
        }
        try FolderSyncStore(root: folder, deviceId: deviceB).append([try item("R1", "From the other Mac", n: 1)])
        await rig.core.pullFromFolder(deviceA)
        #expect(await rig.core.snapshot().profiles.first?.libraryHlc == merged)
        #expect(merged != before)
        await rig.core.resolveProposal(proposalId, .approve)
        let late = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(late["ok"] == false && late["status"] == "stale_hlc")
    }

    /// Other devices read a device's snapshot once and follow its change log after that. Edits made
    /// while folder sync was off reached the snapshot only, so those devices never heard of them.
    @Test func editsMadeWhileFolderSyncWasOffReachTheChangeLogWhenItIsTurnedOnAgain() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let folder = rig.home.appendingPathComponent("sync")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        // The other device has seen this one: it has read the snapshot and is at the end of the log.
        var offsets: [String: UInt64] = [:]
        let other = FolderSyncStore(root: folder, deviceId: deviceB)
        _ = other.readNew(offsets: &offsets)
        #expect(other.otherSnapshots().first?.items.contains { $0.entityId == "T0" } == true)

        try await rig.core.configureFolderSync(deviceA, mode: "off", path: nil)
        let edit = try JSON.value(from: JSON.encode(try item("T1", "Made while sync was off", n: 50)))
        #expect(peer.request("library.delta", ["items": [edit], "libraryHlc": .string(Synthetic.hlc(50))]) != nil)
        #expect(other.readNew(offsets: &offsets).isEmpty)
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: folder.path)
        let heard = other.readNew(offsets: &offsets)
        #expect(heard.map(\.entityId) == ["T1"], "only what changed since is added, and it is added")
        // A folder this device has never written to gets a snapshot and no log entries: new readers start from the snapshot.
        let fresh = rig.home.appendingPathComponent("fresh")
        try await rig.core.configureFolderSync(deviceA, mode: "path", path: fresh.path)
        var none: [String: UInt64] = [:]
        #expect(FolderSyncStore(root: fresh, deviceId: deviceB).readNew(offsets: &none).isEmpty)
        #expect(FolderSyncStore(root: fresh, deviceId: deviceB).otherSnapshots().first?.items.count == 3)
    }
}
