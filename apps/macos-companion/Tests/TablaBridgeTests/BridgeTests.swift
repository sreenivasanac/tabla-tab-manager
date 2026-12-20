import Foundation
import TablaCore
import TablaRuntime
import TablaTestSupport
import Testing

private func isStatus(_ status: String) -> (BridgeMessage) -> Bool { { $0 == .bridgeStatus(companion: status) } }
private func isHello(_ message: BridgeMessage) -> Bool { if case .hello = message { true } else { false } }

/// These tests start the real `tabla-bridge` binary and talk to it over its stdio, as a browser does.
// Every test here talks to a socket with calls that wait on a thread. Swift Testing runs tests in
// parallel on a pool with one thread per core. When more tests wait at once than there are threads,
// none is left for the Mac app's side to answer them, and they all time out together (seen at 20
// tests on 14 cores). So each suite here and in TablaMCPTests runs its tests one after another;
// suites still run side by side.
@Suite(.serialized) struct RealBridge {
    @Test func aFiveMegabyteLibraryCrossesTheBridgeInChunksAndIsVerified() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        defer { peer.close() }
        #expect(peer.next(where: isStatus("connected")) != nil)
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        guard case .hello(let hello) = try #require(peer.next(where: isHello)) else { return }
        #expect(hello.role == .companion && hello.capabilities.foundationModels)

