import Foundation
import TablaAI
import TablaCore

/// The nine MCP tools. `tabla-mcp` forwards each call here as `mcp.call { tool, arguments }` and
/// returns the payload unchanged. Reading works from the cached library even when the browser is
/// closed; changing anything needs the extension, and bulk or destructive changes need approval.
extension CompanionCore {
    static let toolNames = ["tabla_list_spaces", "tabla_search", "tabla_get_space", "tabla_propose_organization", "tabla_apply_changes", "tabla_restore_snapshot", "tabla_undo_batch", "tabla_get_theme", "tabla_set_theme"]

    struct ToolFailure: Error {
        var status: String
        var message: String
    }

    func answerMcp(id: String, payload: JSONValue, on connection: Connection) async {
        connection.send(.reply(id: id, await callTool(payload["tool"]?.stringValue ?? "", arguments: payload["arguments"] ?? [:])))
    }

    /// Runs one tool. Always returns an object: `ok: true` with the result, or `ok: false` with a
    /// `status` word a caller can act on and a sentence a person can read.
    public func callTool(_ tool: String, arguments: JSONValue) async -> JSONValue {
        var profileNote: JSONValue?
        do {
            guard Self.toolNames.contains(tool) else { throw ToolFailure(status: "unknown_tool", message: "Tabla has no tool named \(tool)") }
            // An approved proposal belongs to the profile it was made for, whatever `profile` says now.
            let proposalId = arguments["proposalId"]?.stringValue
            let deviceId = try proposalId.flatMap { gate.proposal($0)?.deviceId } ?? resolveProfile(arguments["profile"]?.stringValue)
            let library = profiles[deviceId]!.library
            profileNote = ["profileLabel": .string(library.profileLabel), "deviceId8": .string(library.deviceId8)]
            var result = try await run(tool, arguments, deviceId: deviceId)
            result["ok"] = true
            result["profile"] = profileNote
            return .object(result)
        } catch let failure as ToolFailure {
            var out: [String: JSONValue] = ["ok": false, "status": .string(failure.status), "message": .string(failure.message)]
            if let profileNote { out["profile"] = profileNote }
            return .object(out)
        } catch let failure as BridgeFailure {
            let status = failure.code == .unavailable ? "extension_disconnected" : failure.code == .timeout ? "timeout" : "failed"
            var out: [String: JSONValue] = ["ok": false, "status": .string(status), "message": .string(failure.message)]
            if let profileNote { out["profile"] = profileNote }
            return .object(out)
        } catch {
            return ["ok": false, "status": "failed", "message": .string((error as? AIError)?.description ?? String(describing: error))]
        }
    }

    /// The profile a call is for: the one named, else the connected profile that was active most
    /// recently, else (for reading) the cached one that was.
    func resolveProfile(_ wanted: String?) throws -> String {
        if let wanted, !wanted.isEmpty {
            let lowered = wanted.lowercased()
            let matches = profiles.filter { $0.key == wanted || $0.value.library.deviceId8 == lowered || $0.value.library.profileLabel.lowercased() == lowered }
            guard let match = matches.max(by: { $0.value.lastActiveAt < $1.value.lastActiveAt }) else {
                throw ToolFailure(status: "profile_not_found", message: "No browser profile named \(wanted). Known: \(profiles.values.map { $0.library.profileLabel }.sorted().joined(separator: ", "))")
            }
            return match.key
        }
        let connected = profiles.filter { $0.value.connection != nil }
        guard let pick = (connected.isEmpty ? profiles : connected).max(by: { $0.value.lastActiveAt < $1.value.lastActiveAt }) else {
            throw ToolFailure(status: "no_profile", message: "No browser has connected to Tabla yet. Open a browser with the Tabla extension.")
        }
        return pick.key
    }

    private func requireConnected(_ deviceId: String) throws {
        guard let connection = profiles[deviceId]?.connection, !connection.isClosed else {
            throw ToolFailure(status: "extension_disconnected", message: "Open your browser to apply changes")
        }
    }

