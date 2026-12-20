import Foundation
import TablaCore
import TablaRuntime
import TablaTestSupport
import Testing

private let deviceA = "DEVICEA0000000000000000001"
private func isHello(_ message: BridgeMessage) -> Bool { if case .hello = message { true } else { false } }
private func isMcpRequest(_ message: BridgeMessage) -> Bool { if case .domain("mcp.request", _, _) = message { true } else { false } }

/// A Mac app with one connected browser profile holding two Spaces: "Inbox" (8 tabs) and "Research" (1 tab).
private func connected() async throws -> (rig: Rig, peer: Peer) {
    let rig = try Rig()
    let peer = try Peer(socketPath: rig.socketPath)
    peer.hello(deviceId: deviceA, profileLabel: "Comet")
    _ = peer.next(where: isHello)
    let tabs = (0..<8).map { Synthetic.tab("T\($0)", space: "S1", title: "Inbox tab \($0)", n: $0) } + [Synthetic.tab("R0", space: "S2", title: "Paper", n: 20)]
    let reply = peer.request("library.syncSnapshot", ["libraryHlc": .string(Synthetic.hlc(100)), "backup": Synthetic.backup(spaces: [Synthetic.space("S1", title: "Inbox"), Synthetic.space("S2", title: "Research", n: 1)], tabs: tabs)])
    #expect(reply != nil)
    // The stand-in extension applies whatever it is sent and answers with an undo batch.
    peer.autoReplies["mcp.request"] = { payload in
        // Asked what an undo would do, it describes a one-tab rename: nothing that needs approval.
        if payload["action"] == "describe_undo" { return .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["label": "Renamed a tab", "tabs": 1, "destructive": false]]) }
        return .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": .string("batch-\(payload["action"]?.stringValue ?? "")")]])
    }
    return (rig, peer)
}

private func move(_ n: Int) -> JSONValue { ["op": "move_tabs", "tabIds": .array((0..<n).map { .string("T\($0)") }), "fromSpaceId": "S1", "toSpaceId": "S2"] }

