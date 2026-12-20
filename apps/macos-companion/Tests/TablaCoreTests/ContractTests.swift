import Foundation
import Testing
@testable import TablaCore

@Suite struct GoldenFixtures {
    @Test func bridgeMessagesRoundTripUnchanged() throws {
        let frames = try #require(try fixture("golden-bridge.json").arrayValue)
        #expect(frames.count >= 15)
        for frame in frames {
            let message = try BridgeMessage.parse(JSON.encode(frame))
            #expect(try roundTrip(message) == frame, "\(frame["type"]?.stringValue ?? "?") changed on the way through Swift")
        }
        let types = Set(frames.compactMap { $0["type"]?.stringValue })
        for type in ["hello", "bridge.status", "chunk.begin", "chunk.data", "chunk.commit", "chunk.ack", "chunk.error", "reply", "error", "mcp.request", "library.remoteDelta"] { #expect(types.contains(type)) }
    }

    @Test func chunkedTransferInTheFixtureVerifiesAgainstItsOwnChecksum() throws {
        let frames = try JSON.decode([BridgeMessage].self, from: fixtureData("golden-bridge.json"))
        var assembler = ChunkAssembler()
        var completed: ChunkAssembler.Outcome?
        for frame in frames {
            if case .chunkError = frame { continue }
            if let outcome = assembler.accept(frame, nowMs: 0), outcome != .pending { completed = outcome }
        }
        guard case .complete(let type, let data, _) = try #require(completed) else { Issue.record("the transfer did not complete"); return }
        #expect(type == "library.delta")
        // What was carried is itself a bridge message of the announced type.
        #expect(try BridgeMessage.parse(data).type == "library.delta")
    }

    @Test func aBridgeMessageFromANewerSchemaOrUnknownTypeIsRefused() throws {
        #expect(throws: BridgeDecodingError.self) { try BridgeMessage.parse(Data(#"{"type":"ai.classifySpace","id":"1","payload":{"schemaVersion":2}}"#.utf8)) }
        #expect(throws: BridgeDecodingError.self) { try BridgeMessage.parse(Data(#"{"type":"library.wipe","id":"1","payload":{}}"#.utf8)) }
        #expect(throws: BridgeDecodingError.self) { try BridgeMessage.parse(Data(#"{"protocolVersion":2,"type":"hello","deviceId":"d","profileLabel":"p","capabilities":{}}"#.utf8)) }
        #expect(throws: BridgeDecodingError.self) { try BridgeMessage.parse(Data(#"{"type":"error","id":"1","code":"ERR_MADE_UP","message":"x"}"#.utf8)) }
    }

    @Test func koshaEnvelopeRoundTripsAndRefusesAShareKey() throws {
        let golden = try fixture("golden-kosha.json")
        let envelope = try JSON.decode(KoshaCaptureEnvelope.self, from: fixtureData("golden-kosha.json"))
        #expect(try roundTrip(envelope) == golden)
        try envelope.validate()
        var leaky = envelope
        leaky.payload.items[0].title = "Shared: https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42"
        #expect(throws: EntityDecodingError.self) { try leaky.validate() }
        var wrongSource = envelope
        wrongSource.source = "chrome"
        #expect(throws: EntityDecodingError.self) { try wrongSource.validate() }
    }

    @Test func themeRoundTripsAndRefusesABadColour() throws {
        let golden = try fixture("golden-theme.json")
        #expect(try roundTrip(JSON.decode(Theme.self, from: fixtureData("golden-theme.json"))) == golden)
        var bad = try #require(golden.objectValue)
        var variants = try #require(bad["variants"]?.objectValue)
        var dark = try #require(variants["dark"]?.objectValue)
        dark["accent"] = "red; background:url(x)"
        variants["dark"] = .object(dark)
        bad["variants"] = .object(variants)
        #expect(throws: EntityDecodingError.self) { try JSON.decode(Theme.self, from: JSON.encode(JSONValue.object(bad))) }
        var future = try #require(golden.objectValue)
        future["futureKnob"] = 3
        #expect(try roundTrip(JSON.decode(Theme.self, from: JSON.encode(JSONValue.object(future)))) == .object(future))
    }

    @Test func fieldsANewerBuildAddedSurviveEveryEntity() throws {
        let loose = try fixture("golden-loose-entities.json")
        let space = try JSON.decode(Space.self, from: JSON.encode(try #require(loose["space"])))
        #expect(space.extraFields["futureField"] == "kept")
        #expect(space.extraFields["futureList"] == [1, ["deep": true]])
        #expect(space.title == "Reading list")
        #expect(try roundTrip(space) == loose["space"])
        let tab = try JSON.decode(TabRecord.self, from: JSON.encode(try #require(loose["tab"])))
        #expect(tab.extraFields["futureFlag"] == true)
        #expect(try roundTrip(tab) == loose["tab"])
        #expect(try roundTrip(JSON.decode(SpaceGroup.self, from: JSON.encode(try #require(loose["spaceGroup"])))) == loose["spaceGroup"])
        #expect(try roundTrip(JSON.decode(TabGroupRecord.self, from: JSON.encode(try #require(loose["tabGroup"])))) == loose["tabGroup"])
        // An edit made here keeps the unknown fields beside it.
        var renamed = space
        renamed.title = "Papers"
        #expect(try roundTrip(renamed)["futureField"] == "kept")
        #expect(try roundTrip(renamed)["title"] == "Papers")
    }

    @Test func anEntityMissingARequiredFieldIsRefused() throws {
        var fields = try #require(try fixture("golden-loose-entities.json")["tab"]?.objectValue)
        fields["url"] = 42
        #expect(throws: EntityDecodingError.self) { try TabRecord(fields: fields) }
        fields["url"] = "https://example.com"
        fields["hlc"] = "not-a-clock"
        #expect(throws: EntityDecodingError.self) { try TabRecord(fields: fields) }
    }
}

@Suite struct HLCParity {
    @Test func clockStepsMatchTheSharedVectors() throws {
        let vectors = try fixture("golden-hlc.json")
        for run in try #require(vectors["clock"]?.arrayValue) {
            var clock = HLCClock(deviceId8: try #require(run["deviceId8"]?.stringValue))
            for step in try #require(run["steps"]?.arrayValue) {
                if let remote = step["receive"]?.stringValue { clock.receive(remote); continue }
                let now = Int64(try #require(step["now"]?.intValue))
                #expect(clock.tick(now: now) == step["tick"]?.stringValue)
            }
        }
    }

    @Test func orderingMatchesTheSharedVectors() throws {
        for c in try #require(try fixture("golden-hlc.json")["compare"]?.arrayValue) {
            #expect(HLC.compare(c["a"]?.stringValue, c["b"]?.stringValue) == c["expected"]?.intValue)
        }
    }

    @Test func mergesMatchTheSharedVectorsExactly() throws {
        let merges = try #require(try fixture("golden-hlc.json")["merge"]?.arrayValue)
        #expect(merges.count >= 5)
        for m in merges {
            let merged = Merge.entity(local: try #require(m["local"]?.objectValue), incoming: try #require(m["incoming"]?.objectValue))
            #expect(JSONValue.object(merged) == m["expected"], "\(m["name"]?.stringValue ?? "")")
            // The typed path gives the same answer as the raw one.
            let typed = try Space(fields: try #require(m["local"]?.objectValue)).merged(with: Space(fields: try #require(m["incoming"]?.objectValue)))
            #expect(try roundTrip(typed) == m["expected"])
        }
    }

    @Test func mergeIsTheSameWhicheverSideReceivesFirst() throws {
        // Two devices each edit a different field, then exchange: both end with the same synced fields.
        let a = tabFields(id: "T", title: "from A", hlc: "1766000000100:0000:dev0000a")
        var b = tabFields(id: "T", title: "old", hlc: "1766000000000:0000:dev0000b")
        b["url"] = "https://example.com/b"
        var bClocks = b["fieldHlcs"]!.objectValue!
        bClocks["url"] = "1766000000200:0000:dev0000b"
        b["fieldHlcs"] = .object(bClocks)
        b["hlc"] = "1766000000200:0000:dev0000b"
        let ab = Merge.entity(local: a, incoming: b)
        let ba = Merge.entity(local: b, incoming: a)
        #expect(ab == ba)
        #expect(ab["title"] == "from A")
        #expect(ab["url"] == "https://example.com/b")
        // Merging the same thing again changes nothing.
        #expect(Merge.entity(local: ab, incoming: b) == ab)
    }

    @Test(arguments: ["", "1766000000000:0000", "176600000000:0000:dev00001", "1766000000000:00G0:dev00001", "1766000000000:0000:DEV00001", "1766000000000:0000:dev0000١"])
    func malformedClocksAreNotClocks(_ text: String) { #expect(!HLC.isValid(text)) }
}

@Suite struct ConstantsParity {
    /// Reads the number or string a TypeScript constant is set to.
    private func ts(_ name: String) throws -> String {
        let source = try String(contentsOf: repoRoot.appendingPathComponent("packages/shared-schema/src/constants.ts"), encoding: .utf8)
        let match = try #require(source.firstMatch(of: try Regex("export const \(name)(?:: [A-Za-z]+)? = '?([^';\\n]+?)'?;")), "\(name) is not in constants.ts")
        return String(match.output[1].substring!).replacing("_", with: "")
    }

    @Test func numbersAndNamesMatchTheTypeScriptConstants() throws {
        #expect(try ts("SCHEMA_VERSION") == String(Tabla.schemaVersion))
        #expect(try ts("NATIVE_HOST_NAME") == Tabla.nativeHostName.replacing("_", with: ""))
        #expect(try ts("PINNED_EXTENSION_ID") == Tabla.pinnedExtensionId)
        #expect(try ts("BRIDGE_CHUNK_BYTES") == String(Tabla.bridgeChunkBytes))
        #expect(try ts("BRIDGE_CHUNK_DATA_BYTES") == String(Tabla.bridgeChunkDataBytes))
        #expect(try ts("BRIDGE_CHUNK_THRESHOLD_BYTES") == String(Tabla.bridgeChunkThresholdBytes))
        #expect(try ts("BRIDGE_MAX_TRANSFER_BYTES") == String(Tabla.bridgeMaxTransferBytes))
        #expect(try ts("BRIDGE_TRANSFER_TIMEOUT_MS") == String(Tabla.bridgeTransferTimeoutMs))
        #expect(try ts("RRF_K") == String(Tabla.rrfK))
        #expect(try ts("RRF_CANDIDATE_LIMIT") == String(Tabla.rrfCandidateLimit))
        #expect(try ts("MCP_CONFIRM_THRESHOLD_TABS") == String(Tabla.mcpConfirmThresholdTabs))
        #expect(try ts("MCP_PROPOSAL_TTL_MS") == String(Tabla.mcpProposalTtlMs))
        #expect(try ts("JEV_ENDPOINT") == Tabla.jevEndpoint)
        #expect(try ts("JEV_MODEL") == Tabla.jevModel)
        #expect(try ts("JEV_ACCEPT_THRESHOLD") == String(Tabla.jevAcceptThreshold))
        #expect(try ts("JEV_SMOKE_BUDGET_USD") == String(Tabla.jevSmokeBudgetUsd))
        #expect(try ts("AI_SHORTLIST") == String(Tabla.aiShortlist))
        #expect(try ts("AI_MAX_TABS_PER_PROMPT") == String(Tabla.aiMaxTabsPerPrompt))
        #expect(try ts("ANTHROPIC_DEFAULT_MODEL") == Tabla.anthropicDefaultModel)
        #expect(try ts("BACKUP_DAILY_RETENTION") == String(Tabla.backupDailyRetention))
        #expect(try ts("UNDO_RETENTION_DAYS") == String(Tabla.undoRetentionDays))
    }

    @Test func localOnlyFieldsMatchTheTypeScriptList() throws {
        let source = try String(contentsOf: repoRoot.appendingPathComponent("packages/shared-schema/src/constants.ts"), encoding: .utf8)
        for store in EntityStore.allCases {
            let line = try #require(source.firstMatch(of: try Regex("  \(store.rawValue): \\[([^\\]]*)\\]")))
            let names = line.output[1].substring!.split(separator: ",").map { $0.trimmingCharacters(in: CharacterSet(charactersIn: " '")) }
            #expect(Set(names) == Set(Tabla.localOnlyFields[store] ?? []), "\(store.rawValue)")
        }
    }

    @Test func socketAndDataFoldersCanBeRedirectedForTests() {
        #expect(Tabla.socketPath(environment: ["TABLA_SOCKET_PATH": "/tmp/x.sock"]) == "/tmp/x.sock")
        #expect(Tabla.socketPath(environment: ["TABLA_HOME": "/tmp/tabla-home"]) == "/tmp/tabla-home/bridge.sock")
        #expect(Tabla.socketPath(environment: [:]).hasSuffix("Application Support/Tabla/bridge.sock"))
    }
}