    private func run(_ tool: String, _ args: JSONValue, deviceId: String) async throws -> [String: JSONValue] {
        let library = profiles[deviceId]!.library
        switch tool {
        case "tabla_list_spaces":
            let groups = Dictionary(uniqueKeysWithValues: library.all(.spaceGroups).compactMap { g in g["id"]?.stringValue.map { ($0, g["title"]?.stringValue ?? "") } })
            let wantedGroup = args["groupId"]?.stringValue
            let spaces = library.spaces(includeArchived: args["includeArchived"]?.boolValue ?? false).filter { wantedGroup == nil || $0.groupId == wantedGroup }
            return ["spaces": .array(spaces.map { describe($0, library, groups: groups) }), "libraryHlc": .string(library.libraryHlc)]

        case "tabla_search":
            guard let query = args["query"]?.stringValue, !query.trimmingCharacters(in: .whitespaces).isEmpty else { throw ToolFailure(status: "bad_request", message: "tabla_search needs a query") }
            let scope = Set((args["scope"]?.arrayValue ?? []).compactMap(\.stringValue))
            let limit = min(max(args["limit"]?.intValue ?? 20, 1), 100)
            let outcome = await ai.search(profile: deviceId, query: query, limit: Tabla.rrfCandidateLimit)
            let spaces = Dictionary(uniqueKeysWithValues: library.spaces().map { ($0.id, $0) })
            var hits: [JSONValue] = []
            for hit in outcome.hits {
                guard let fields = library.get(.tabs, hit.id), fields["state"]?.intValue == 0, let space = spaces[hit.spaceId] else { continue }
                if space.state == 1 && !scope.contains("archived") { continue }
                hits.append(["tabId": .string(hit.id), "spaceId": .string(space.id), "spaceTitle": .string(space.title), "title": fields["title"] ?? "", "url": fields["url"] ?? "", "score": .double(hit.score)])
                if hits.count == limit { break }
            }
            var out: [String: JSONValue] = ["hits": .array(hits), "mode": .string(outcome.mode)]
            // Snapshot history lives in the browser only; say so instead of silently searching less.
            if scope.contains("snapshots") { out["notSearched"] = ["snapshots"] }
            return out

        case "tabla_get_space":
            guard let id = args["spaceId"]?.stringValue, let space = library.spaces().first(where: { $0.id == id }) else { throw ToolFailure(status: "not_found", message: "No space with that id") }
            let tabs = library.tabs(of: space.id).map { tab -> JSONValue in ["id": .string(tab.id), "title": .string(tab.title), "url": .string(tab.url), "pinned": .bool(tab.pinned)] }
            return ["space": describe(space, library, groups: [:]), "tabs": .array(tabs), "libraryHlc": .string(library.libraryHlc)]

        case "tabla_propose_organization":
            return try await proposeOrganization(args, deviceId: deviceId, library: library)

        case "tabla_apply_changes":
            if let proposalId = args["proposalId"]?.stringValue { return try await redeem(proposalId, tool: tool, deviceId: deviceId) }
            guard let raw = args["ops"]?.arrayValue, !raw.isEmpty else { throw ToolFailure(status: "bad_request", message: "tabla_apply_changes needs ops, or the proposalId of an approved change") }
            let ops: [McpWriteOp]
            do { ops = try raw.map(McpWriteOp.init) } catch { throw ToolFailure(status: "bad_request", message: String(describing: error)) }
            try requireConnected(deviceId)
            // A small change is decided on the ops alone, so it may name the newest revision the browser
            // has reported (a call made straight after another would otherwise be refused as stale).
            // One that needs approval is summarised from this app's records, and is bound to their revision.
            func request(at revision: String) -> JSONValue { ["action": "apply", "ops": .array(ops.map(\.json)), "expectedLibraryHlc": .string(revision)] }
            guard McpWriteOp.requiresApproval(ops) else { return try await forward(request(at: newestRevision(deviceId, library)), deviceId: deviceId) }
            let request = request(at: library.libraryHlc)
            return propose(tool: tool, deviceId: deviceId, diff: .array(ops.map(\.json)), summary: ops.map { summarize($0, library) }, request: request)

        case "tabla_restore_snapshot":
            if let proposalId = args["proposalId"]?.stringValue { return try await redeem(proposalId, tool: tool, deviceId: deviceId) }
            guard let spaceId = args["spaceId"]?.stringValue, let snapshotId = args["snapshotId"]?.stringValue else { throw ToolFailure(status: "bad_request", message: "tabla_restore_snapshot needs spaceId and snapshotId, or the proposalId of an approved restore") }
            try requireConnected(deviceId)
            var request: [String: JSONValue] = ["action": "restore_snapshot", "spaceId": .string(spaceId), "snapshotId": .string(snapshotId), "expectedLibraryHlc": .string(library.libraryHlc)]
            if let tabIds = args["tabIds"]?.arrayValue { request["tabIds"] = .array(tabIds) }
            let title = library.spaces().first(where: { $0.id == spaceId })?.title ?? "a space"
            let what = args["tabIds"]?.arrayValue.map { "\($0.count) tab\($0.count == 1 ? "" : "s")" } ?? "every tab"
            // A restore always asks, however small.
            return propose(tool: tool, deviceId: deviceId, diff: ["spaceId": .string(spaceId), "snapshotId": .string(snapshotId), "tabIds": args["tabIds"] ?? .null], summary: ["Restore \(what) of \(title) from a snapshot"], request: .object(request))

        case "tabla_undo_batch":
            if let proposalId = args["proposalId"]?.stringValue {
                var out = try await redeem(proposalId, tool: tool, deviceId: deviceId)
                out["status"] = "undone"
                return out
            }
            guard let batchId = args["batchId"]?.stringValue, !batchId.isEmpty else { throw ToolFailure(status: "bad_request", message: "tabla_undo_batch needs batchId, or the proposalId of an approved undo") }
            try requireConnected(deviceId)
            // An undo is a change like any other: undoing a 6-tab move moves 6 tabs, undoing a "create"
            // deletes. The browser says what this one would do, and the same rule decides whether to ask.
            let epochBefore = profiles[deviceId]!.mutationEpoch
            let what = try await forward(["action": "describe_undo", "batchId": .string(batchId)], deviceId: deviceId)
            // An answer that cannot be read is treated as the kind that needs approval.
            let tabs = what["tabs"]?.intValue
            let destructive = what["destructive"]?.boolValue ?? true
            // The undo, and any approval of it, is bound to the revision the browser says it described.
            // (This app's own copy of the revision can be a moment behind the browser's, right after a
            // change made through it.) A browser that does not say gets the revision held before it was
            // asked: if the library moved meanwhile, the undo is refused as stale rather than run on a guess.
            let described = what["libraryHlc"]?.stringValue ?? library.libraryHlc
            let request: JSONValue = ["action": "undo", "batchId": .string(batchId), "expectedLibraryHlc": .string(described)]
            guard tabs.map({ $0 > Tabla.mcpConfirmThresholdTabs }) ?? true || destructive else {
                var out = try await forward(request, deviceId: deviceId)
                out["status"] = "undone"
                return out
            }
            let label = what["label"]?.stringValue ?? "a change"
            return propose(tool: tool, deviceId: deviceId, diff: ["undo": .string(batchId)], expectedLibraryHlc: described, expectedMutationEpoch: epochBefore, summary: ["Undo “\(label)” (\(tabs.map { "\($0) tab\($0 == 1 ? "" : "s")" } ?? "tabs not counted")\(destructive ? ", removes or archives something" : ""))"], request: request)

        case "tabla_get_theme":
            try requireConnected(deviceId)
            return ["theme": try await request(deviceId, type: "theme.get", payload: [:])]

        default: // tabla_set_theme
            var payload: [String: JSONValue] = [:]
            if let preset = args["presetId"]?.stringValue { payload["presetId"] = .string(preset) }
            if let custom = args["customTheme"], !custom.isNull {
                // Checked here too, so a bad colour is refused before it reaches the browser.
                do { _ = try JSON.decode(Theme.self, from: JSON.encode(custom)) } catch { throw ToolFailure(status: "bad_request", message: "That theme is not valid: \(error)") }
                payload["customTheme"] = custom
            }
            guard !payload.isEmpty else { throw ToolFailure(status: "bad_request", message: "tabla_set_theme needs presetId or customTheme") }
            try requireConnected(deviceId)
            return ["theme": try await request(deviceId, type: "theme.set", payload: .object(payload)), "status": "applied"]
        }
    }