@Suite(.serialized) struct ApprovalGateOverTheSocket {
    @Test func fiveTabsApplyAtOnceAndSixNeedApproval() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let five = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(5)]])
        #expect(five["ok"] == true && five["status"] == "applied" && five["batchId"] == "batch-apply")
        #expect(five["profile"]?["profileLabel"] == "Comet")
        guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(sent["action"] == "apply" && sent["expectedLibraryHlc"] == .string(Synthetic.hlc(100)))

        let six = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])
        #expect(six["ok"] == true && six["status"] == "approval_required")
        #expect(six["summary"] == ["Move 6 tabs from Inbox to Research"])
        #expect(six["confirmToken"] == nil) // nothing the caller holds can approve it
        let proposalId = try #require(six["proposalId"]?.stringValue)
        // Nothing reached the browser, and asking again before the person answers changes nothing.
        try await Task.sleep(for: .milliseconds(150))
        #expect(peer.received(isMcpRequest) == 0)
        let early = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(early["ok"] == false && early["status"] == "awaiting_user")
        #expect(peer.received(isMcpRequest) == 0)

        // The proposal shown in the Mac app is bound to exactly these ops and this library revision.
        let shown = try #require(await rig.core.awaitingProposals().first)
        #expect(shown.id == proposalId && shown.profileLabel == "Comet" && shown.expectedLibraryHlc == Synthetic.hlc(100))
        #expect(shown.diffHash == JSON.sha256Hex(try JSON.canonical(JSONValue.array([move(6)]))))
        #expect(shown.expiresAt - shown.createdAt == 300_000)

        #expect(await rig.core.resolveProposal(proposalId, .approve))
        let applied = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(applied["status"] == "applied" && applied["batchId"] == "batch-apply")
        #expect(peer.next(where: isMcpRequest) != nil)
        // An approval is spent by its first use.
        let replay = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(replay["ok"] == false && replay["status"] == "already_used")
        #expect(peer.received(isMcpRequest) == 0)
    }

    @Test func closingOneTabOrDeletingOrArchivingASpaceNeedsApprovalButUnarchivingDoesNot() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        for op: JSONValue in [["op": "close_tabs", "spaceId": "S1", "tabIds": ["T0"]], ["op": "delete_space", "spaceId": "S2"], ["op": "archive_space", "spaceId": "S2", "archived": true]] {
            let result = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [op]])
            #expect(result["status"] == "approval_required", "\(op)")
        }
        #expect(peer.received(isMcpRequest) == 0)
        let gentle = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [["op": "archive_space", "spaceId": "S2", "archived": false], ["op": "rename_space", "spaceId": "S1", "title": "In"]]])
        #expect(gentle["status"] == "applied")
        // Several small ops are counted together: 3 + 3 tabs is a bulk change.
        let split = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(3), ["op": "move_tabs", "tabIds": ["T3", "T4", "T5"], "fromSpaceId": "S1", "toSpaceId": "S2"]]])
        #expect(split["status"] == "approval_required")
    }

    @Test func aRestoreAlwaysNeedsApprovalAndIsForwardedOnceApproved() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let asked = await rig.core.callTool("tabla_restore_snapshot", arguments: ["spaceId": "S1", "snapshotId": "snap-1", "tabIds": ["T0"]])
        #expect(asked["status"] == "approval_required" && asked["summary"] == ["Restore 1 tab of Inbox from a snapshot"])
        let proposalId = try #require(asked["proposalId"]?.stringValue)
        // A proposal made by one tool cannot be spent through another.
        let wrongTool = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(wrongTool["ok"] == false && wrongTool["status"] == "bad_request")
        await rig.core.resolveProposal(proposalId, .approve)
        let done = await rig.core.callTool("tabla_restore_snapshot", arguments: ["proposalId": .string(proposalId)])
        #expect(done["status"] == "applied" && done["batchId"] == "batch-restore_snapshot")
        guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(sent["action"] == "restore_snapshot" && sent["snapshotId"] == "snap-1" && sent["tabIds"] == ["T0"])
    }

    @Test func declinedDismissedAndExpiredProposalsNeverApply() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        func propose() async throws -> String { try #require(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])["proposalId"]?.stringValue) }

        let declined = try await propose()
        await rig.core.resolveProposal(declined, .decline)
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(declined)])["status"] == "declined")
        #expect(await rig.core.resolveProposal(declined, .approve) == false) // an answer is final

        let dismissed = try await propose()
        await rig.core.resolveProposal(dismissed, .dismiss)
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(dismissed)])["status"] == "dismissed")

        let expired = try await propose()
        rig.clock.advance(ms: 300_001)
        #expect(await rig.core.resolveProposal(expired, .approve) == false) // too late to approve
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(expired)])["status"] == "expired")

        // Approved in time, but used after the 5 minutes ran out.
        let late = try await propose()
        #expect(await rig.core.resolveProposal(late, .approve))
        rig.clock.advance(ms: 300_001)
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(late)])["status"] == "expired")
        try await Task.sleep(for: .milliseconds(150))
        #expect(peer.received(isMcpRequest) == 0)
    }

    @Test func anApprovalIsRefusedOnceTheLibraryHasChanged() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let proposalId = try #require(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])["proposalId"]?.stringValue)
        await rig.core.resolveProposal(proposalId, .approve)
        // The person keeps browsing: a tab's title changes and the library revision moves on.
        var renamed = Synthetic.tab("T7", space: "S1", title: "Inbox tab 7 (edited)", n: 200).objectValue!
        renamed["fieldHlcs"] = ["title": .string(Synthetic.hlc(200))]
        let item = try SyncItem(store: .tabs, fields: renamed)
        #expect(peer.request("library.delta", ["libraryHlc": .string(Synthetic.hlc(200)), "items": [try JSON.value(from: JSON.encode(item))]]) != nil)
        #expect(await rig.core.proposalIsStale(proposalId))
        let stale = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(stale["ok"] == false && stale["status"] == "stale_hlc")
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])["status"] == "stale_hlc")
        #expect(peer.received(isMcpRequest) == 0)
    }

    @Test func noArgumentACallerCanSendApprovesAChange() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        // Extra fields that look like approvals are ignored: the change still waits for the person.
        let forged = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)], "confirmToken": "yes", "approved": true, "autoApprove": true])
        #expect(forged["status"] == "approval_required")
        let invented = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": "made-up-id"])
        #expect(invented["ok"] == false && invented["status"] == "unknown_proposal")
        // The diff hash the caller was shown is not an approval either.
        let hash = try #require(forged["diffHash"]?.stringValue)
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(hash)])["status"] == "unknown_proposal")
        try await Task.sleep(for: .milliseconds(150))
        #expect(peer.received(isMcpRequest) == 0)
    }

    @Test func withTheBrowserClosedWritesSayOpenYourBrowserAndAnApprovalIsNotSpent() async throws {
        let (rig, peer) = try await connected()
        defer { rig.cleanUp() }
        let proposalId = try #require(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])["proposalId"]?.stringValue)
        await rig.core.resolveProposal(proposalId, .approve)
        peer.close()
        try await Task.sleep(for: .milliseconds(300))
        for (tool, args) in [("tabla_apply_changes", ["ops": [move(1)]] as JSONValue), ("tabla_apply_changes", ["ops": [move(6)]]), ("tabla_apply_changes", ["proposalId": .string(proposalId)]),
                             ("tabla_restore_snapshot", ["spaceId": "S1", "snapshotId": "x"]), ("tabla_undo_batch", ["batchId": "b"]), ("tabla_get_theme", [:]), ("tabla_set_theme", ["presetId": "tokyo-night"])] {
            let result = await rig.core.callTool(tool, arguments: args)
            #expect(result["ok"] == false && result["status"] == "extension_disconnected" && result["message"] == "Open your browser to apply changes", "\(tool)")
        }
        // The browser comes back: the approval, untouched, still works.
        let again = try Peer(socketPath: rig.socketPath)
        defer { again.close() }
        again.autoReplies["mcp.request"] = { _ in .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-later"]]) }
        again.hello(deviceId: deviceA, profileLabel: "Comet")
        _ = again.next(where: isHello)
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])["batchId"] == "batch-later")
    }

    /// Review round 1: `tabla_undo_batch` went straight to the browser, so undoing an approved
    /// 6-tab move moved 6 tabs back with no approval, and undoing a create deleted without one.
    @Test func anUndoThatMovesManyTabsOrRemovesSomethingNeedsApproval() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        for what: JSONValue in [["label": "Moved 6 tabs", "tabs": 6, "destructive": false], ["label": "Created a space", "tabs": 0, "destructive": true], [:]] {
            peer.autoReplies["mcp.request"] = { payload in
                payload["action"] == "describe_undo" ? .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": what]) : .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-undo"]])
            }
            let asked = await rig.core.callTool("tabla_undo_batch", arguments: ["batchId": "batch-apply"])
            #expect(asked["status"] == "approval_required", "\(what)")
            // The sheet says what is known; an unreadable answer is not shown as a tab count.
            let line = asked["summary"]?.arrayValue?.first?.stringValue ?? ""
            #expect(what == [:] ? line.contains("tabs not counted") : !line.contains("not counted"), "\(line)")
            #expect(!line.contains("9223372036854775807"))
            let proposalId = try #require(asked["proposalId"]?.stringValue)
            // Only the question reached the browser; the undo itself waits for the person.
            #expect(peer.next(where: isMcpRequest) != nil)
            let early = await rig.core.callTool("tabla_undo_batch", arguments: ["proposalId": .string(proposalId)])
            #expect(early["status"] == "awaiting_user")
            try await Task.sleep(for: .milliseconds(100))
            #expect(peer.received(isMcpRequest) == 0)
            // An undo's approval is no pass for another tool.
            #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])["status"] == "bad_request")

            #expect(await rig.core.resolveProposal(proposalId, .approve))
            let done = await rig.core.callTool("tabla_undo_batch", arguments: ["proposalId": .string(proposalId)])
            #expect(done["ok"] == true && done["status"] == "undone")
            guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
            #expect(sent == ["action": "undo", "batchId": "batch-apply", "expectedLibraryHlc": .string(Synthetic.hlc(100))])
            #expect(await rig.core.callTool("tabla_undo_batch", arguments: ["proposalId": .string(proposalId)])["status"] == "already_used")
        }
        // Declined: never undone.
        let asked = await rig.core.callTool("tabla_undo_batch", arguments: ["batchId": "batch-apply"])
        let declined = try #require(asked["proposalId"]?.stringValue)
        _ = peer.next(where: isMcpRequest)
        await rig.core.resolveProposal(declined, .decline)
        #expect(await rig.core.callTool("tabla_undo_batch", arguments: ["proposalId": .string(declined)])["ok"] == false)
        try await Task.sleep(for: .milliseconds(100))
        #expect(peer.received(isMcpRequest) == 0)
    }

    /// Review round 1: Tabla classifying a Space on its own moved the library's revision while a
    /// change was waiting for approval, so the approved change was then refused as stale.
    @Test func backgroundClassificationWaitsWhileAChangeIsBeingApproved() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        func classify(background: Bool) -> BridgeMessage? { peer.request("ai.classifySpace", ["spaceId": "S1", "background": .bool(background)]) }
        func isReply(_ message: BridgeMessage?) -> Bool { if case .domain("reply", _, _)? = message { true } else { false } }
        #expect(isReply(classify(background: true)))
        let proposalId = try #require(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])["proposalId"]?.stringValue)
        guard case .error(_, let code, _)? = classify(background: true) else { Issue.record("a background classification must be refused while an approval waits"); return }
        #expect(code == .unavailable)
        // One the person asked for is theirs to make.
        #expect(isReply(classify(background: false)))
        await rig.core.resolveProposal(proposalId, .approve)
        #expect(isReply(classify(background: true)))
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])["status"] == "applied")
    }

    /// Review round 3: with no on-device model, the general AI engine falls back to a key in the
    /// Keychain. A proposal asked for by an MCP caller would then send tabs to a paid service unasked.
    @Test func proposalsNeverLeaveThisMac() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        #expect(await rig.core.callTool("tabla_propose_organization", arguments: ["mode": "auto-name", "spaceIds": ["S1"]])["ok"] == true)
        let before = await rig.ai.asked
        #expect(before > 0)
        await rig.ai.setOnDevice(false) // only a Claude key is there now
        for mode in ["auto-name", "classify-kind", "move-misplaced", "reorganize"] {
            let refused = await rig.core.callTool("tabla_propose_organization", arguments: ["mode": .string(mode), "spaceIds": ["S1"]])
            #expect(refused["ok"] == false && refused["status"] == "unavailable", "\(mode)")
        }
        #expect(await rig.ai.asked == before)
    }

    /// CodeRabbit review: the undo carried the revision read after the browser described it. A change
    /// arriving in between made the undo (and its approval) valid for a library nobody had described.
    @Test func anUndoIsBoundToTheRevisionHeldBeforeItWasDescribed() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        // While the browser is describing the undo, an edit arrives from it and moves the revision.
        let edit = try JSON.value(from: JSON.encode(try SyncItem(store: .tabs, fields: Synthetic.tab("T9", space: "S1", title: "Opened meanwhile", n: 500).objectValue!)))
        for (step, what) in ([["label": "Renamed", "tabs": 1, "destructive": false], ["label": "Moved 6 tabs", "tabs": 6, "destructive": false]] as [JSONValue]).enumerated() {
            let before = try #require(await rig.core.snapshot().profiles.first?.libraryHlc)
            let moved = Synthetic.hlc(600 + step * 100)
            peer.autoReplies["mcp.request"] = { payload in
                if payload["action"] == "describe_undo" {
                    peer.send(.domain(type: "library.delta", id: "edit-\(moved)", payload: ["items": [edit], "libraryHlc": .string(moved)]))
                    Thread.sleep(forTimeInterval: 0.2)
                    return .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": what])
                }
                return .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-undo"]])
            }
            let result = await rig.core.callTool("tabla_undo_batch", arguments: ["batchId": "batch-apply"])
            #expect(await rig.core.snapshot().profiles.first?.libraryHlc == moved)
            _ = peer.next(where: isMcpRequest) // describe_undo
            if let proposalId = result["proposalId"]?.stringValue {
                // Needs approval: the proposal is for the revision that was described, so it is already stale.
                #expect(await rig.core.awaitingProposals().first { $0.id == proposalId }?.expectedLibraryHlc == before)
                await rig.core.resolveProposal(proposalId, .approve)
                #expect(await rig.core.callTool("tabla_undo_batch", arguments: ["proposalId": .string(proposalId)])["status"] == "stale_hlc")
            } else {
                // Small enough to run at once: it goes to the browser with the earlier revision, which the browser refuses.
                guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
                #expect(sent["expectedLibraryHlc"] == .string(before))
            }
        }
    }

    /// Test round 1: an undo sent straight after a successful move was refused as stale. The Mac
    /// app named its own copy of the revision, which hears of the browser's change only with the
    /// next delta, about half a second later.
    @Test func anUndoStraightAfterAMoveNamesTheBrowsersRevisionNotAnOlderCopy() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        // The stand-in browser moves its revision when it applies, and says so in its answers. No delta has been sent yet.
        let after = Synthetic.hlc(7_000)
        peer.autoReplies["mcp.request"] = { payload in
            switch payload["action"]?.stringValue {
            case "apply": .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-apply", "applied": 1, "libraryHlc": .string(after)]])
            case "describe_undo": .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["label": "Move 5 tabs", "tabs": 5, "destructive": false, "libraryHlc": .string(after)]])
            default: payload["expectedLibraryHlc"] == .string(after)
                ? .domain(type: "mcp.response", id: "", payload: ["ok": true, "data": ["batchId": "batch-undo", "libraryHlc": .string(Synthetic.hlc(7_500))]])
                : .domain(type: "mcp.response", id: "", payload: ["ok": false, "code": "STALE", "message": "Your spaces changed"])
            }
        }
        let moved = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(5)]])
        #expect(moved["status"] == "applied" && moved["libraryHlc"] == nil)
        let undone = await rig.core.callTool("tabla_undo_batch", arguments: ["batchId": "batch-apply"])
        #expect(undone["ok"] == true && undone["status"] == "undone", "\(undone)")
        // The reported revision is not written into this app's copy of the library: its records are
        // still the old ones, and a revision read from the library must belong to its records.
        #expect(await rig.core.snapshot().profiles.first?.libraryHlc == Synthetic.hlc(100))
        // And a second change straight after is checked against the revision the first one left.
        _ = peer.next(where: isMcpRequest); _ = peer.next(where: isMcpRequest); _ = peer.next(where: isMcpRequest)
        _ = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(1)]])
        guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(sent["expectedLibraryHlc"] == .string(Synthetic.hlc(7_500)))
        // A change that needs approval is summarised from this app's records, so it is bound to their
        // revision, not to the newer one the browser reported: approved before the records catch up,
        // the browser refuses it as stale instead of running what the summary did not describe.
        let asked = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [["op": "delete_space", "spaceId": "S2"]]])
        let proposalId = try #require(asked["proposalId"]?.stringValue)
        #expect(await rig.core.awaitingProposals().first { $0.id == proposalId }?.expectedLibraryHlc == Synthetic.hlc(100))
        await rig.core.resolveProposal(proposalId, .approve)
        _ = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        guard case .domain(_, _, let approved) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(approved["action"] == "apply" && approved["expectedLibraryHlc"] == .string(Synthetic.hlc(100)))
    }

    @Test func undoThemeAndBadInputAreHandled() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        peer.autoReplies["theme.get"] = { _ in .reply(id: "", ["presetId": "workona-slate"]) }
        peer.autoReplies["theme.set"] = { payload in .reply(id: "", ["presetId": payload["presetId"] ?? "custom"]) }
        let undo = await rig.core.callTool("tabla_undo_batch", arguments: ["batchId": "batch-apply"])
        #expect(undo["status"] == "undone")
        // The browser is first asked what the undo would do, then told to do it, bound to the revision it was judged against.
        guard case .domain(_, _, let asked) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(asked == ["action": "describe_undo", "batchId": "batch-apply"])
        guard case .domain(_, _, let sent) = try #require(peer.next(where: isMcpRequest)) else { return }
        #expect(sent == ["action": "undo", "batchId": "batch-apply", "expectedLibraryHlc": .string(Synthetic.hlc(100))])
        #expect(await rig.core.callTool("tabla_get_theme", arguments: [:])["theme"] == ["presetId": "workona-slate"])
        #expect(await rig.core.callTool("tabla_set_theme", arguments: ["presetId": "kanagawa"])["theme"] == ["presetId": "kanagawa"])
        // A theme with a colour that is not a colour never reaches the browser.
        var theme = try JSON.value(from: Data(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../tests/fixtures/golden-theme.json"))).objectValue!
        theme["fontFamily"] = "Comic Sans"
        let bad = await rig.core.callTool("tabla_set_theme", arguments: ["customTheme": .object(theme)])
        #expect(bad["ok"] == false && bad["status"] == "bad_request")
        #expect(peer.received { if case .domain("theme.set", _, _) = $0 { true } else { false } } == 1)
        // Ops Tabla does not offer (creating a Space) and malformed ops are refused whole.
        for ops: JSONValue in [[["op": "create_space", "title": "New"]], [move(1), ["op": "move_tabs", "tabIds": [], "fromSpaceId": "S1", "toSpaceId": "S2"]], []] {
            #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": ops])["status"] == "bad_request")
        }
        #expect(await rig.core.callTool("tabla_drop_everything", arguments: [:])["status"] == "unknown_tool")
        #expect(await rig.core.callTool("tabla_list_spaces", arguments: ["profile": "Safari"])["status"] == "profile_not_found")
        // The browser refusing a change (its own stale check) comes back as stale_hlc, not as success.
        peer.autoReplies["mcp.request"] = { _ in .domain(type: "mcp.response", id: "", payload: ["ok": false, "code": "STALE", "message": "Your spaces changed"]) }
        #expect(await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(1)]])["status"] == "stale_hlc")
    }

    /// An older delta that still mutates a record leaves `libraryHlc` unchanged, yet must invalidate pending approvals.
    @Test func olderDeltaChangingRecordsMarksPendingProposalStale() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let high = Synthetic.hlc(10_000)
        let highTab = try JSON.value(from: JSON.encode(try SyncItem(store: .tabs, fields: Synthetic.tab("T_HIGH", space: "S1", title: "Latest", n: 10_000).objectValue!)))
        #expect(peer.request("library.delta", ["items": [highTab], "libraryHlc": .string(high)]) != nil)
        #expect(await rig.core.snapshot().profiles.first?.libraryHlc == high)
        let asked = await rig.core.callTool("tabla_apply_changes", arguments: ["ops": [move(6)]])
        let proposalId = try #require(asked["proposalId"]?.stringValue)
        #expect(!(await rig.core.proposalIsStale(proposalId)))
        let olderTab = try JSON.value(from: JSON.encode(try SyncItem(store: .tabs, fields: Synthetic.tab("T_OLD", space: "S1", title: "Arrived late", n: 500).objectValue!)))
        #expect(peer.request("library.delta", ["items": [olderTab], "libraryHlc": .string(Synthetic.hlc(500))]) != nil)
        #expect(await rig.core.snapshot().profiles.first?.libraryHlc == high)
        #expect(await rig.core.proposalIsStale(proposalId))
        await rig.core.resolveProposal(proposalId, .approve)
        let redeemed = await rig.core.callTool("tabla_apply_changes", arguments: ["proposalId": .string(proposalId)])
        #expect(redeemed["status"] == "stale_hlc")
    }

    @Test func readToolsAndProposalsDescribeTheLibraryWithoutChangingIt() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        await rig.core.flush()
        let space = await rig.core.callTool("tabla_get_space", arguments: ["spaceId": "S1"])
        #expect(space["space"]?["title"] == "Inbox" && space["tabs"]?.arrayValue?.count == 8)
        #expect(await rig.core.callTool("tabla_search", arguments: ["query": "paper"])["hits"]?.arrayValue?.map { $0["tabId"] } == ["R0"])
        await rig.ai.setMoves((0..<6).map { .init(tabId: "T\($0)", fromSpaceId: "S1", toSpaceId: "S2", rationale: "about research", confidence: 0.9) })
        let plan = await rig.core.callTool("tabla_propose_organization", arguments: ["mode": "reorganize", "spaceIds": ["S1"]])
        #expect(plan["ops"] == [move(6)])
        #expect(plan["requiresApproval"] == true && plan["summary"] == ["Move 6 tabs from Inbox to Research"])
        let names = await rig.core.callTool("tabla_propose_organization", arguments: ["mode": "auto-name", "spaceIds": ["S2"]])
        #expect(names["ops"] == [["op": "rename_space", "spaceId": "S2", "title": "Suggested name"]])
        let kinds = await rig.core.callTool("tabla_propose_organization", arguments: ["mode": "classify-kind", "spaceIds": ["S2"]])
        #expect(kinds["ops"] == [["op": "set_space_kind", "spaceId": "S2", "spaceKind": "knowledge"]])
        try await Task.sleep(for: .milliseconds(150))
        #expect(peer.received(isMcpRequest) == 0) // proposing changes nothing
    }
}