        let payload = Synthetic.snapshot(tabs: 2_000, atLeast: 5 * 1024 * 1024)
        let message = BridgeMessage.domain(type: "library.syncSnapshot", id: "snap-1", payload: payload)
        let bytes = try message.data()
        #expect(bytes.count >= 5 * 1024 * 1024)
        // Exactly these bytes are chunked and sent (encoding the message again could order its keys differently).
        peer.sendFrames(Chunker.frames(for: bytes, messageType: message.type, transferId: "five-mb"))
        guard case .domain("reply", "snap-1", let reply) = try #require(peer.next(timeout: 30) { if case .domain("reply", "snap-1", _) = $0 { true } else { false } }) else { return }
        // The Mac app answers with the checksum of the bytes it put back together: the same bytes that were sent.
        #expect(reply["sha256"]?.stringValue == JSON.sha256Hex(bytes))
        #expect(peer.largestFrameSent <= Tabla.bridgeChunkBytes)
        let summary = try #require(await rig.core.snapshot().profiles.first)
        #expect(summary.tabs == 2_000 && summary.spaces == 1 && summary.connected)
        #expect(summary.lastSnapshotSha256 == JSON.sha256Hex(bytes))
        #expect(peer.process?.isRunning == true)
    }

    @Test func aMessageOverOneMebibyteFromTheMacAppReachesTheBrowserInChunks() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        defer { peer.close() }
        peer.autoReplies["library.remoteDelta"] = { payload in
            let items = payload["items"]?.arrayValue ?? []
            let keys = items.compactMap { i -> JSONValue? in
                guard let t = i["entityType"]?.stringValue, let id = i["entityId"]?.stringValue else { return nil }
                return .string("\(t)/\(id)")
            }
            return .reply(id: "", ["applied": .int(Int64(items.count)), "acceptedKeys": .array(keys)])
        }
        _ = peer.next(where: isStatus("connected"))
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        _ = peer.next(where: isHello)
        // The Mac app gets its content from a sync folder another device wrote to.
        #expect(peer.request("library.syncSnapshot", Synthetic.snapshot(tabs: 1, atLeast: 10)) != nil)
        let folder = rig.home.appendingPathComponent("sync")
        let other = FolderSyncStore(root: folder, deviceId: "DEVICEB0000000000000000002")
        let big = try (0..<400).map { i in try SyncItem(store: .tabs, fields: Synthetic.tab("R\(i)", space: "S1", title: "Remote \(i)", n: 20_000 + i, filler: 4_000).objectValue!) }
        try other.append(big)
        try await rig.core.configureFolderSync("DEVICEA0000000000000000001", mode: "path", path: folder.path)

        let delta = try #require(peer.next(timeout: 20) { if case .domain("library.remoteDelta", _, _) = $0 { true } else { false } })
        guard case .domain(_, _, let payload) = delta else { return }
        #expect(payload["items"]?.arrayValue?.count == 400)
        // It was more than Chrome's 1 MiB host-to-extension limit, so it came as a verified chunked transfer.
        let transfer = try #require(peer.chunkedReceived.first { $0.0 == "library.remoteDelta" })
        #expect(transfer.1 > 1_048_576)
        #expect(peer.process?.isRunning == true)
        // The Mac app took the extension's answer as delivery and now holds the remote tabs too.
        try await Task.sleep(for: .milliseconds(300))
        #expect(await rig.core.snapshot().profiles.first?.tabs == 401)
    }

    @Test func aDisconnectMidTransferDeliversNothingAndTheBridgeRecoversWhenTheMacAppReturns() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        defer { peer.close() }
        _ = peer.next(where: isStatus("connected"))
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        _ = peer.next(where: isHello)

        let message = BridgeMessage.domain(type: "library.syncSnapshot", id: "snap-1", payload: Synthetic.snapshot(tabs: 500, atLeast: 2 * 1024 * 1024))
        let frames = Chunker.frames(for: try message.data(), messageType: message.type, transferId: "half")
        peer.sendFrames(Array(frames.prefix(frames.count / 2)))
        try await Task.sleep(for: .milliseconds(200))
        rig.stopServer(fresh: true) // the Mac app quits in the middle of the transfer
        #expect(peer.next(where: isStatus("absent")) != nil)
        peer.sendFrames(Array(frames.suffix(from: frames.count / 2))) // the rest goes nowhere
        #expect(peer.process?.isRunning == true)

        try rig.startServer()
        #expect(peer.next(timeout: 15, where: isStatus("connected")) != nil)
        // Half a library was never applied: the new Mac app knows no profile until the extension says hello again.
        #expect(await rig.core.snapshot().profiles.isEmpty)
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        #expect(peer.next(where: isHello) != nil)
        guard case .domain("reply", _, let reply) = try #require(peer.request("library.syncSnapshot", message.payloadForTest, timeout: 30)) else { Issue.record("no reply after recovery"); return }
        #expect(reply["libraryHlc"] != nil)
        #expect(await rig.core.snapshot().profiles.first?.tabs == 500)
    }

    @Test func theBridgeStartsWithoutTheMacAppAndConnectsWhenItAppears() async throws {
        let rig = try Rig(start: false)
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        defer { peer.close() }
        #expect(peer.next(where: isStatus("absent")) != nil)
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet") // dropped: nobody is there
        try await Task.sleep(for: .milliseconds(200))
        #expect(peer.process?.isRunning == true)
        try rig.startServer()
        #expect(peer.next(timeout: 15, where: isStatus("connected")) != nil)
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        #expect(peer.next(where: isHello) != nil)
    }

    @Test func aSingleFrameOverOneMebibyteDoesNotStopTheBridgeAndOneOverTheLimitIsRefused() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        defer { peer.close() }
        _ = peer.next(where: isStatus("connected"))
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        _ = peer.next(where: isHello)
        // 2 MiB in one frame (an extension that did not chunk): relayed, applied, answered.
        let unchunked = try BridgeMessage.domain(type: "library.syncSnapshot", id: "one-frame", payload: Synthetic.snapshot(tabs: 300, atLeast: 2 * 1024 * 1024)).data()
        #expect(unchunked.count > 1_048_576)
        peer.sendBytes(unchunked)
        #expect(peer.next(timeout: 20) { if case .domain("reply", "one-frame", _) = $0 { true } else { false } } != nil)
        // Over the 32 MiB limit: refused with an error frame, and the bridge keeps running.
        peer.sendBytes(Data(repeating: 0x20, count: Tabla.bridgeMaxTransferBytes + 1024))
        guard case .error(_, let code, _) = try #require(peer.next(timeout: 20) { if case .error = $0 { true } else { false } }) else { return }
        #expect(code == .frameTooLarge)
        #expect(peer.process?.isRunning == true)
        guard case .domain("reply", _, let status) = try #require(peer.request("status.get", [:])) else { Issue.record("the bridge stopped relaying"); return }
        #expect(status["version"]?.stringValue == Tabla.companionVersion)
    }

    @Test func theBridgeExitsWhenTheBrowserClosesItsEnd() throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(bridge: builtProduct("tabla-bridge"), environment: rig.environment)
        _ = peer.next(where: isStatus("connected"))
        peer.close()
        #expect(peer.process?.isRunning == false)
        #expect(peer.process?.terminationStatus == 0)
    }
}

extension BridgeMessage {
    var payloadForTest: JSONValue { if case .domain(_, _, let payload) = self { payload } else { .null } }
}

@Suite(.serialized) struct TwoProfiles {
    @Test func twoBrowserProfilesNeverSeeEachOthersLibrarySearchChangesOrBackups() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let a = try Peer(socketPath: rig.socketPath), b = try Peer(socketPath: rig.socketPath)
        defer { a.close(); b.close() }
        let idA = "DEVICEA0000000000000000001", idB = "DEVICEB0000000000000000002"
        a.hello(deviceId: idA, profileLabel: "Comet")
        b.hello(deviceId: idB, profileLabel: "Comet Work")
        _ = a.next(where: isHello); _ = b.next(where: isHello)
        #expect(a.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(5)), "backup": Synthetic.backup(spaces: [Synthetic.space("SA", title: "Recipes")], tabs: [Synthetic.tab("TA", space: "SA", title: "Sourdough starter")])]) != nil)
        #expect(b.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(6)), "backup": Synthetic.backup(spaces: [Synthetic.space("SB", title: "Invoices")], tabs: [Synthetic.tab("TB", space: "SB", title: "Quarterly invoice")])]) != nil)
        await rig.core.flush()