    private func describe(_ space: Space, _ library: Library, groups: [String: String]) -> JSONValue {
        var out: [String: JSONValue] = [
            "id": .string(space.id), "title": .string(space.title), "kind": .string(space.spaceKind), "kindSource": .string(space.spaceKindSource), "archived": .bool(space.state == 1),
            "unsaved": .bool(space.isTemporary), "tabCount": .int(Int64(library.tabs(of: space.id).count)),
        ]
        if let groupId = space.groupId {
            out["groupId"] = .string(groupId)
            if let title = groups[groupId] { out["groupTitle"] = .string(title) }
        }
        return .object(out)
    }

    private func summarize(_ op: McpWriteOp, _ library: Library) -> String {
        let title = { (id: String) in library.spaces().first(where: { $0.id == id })?.title ?? "a space" }
        let tabs = { (n: Int) in "\(n) tab\(n == 1 ? "" : "s")" }
        switch op {
        case .moveTabs(let ids, let from, let to): return "Move \(tabs(ids.count)) from \(title(from)) to \(title(to))"
        case .renameSpace(let id, let name): return "Rename \(title(id)) to \(name)"
        case .setSpaceKind(let id, let kind): return "Mark \(title(id)) as \(kind == "knowledge" ? "Knowledge" : "Work")"
        case .closeTabs(let id, let ids): return "Close \(tabs(ids.count)) in \(title(id))"
        case .archiveSpace(let id, let archived): return "\(archived ? "Archive" : "Unarchive") \(title(id))"
        case .deleteSpace(let id): return "Delete \(title(id)) and its \(tabs(library.tabs(of: id).count))"
        }
    }