/// The real `tabla-mcp` binary, spoken to over stdio in JSON-RPC as Claude Code does.
@Suite(.serialized) struct RealMcpServer {
    final class McpProcess {
        let process = Process()
        private let input = Pipe(), output = Pipe()
        private var buffer = Data()
        private var id = 0

        init(environment: [String: String]) throws {
            process.executableURL = builtProduct("tabla-mcp")
            process.environment = environment
            process.standardInput = input
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { [exited] _ in exited.signal() }
            try process.run()
        }

        private func readLine() -> JSONValue? {
            while true {
                if let newline = buffer.firstIndex(of: 0x0A) {
                    let line = buffer[buffer.startIndex..<newline]
                    buffer.removeSubrange(buffer.startIndex...newline)
                    if let value = try? JSON.value(from: Data(line)) { return value }
                    continue
                }
                let chunk = output.fileHandleForReading.availableData
                if chunk.isEmpty { return nil }
                buffer.append(chunk)
            }
        }

        func notify(_ method: String) throws {
            try input.fileHandleForWriting.write(contentsOf: JSON.encode(JSONValue.object(["jsonrpc": "2.0", "method": .string(method)])) + Data("\n".utf8))
        }

        func call(_ method: String, _ params: JSONValue) throws -> JSONValue {
            id += 1
            try input.fileHandleForWriting.write(contentsOf: JSON.encode(JSONValue.object(["jsonrpc": "2.0", "id": .int(Int64(id)), "method": .string(method), "params": params])) + Data("\n".utf8))
            while let message = readLine() { if message["id"]?.intValue == id { return message } }
            throw CocoaError(.fileReadUnknown)
        }

