import CryptoKit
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

    @Test func syncEnvelopeRoundTripsAndRefusesWhatTheSchemaRefuses() throws {
        let golden = try fixture("golden-sync.json")
        let envelope = try JSON.decode(SyncEnvelope.self, from: fixtureData("golden-sync.json"))
        #expect(try roundTrip(envelope) == golden)
        let items = try envelope.items
        #expect(items.map(\.encrypted) == [false, true])
        // A field a newer build added to a payload, and the cursor a push names, survive.
        #expect(items[0].payload["futureField"]?["kept"] == true)
        #expect(envelope.body["baseServerCursor"]?.stringValue == "41")
        var body = try #require(golden["body"]?.objectValue)
        body["schemaVersion"] = 2
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(JSONValue.object(["kind": "push", "body": .object(body)]))) }
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(JSONValue.object(["kind": "wipe", "body": golden["body"]!]))) }
        // An item marked encrypted must carry a supported envelope.
        body["schemaVersion"] = 1
        body["items"] = [["entityType": "space", "entityId": "x", "hlc": "1766000000000:0000:dev00001", "state": 0, "encrypted": true, "payload": ["v": 99]]]
        #expect(throws: (any Error).self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(JSONValue.object(["kind": "push", "body": .object(body)]))) }
        // Missing items in push or pullResponse is refused, while an explicit empty array is accepted.
        body.removeValue(forKey: "items")
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(JSONValue.object(["kind": "push", "body": .object(body)]))) }
        let emptyPull: JSONValue = ["kind": "pullResponse", "body": ["schemaVersion": 1, "serverCursor": "0", "hasMore": false, "isEmptyStore": true, "items": []]]
        #expect(try JSON.decode(SyncEnvelope.self, from: JSON.encode(emptyPull)).items.isEmpty)
        let missingPullItems: JSONValue = ["kind": "pullResponse", "body": ["schemaVersion": 1, "serverCursor": "0", "hasMore": false, "isEmptyStore": true]]
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(missingPullItems)) }
        // pushResponse validates its own fields without requiring items.
        let validPushResp: JSONValue = ["kind": "pushResponse", "body": ["accepted": 0, "serverCursor": "1", "rejected": [], "conflicts": []]]
        #expect(try JSON.decode(SyncEnvelope.self, from: JSON.encode(validPushResp)).kind == "pushResponse")
        let emptyPushResp: JSONValue = ["kind": "pushResponse", "body": [:]]
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(emptyPushResp)) }
        let badRejectedPushResp: JSONValue = ["kind": "pushResponse", "body": ["accepted": 0, "serverCursor": "1", "rejected": [["entityType": "tab", "entityId": "T1", "hlc": "bad", "code": "invalid", "message": "x"]], "conflicts": []]]
        #expect(throws: EntityDecodingError.self) { try JSON.decode(SyncEnvelope.self, from: JSON.encode(badRejectedPushResp)) }
    }

    @Test func encryptedPayloadRoundTripsAndDecryptsToTheVectorPlaintext() throws {
        let golden = try fixture("golden-encrypted.json")
        let payload = try JSON.decode(EncryptedPayload.self, from: fixtureData("golden-encrypted.json"))
        try payload.validate()
        #expect(try roundTrip(payload) == golden)
        let vector = try fixture("golden-encrypted.vector.json")
        func open(_ p: EncryptedPayload, key: Data) throws -> String {
            let sealed = try Data(base64Encoded: p.ctB64).unwrap()
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: Data(base64Encoded: p.ivB64).unwrap()), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
            return String(decoding: try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: Data(p.aad.utf8)), as: UTF8.self)
        }
        let syncKey = try Data(base64Encoded: #require(vector["sync"]?["keyB64"]?.stringValue)).unwrap()
        #expect(try open(payload, key: syncKey) == vector["sync"]?["plaintext"]?.stringValue)
        // Routing metadata is authenticated: the same bytes under another entity's name do not open.
        var moved = payload
        moved.aad = payload.aad.replacingOccurrences(of: "SPACE00000000001", with: "SPACE00000000002")
        #expect(throws: (any Error).self) { try open(moved, key: syncKey) }
        // A share uses the same envelope with a random key (kdf none) that only the link carries.
        let share = try JSON.decode(EncryptedPayload.self, from: JSON.encode(#require(vector["share"]?["payload"])))
        try share.validate()
        #expect(share.kdf == "none" && share.saltB64.isEmpty)
        var b64 = try #require(vector["share"]?["keyB64Url"]?.stringValue).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        let opened = try open(share, key: Data(base64Encoded: b64).unwrap())
        #expect(try JSON.value(from: Data(opened.utf8)) == fixture("golden-share.json"))
        var unknown = payload
        unknown.kdf = "scrypt"
        #expect(throws: EntityDecodingError.self) { try unknown.validate() }
    }

    @Test func shareBundleRoundTripsKeepingFieldsANewerBuildAdded() throws {
        let golden = try fixture("golden-share.json")
        #expect(try roundTrip(JSON.decode(ShareBundle.self, from: fixtureData("golden-share.json"))) == golden)
        var bundle = try #require(golden.objectValue)
        bundle["futureRoot"] = 1
        #expect(try roundTrip(JSON.decode(ShareBundle.self, from: JSON.encode(JSONValue.object(bundle)))) == .object(bundle))
        bundle["schemaVersion"] = 2
        #expect(throws: EntityDecodingError.self) { try JSON.decode(ShareBundle.self, from: JSON.encode(JSONValue.object(bundle))) }
        bundle["schemaVersion"] = 1
        var badDesc = bundle
        badDesc["description"] = 123
        #expect(throws: EntityDecodingError.self) { try JSON.decode(ShareBundle.self, from: JSON.encode(JSONValue.object(badDesc))) }
        var badExp = bundle
        badExp["expiresAt"] = "tomorrow"
        #expect(throws: EntityDecodingError.self) { try JSON.decode(ShareBundle.self, from: JSON.encode(JSONValue.object(badExp))) }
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
        #expect(try ts("SYNC_DEFAULT_SERVER_URL") == String(Tabla.syncDefaultServerUrl))
        #expect(try ts("SYNC_PULL_LIMIT") == String(Tabla.syncPullLimit))
        #expect(try ts("SYNC_PUSH_MAX_BYTES") == String(Tabla.syncPushMaxBytes))
        #expect(try ts("SYNC_INVALID_STRIKES") == String(Tabla.syncInvalidStrikes))
        #expect(try ts("SYNC_RETRY_BASE_MS") == String(Tabla.syncRetryBaseMs))
        #expect(try ts("SYNC_RETRY_MAX_MS") == String(Tabla.syncRetryMaxMs))
        #expect(try ts("SYNC_SLOW_PROBE_AFTER") == String(Tabla.syncSlowProbeAfter))
        #expect(try ts("SYNC_SLOW_PROBE_MS") == String(Tabla.syncSlowProbeMs))
        #expect(try ts("E2E_PBKDF2_ITERATIONS") == String(Tabla.e2ePbkdf2Iterations))
        #expect(try ts("E2E_PASSPHRASE_MIN") == String(Tabla.e2ePassphraseMin))
        #expect(try ts("SHARE_MAX_PAYLOAD_BYTES") == String(Tabla.shareMaxPayloadBytes))
        #expect(try ts("SHARE_DEFAULT_TTL_DAYS") == String(Tabla.shareDefaultTtlDays))
        #expect(try ts("SHARE_MAX_TTL_DAYS") == String(Tabla.shareMaxTtlDays))
        #expect(try ts("SHARE_PASSCODE_MIN") == String(Tabla.sharePasscodeMin))
        #expect(try ts("SHARE_AAD_PREFIX") == String(Tabla.shareAadPrefix))
        #expect(try ts("MAX_URL_LENGTH") == String(Tabla.maxUrlLength))
        #expect(try ts("MAX_TITLE_LENGTH") == String(Tabla.maxTitleLength))
        #expect(try ts("UNDO_TOAST_MS") == String(Tabla.undoToastMs))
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

private struct MissingValue: Error {}
private extension Optional {
    func unwrap() throws -> Wrapped { guard let self else { throw MissingValue() }; return self }
}