    /// Records a proposal, shows it in the Mac app, and answers at once: the caller comes back with the id.
    /// The newest library revision known for a profile: this app's own, or a later one the browser reported.
    private func newestRevision(_ deviceId: String, _ library: Library) -> String {
        HLC.max(library.libraryHlc.isEmpty ? nil : library.libraryHlc, profiles[deviceId]?.browserRevision) ?? library.libraryHlc
    }

    private func propose(tool: String, deviceId: String, diff: JSONValue, expectedLibraryHlc: String? = nil, expectedMutationEpoch: UInt64? = nil, summary: [String], request: JSONValue) -> [String: JSONValue] {
        let library = profiles[deviceId]!.library
        let diffHash = JSON.sha256Hex((try? JSON.canonical(diff)) ?? Data())
        let proposal = gate.propose(deviceId: deviceId, profileLabel: library.profileLabel, tool: tool, diffHash: diffHash, expectedLibraryHlc: expectedLibraryHlc ?? library.libraryHlc, expectedMutationEpoch: expectedMutationEpoch ?? profiles[deviceId]!.mutationEpoch, summary: summary, request: request, now: options.now())
        proposalHandler?(proposal)
        changeHandler?()
        return [
            "status": "approval_required", "proposalId": .string(proposal.id), "diffHash": .string(diffHash), "summary": .array(summary.map { .string($0) }),
            "expiresInSeconds": .int(Int64(Tabla.mcpProposalTtlMs / 1000)),
            "message": .string("Approve this in the Tabla Mac app, then call \(tool) again with only this proposalId."),
        ]
    }

    private func redeem(_ proposalId: String, tool: String, deviceId: String) async throws -> [String: JSONValue] {
        guard let proposal = gate.proposal(proposalId) else { throw ToolFailure(status: "unknown_proposal", message: "No such proposal. Ask again without a proposal id.") }
        guard proposal.tool == tool else { throw ToolFailure(status: "bad_request", message: "That proposal was made by \(proposal.tool)") }
        // Checked before the approval is spent: a closed browser must not burn it.
        try requireConnected(deviceId)
        switch gate.redeem(proposalId, currentLibraryHlc: profiles[deviceId]!.library.libraryHlc, currentMutationEpoch: profiles[deviceId]!.mutationEpoch, now: options.now()) {
        case .refused(let status, let message): throw ToolFailure(status: status, message: message)
        case .ok(let approved): return try await forward(approved.request, deviceId: deviceId)
        }
    }