        /// Calls a tool and returns (isError, the JSON the tool answered with).
        func tool(_ name: String, _ arguments: JSONValue) throws -> (isError: Bool, body: JSONValue) {
            let response = try call("tools/call", ["name": .string(name), "arguments": arguments])
            let text = response["result"]?["content"]?.arrayValue?.first?["text"]?.stringValue ?? ""
            return (response["result"]?["isError"]?.boolValue ?? false, (try? JSON.value(from: Data(text.utf8))) ?? .null)
        }

        func start() throws -> JSONValue {
            let hello = try call("initialize", ["protocolVersion": "2025-06-18", "capabilities": [:], "clientInfo": ["name": "tabla-tests", "version": "1"]])
            try notify("notifications/initialized")
            return hello
        }

        private let exited = DispatchSemaphore(value: 0)

        func stop() {
            input.fileHandleForWriting.closeFile()
            if exited.wait(timeout: .now() + 10) == .timedOut { process.terminate() }
        }
    }

    @Test func allNineToolsAreListedWithSchemasAndNoApprovalToken() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let mcp = try McpProcess(environment: rig.environment)
        defer { mcp.stop() }
        #expect(try mcp.start()["result"]?["serverInfo"]?["name"] == "tabla")
        let tools = try #require(try mcp.call("tools/list", [:])["result"]?["tools"]?.arrayValue)
        #expect(tools.compactMap { $0["name"]?.stringValue } == ["tabla_list_spaces", "tabla_search", "tabla_get_space", "tabla_propose_organization", "tabla_apply_changes", "tabla_restore_snapshot", "tabla_undo_batch", "tabla_get_theme", "tabla_set_theme"])
        for tool in tools {
            let properties = try #require(tool["inputSchema"]?["properties"]?.objectValue)
            #expect(properties["profile"] != nil, "\(tool["name"]!) takes a profile")
            #expect(properties["confirmToken"] == nil)
            #expect(tool["inputSchema"]?["type"] == "object")
        }
    }

    @Test func aBulkMoveOverStdioWaitsForApprovalThenAppliesOnce() async throws {
        let (rig, peer) = try await connected()
        defer { peer.close(); rig.cleanUp() }
        let mcp = try McpProcess(environment: rig.environment)
        defer { mcp.stop() }
        _ = try mcp.start()
        let list = try mcp.tool("tabla_list_spaces", [:])
        #expect(!list.isError && list.body["spaces"]?.arrayValue?.compactMap { $0["title"]?.stringValue } == ["Inbox", "Research"])
        #expect(list.body["profile"]?["profileLabel"] == "Comet")

        let small = try mcp.tool("tabla_apply_changes", ["ops": [move(5)]])
        #expect(!small.isError && small.body["status"] == "applied" && small.body["batchId"] == "batch-apply")
        _ = peer.next(where: isMcpRequest)

        let asked = try mcp.tool("tabla_apply_changes", ["ops": [move(6)]])
        #expect(!asked.isError && asked.body["status"] == "approval_required")
        let proposalId = try #require(asked.body["proposalId"]?.stringValue)
        let waiting = try mcp.tool("tabla_apply_changes", ["proposalId": .string(proposalId)])
        #expect(waiting.isError && waiting.body["status"] == "awaiting_user")
        #expect(peer.received(isMcpRequest) == 0)
        await rig.core.resolveProposal(proposalId, .approve) // the person clicks Approve in the Mac app
        let applied = try mcp.tool("tabla_apply_changes", ["proposalId": .string(proposalId)])
        #expect(!applied.isError && applied.body["status"] == "applied")
        let replay = try mcp.tool("tabla_apply_changes", ["proposalId": .string(proposalId)])
        #expect(replay.isError && replay.body["status"] == "already_used")
        #expect(peer.received(isMcpRequest) == 1)
        let undone = try mcp.tool("tabla_undo_batch", ["batchId": "batch-apply"])
        #expect(!undone.isError && undone.body["status"] == "undone")
    }

    @Test func withoutTheMacAppEveryCallFailsClosed() throws {
        let rig = try Rig(start: false)
        defer { rig.cleanUp() }
        let mcp = try McpProcess(environment: rig.environment)
        defer { mcp.stop() }
        _ = try mcp.start()
        for (name, args) in [("tabla_list_spaces", [:] as JSONValue), ("tabla_apply_changes", ["ops": [move(1)]]), ("tabla_set_theme", ["presetId": "kanagawa"])] {
            let result = try mcp.tool(name, args)
            #expect(result.isError && result.body["code"] == "ERR_UNAVAILABLE", "\(name)")
        }
        // It keeps running, and works once the Mac app is started.
        try rig.startServer()
        let later = try mcp.tool("tabla_list_spaces", [:])
        #expect(later.body["status"] == "no_profile") // the app is there; no browser has connected yet
    }
}