        // Each profile's search finds only its own tabs.
        guard case .domain(_, _, let own) = try #require(a.request("search.semantic", ["query": "sourdough"])), case .domain(_, _, let foreign) = try #require(a.request("search.semantic", ["query": "invoice"])) else { return }
        #expect(own["hits"]?.arrayValue?.first?["tabId"] == "TA")
        #expect(foreign["hits"]?.arrayValue?.isEmpty == true)

        // MCP reads name the profile they came from and hold only its spaces.
        let listA = await rig.core.callTool("tabla_list_spaces", arguments: ["profile": "Comet"])
        let listB = await rig.core.callTool("tabla_list_spaces", arguments: ["profile": "comet work"])
        #expect(listA["spaces"]?.arrayValue?.map { $0["title"] } == ["Recipes"])
        #expect(listA["profile"]?["profileLabel"] == "Comet")
        #expect(listB["spaces"]?.arrayValue?.map { $0["title"] } == ["Invoices"])

        // A change for one profile goes to that profile's browser and no other.
        b.autoReplies["mcp.request"] = { _ in .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-b"]]) }
        a.autoReplies["mcp.request"] = { _ in .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-a"]]) }
        let applied = await rig.core.callTool("tabla_apply_changes", arguments: ["profile": .string(idB), "ops": [["op": "rename_space", "spaceId": "SB", "title": "Bills"]]])
        #expect(applied["batchId"] == "batch-b")
        #expect(a.received { if case .domain("mcp.request", _, _) = $0 { true } else { false } } == 0)
        #expect(b.received { if case .domain("mcp.request", _, _) = $0 { true } else { false } } == 1)

        // Caches and backups sit in per-profile files and folders.
        let support = rig.supportDirectory
        #expect(try Set(FileManager.default.contentsOfDirectory(atPath: support.appendingPathComponent("library-cache").path)) == ["\(idA).json", "\(idB).json"])
        #expect(try Set(FileManager.default.contentsOfDirectory(atPath: support.appendingPathComponent("backups").path)) == ["Comet-00000001", "Comet-Work-00000002"])
        let backupA = try String(contentsOf: support.appendingPathComponent("backups/Comet-00000001/latest.json"), encoding: .utf8)
        #expect(backupA.contains("Sourdough") && !backupA.contains("invoice"))
        let cacheA = try String(contentsOf: support.appendingPathComponent("library-cache/\(idA).json"), encoding: .utf8)
        #expect(cacheA.contains("Recipes") && !cacheA.contains("Invoices"))

        // One profile disconnecting leaves the other connected.
        a.close()
        try await Task.sleep(for: .milliseconds(300))
        let after = await rig.core.snapshot().profiles
        #expect(after.first { $0.deviceId == idA }?.connected == false)
        #expect(after.first { $0.deviceId == idB }?.connected == true)
    }

    @Test func aDeviceIdThatIsNotAFileNameIsRefused() throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(socketPath: rig.socketPath)
        defer { peer.close() }
        peer.hello(deviceId: "../../etc/passwd", profileLabel: "x")
        guard case .error(_, let code, _) = try #require(peer.next { if case .error = $0 { true } else { false } }) else { return }
        #expect(code == .badRequest)
        #expect(!FileManager.default.fileExists(atPath: rig.supportDirectory.appendingPathComponent("library-cache").path))
    }

    @Test func aRestartedMacAppAnswersReadsFromItsCacheWhileTheBrowserIsClosed() async throws {
        let rig = try Rig()
        defer { rig.cleanUp() }
        let peer = try Peer(socketPath: rig.socketPath)
        peer.hello(deviceId: "DEVICEA0000000000000000001", profileLabel: "Comet")
        _ = peer.next(where: isHello)
        #expect(peer.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(5)), "backup": Synthetic.backup(spaces: [Synthetic.space("SA", title: "Recipes")], tabs: [Synthetic.tab("TA", space: "SA", title: "Sourdough starter")])]) != nil)
        await rig.core.flush()
        peer.close()
        rig.stopServer(fresh: true)
        await rig.core.warmUp()
        let list = await rig.core.callTool("tabla_list_spaces", arguments: [:])
        #expect(list["spaces"]?.arrayValue?.first?["title"] == "Recipes")
        let search = await rig.core.callTool("tabla_search", arguments: ["query": "sourdough"])
        #expect(search["hits"]?.arrayValue?.first?["tabId"] == "TA")
        // Changing anything needs the browser.
        let write = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [["op": "rename_space", "spaceId": "SA", "title": "Food"]]])
        #expect(write["ok"] == false && write["status"] == "extension_disconnected")
        #expect(write["message"] == "Open your browser to apply changes")
    }
}