    /// Hands an allowed change to the extension, which applies it and answers with the undo batch.
    private func forward(_ request: JSONValue, deviceId: String) async throws -> [String: JSONValue] {
        let response = try await self.request(deviceId, type: "mcp.request", payload: request)
        guard response["ok"]?.boolValue == true else {
            let code = response["code"]?.stringValue ?? "failed"
            throw ToolFailure(status: code == "STALE" ? "stale_hlc" : code == "NOT_FOUND" ? "not_found" : "failed", message: response["message"]?.stringValue ?? "The browser refused the change")
        }
        var out = response["data"]?.objectValue ?? [:]
        // The browser's revision after what it just did (or described), kept beside the library and not
        // in it: the records that go with this revision arrive with the next delta, a moment later.
        if let hlc = out["libraryHlc"]?.stringValue, HLC.compare(hlc, profiles[deviceId]?.browserRevision) > 0 {
            profiles[deviceId]?.browserRevision = hlc
        }
        // Kept for the undo that follows a description; not part of what a tool answers.
        if request["action"] != "describe_undo" { out["libraryHlc"] = nil }
        out["status"] = "applied"
        if out["batchId"] != nil { out["undo"] = .string("Undo within \(Tabla.undoRetentionDays) days with tabla_undo_batch") }
        return out
    }

    /// Read-only: asks the AI what it would change and returns ops ready for `tabla_apply_changes`.
    private func proposeOrganization(_ args: JSONValue, deviceId: String, library: Library) async throws -> [String: JSONValue] {
        guard let mode = args["mode"]?.stringValue, ["auto-name", "move-misplaced", "reorganize", "classify-kind"].contains(mode) else {
            throw ToolFailure(status: "bad_request", message: "mode is auto-name, move-misplaced, reorganize or classify-kind")
        }
        // This tool says it runs on this Mac, and its caller is a program, not the person: it never
        // falls back to a key in the Keychain, which would send tab titles and addresses to a paid service.
        guard await ai.capabilities().foundationModels else {
            throw ToolFailure(status: "unavailable", message: "tabla_propose_organization runs on this Mac with Apple Intelligence, which is not available here. Nothing was sent anywhere.")
        }
        let wanted = (args["spaceIds"]?.arrayValue ?? []).compactMap(\.stringValue)
        let all = library.spaces(includeArchived: false)
        // Without a list, a handful of Spaces: each one is a model call.
        let targets = wanted.isEmpty ? Array(all.filter { !$0.isTemporary }.prefix(5)) : all.filter { wanted.contains($0.id) }
        guard !targets.isEmpty else { throw ToolFailure(status: "not_found", message: "None of those spaces exist") }
        var ops: [McpWriteOp] = []
        var notes: [JSONValue] = []
        for space in targets {
            let aiSpace = try aiSpace(space.id, deviceId)
            guard !aiSpace.tabs.isEmpty else { continue }
            switch mode {
            case "auto-name":
                let name = try await ai.suggestSpaceName(aiSpace)
                if name.title != space.title { ops.append(.renameSpace(spaceId: space.id, title: name.title)) }
                notes.append(["spaceId": .string(space.id), "currentTitle": .string(space.title), "suggestedTitle": .string(name.title)])
            case "classify-kind":
                let payload = classificationPayload(try await ai.classify(aiSpace))
                if let kind = payload["spaceKind"]?.stringValue, kind != space.spaceKind { ops.append(.setSpaceKind(spaceId: space.id, spaceKind: kind)) }
                var note = payload.objectValue ?? [:]
                note["spaceId"] = .string(space.id)
                notes.append(.object(note))
            default:
                let result = try await ai.suggestMoves(in: aiSpace, candidates: candidateSpaces(deviceId, excluding: space.id), mode: mode == "reorganize" ? .reorganize : .misplaced)
                // One op per destination, in the order the AI gave them.
                var byTarget: [(to: String, ids: [String])] = []
                for move in result.moves {
                    if let i = byTarget.firstIndex(where: { $0.to == move.toSpaceId }) { byTarget[i].ids.append(move.tabId) } else { byTarget.append((move.toSpaceId, [move.tabId])) }
                    notes.append(try JSON.value(from: JSON.encode(move)))
                }
                ops.append(contentsOf: byTarget.map { .moveTabs(tabIds: $0.ids, fromSpaceId: space.id, toSpaceId: $0.to) })
            }
        }
        return [
            "mode": .string(mode), "ops": .array(ops.map(\.json)), "suggestions": .array(notes), "summary": .array(ops.map { .string(summarize($0, library)) }),
            "requiresApproval": .bool(McpWriteOp.requiresApproval(ops)), "message": ops.isEmpty ? "Nothing to change." : "Nothing was changed. Pass ops to tabla_apply_changes to apply them.",
        ]
    }
}
