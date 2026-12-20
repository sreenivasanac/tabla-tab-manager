import Foundation
import Security
import Testing
@testable import TablaAI
import TablaCore

/// A model that records what it was asked and answers (or fails) as the test says.
actor ScriptedModel: TextModel {
    let size: Int
    var prompts: [String] = []
    var script: [Result<ModelReply, TextModelError>]

    init(contextSize: Int = 4096, script: [Result<ModelReply, TextModelError>]) {
        size = contextSize
        self.script = script
    }

    nonisolated var contextSize: Int { get async { size } }
    nonisolated func tokenCount(for text: String) async -> Int { text.utf8.count / 3 + 1 }

    func generate(_ task: ModelTask, instructions: String, prompt: String) async throws -> ModelReply {
        prompts.append(prompt)
        return try (script.count > 1 ? script.removeFirst() : script[0]).get()
    }
}

/// Stands in for on-device sentence embeddings with hand-made concepts: texts about the same
/// thing get the same direction, whatever words they use.
struct ConceptEmbedder: TextEmbedder {
    static let concepts: [[String]] = [
        ["distributed", "clock", "ordering", "lamport", "timestamps", "hlc", "consensus", "raft"],
        ["bread", "sourdough", "baking", "flour", "starter"],
        ["invoice", "billing", "tax", "receipt"],
    ]
    var available = true
    var isSemantic: Bool { true }
    var isAvailable: Bool { available }
    func embed(_ texts: [String]) async -> [[Float]]? {
        guard available else { return nil }
        return texts.map { text in
            let words = Set(Tokens.words(text))
            return Vector.normalized(Self.concepts.map { Float($0.filter(words.contains).count) })
        }
    }
}

func tab(_ id: String, _ title: String, _ url: String = "https://example.com/x") -> AITab { AITab(id: id, title: title, url: url) }
let inbox = AISpace(id: "inbox", title: "Inbox", tabs: [tab("t1", "Lamport timestamps"), tab("t2", "Sourdough starter"), tab("t3", "Quarterly invoice")])
let research = AISpace(id: "research", title: "Distributed systems", tabs: [tab("r1", "Raft consensus")])
let baking = AISpace(id: "baking", title: "Baking", tabs: [tab("b1", "Bread flour")])

@Suite struct HybridSearch {
    let docs = [
        SearchDoc(id: "hlc", spaceId: "s1", title: "Lamport timestamps & HLC", url: "https://papers.example.org/a", spaceTitle: "Papers"),
        SearchDoc(id: "bread", spaceId: "s2", title: "Sourdough starter", url: "https://bread.example.com/b", spaceTitle: "Baking"),
        SearchDoc(id: "tax", spaceId: "s3", title: "Tax receipt 2026", url: "https://billing.example.com/c", spaceTitle: "Admin"),
    ]

    @Test func reciprocalRankFusionAddsOneOverKPlusRankFromEachList() {
        // Doc 2 is third by keyword and first by meaning; with k = 60: 1/63 + 1/61. Doc 0: 1/61. Docs 1 and 3: 1/62 each.
        let fused = HybridIndex.fuse([[0, 1, 2], [2, 3]])
        #expect(fused.map(\.index) == [2, 0, 1, 3])
        #expect(abs(fused[0].score - (1.0 / 63 + 1.0 / 61)) < 1e-12)
        #expect(abs(fused[1].score - 1.0 / 61) < 1e-12)
        #expect(abs(fused[2].score - 1.0 / 62) < 1e-12)
        #expect(Tabla.rrfK == 60 && Tabla.rrfCandidateLimit == 200)
    }

    @Test func aQueryWithNoWordInCommonFindsTheTabByMeaning() async {
        // "distributed clock ordering" shares no word with "Lamport timestamps & HLC".
        let keywordOnly = HybridIndex(docs: docs)
        #expect(keywordOnly.keywordRanking("distributed clock ordering").isEmpty)
        let engine = AIEngine(local: nil, embedder: ConceptEmbedder())
        await engine.index(profile: "p", docs: docs)
        let found = await engine.search(profile: "p", query: "distributed clock ordering", limit: 5)
        #expect(found.mode == "hybrid")
        #expect(found.hits.first?.id == "hlc")
        #expect(!found.hits.contains { $0.id == "bread" })
    }

    @Test func withoutEmbeddingsSearchIsKeywordOnlyAndSaysSo() async {
        for embedder in [nil, ConceptEmbedder(available: false)] as [ConceptEmbedder?] {
            let engine = AIEngine(local: nil, embedder: embedder)
            await engine.index(profile: "p", docs: docs)
            #expect(await engine.search(profile: "p", query: "distributed clock ordering", limit: 5) == SearchOutcome(hits: [], mode: "keyword"))
            let byWord = await engine.search(profile: "p", query: "sourdough", limit: 5)
            #expect(byWord.mode == "keyword" && byWord.hits.map(\.id) == ["bread"])
            #expect(await engine.capabilities().localEmbeddings == false)
            #expect(await engine.indexStatus(profile: "p") == (0, 3))
        }
    }

    @Test func aLargeLibraryIsEmbeddedInBatchesAndANewerOneReplacesAnOlderPass() async {
        let engine = AIEngine(local: nil, embedder: ConceptEmbedder())
        let many = (0..<100).map { SearchDoc(id: "d\($0)", spaceId: "s", title: $0 % 2 == 0 ? "Lamport timestamps \($0)" : "Sourdough starter \($0)", url: "https://example.com/\($0)", spaceTitle: "S") }
        await engine.index(profile: "p", docs: many)
        #expect(await engine.indexStatus(profile: "p") == (100, 100))
        #expect(await engine.search(profile: "p", query: "distributed clock ordering", limit: 200).hits.count == 50)
        // A smaller library replaces it: nothing of the old one is found any more.
        await engine.index(profile: "p", docs: Array(many.prefix(1)))
        #expect(await engine.indexStatus(profile: "p") == (1, 1))
        #expect(await engine.search(profile: "p", query: "distributed clock ordering", limit: 200).hits.map(\.id) == ["d0"])
        #expect(AIEngine.embedBatch < 100)
    }

    @Test func keywordRankingPrefersTitlesMatchesWordStartsAndCapsAtTwoHundred() {
        let many = (0..<300).map { SearchDoc(id: "d\($0)", spaceId: "s", title: $0 == 7 ? "Clocks and time" : "Page \($0)", url: "https://example.com/clock/\($0)", spaceTitle: "S") }
        let index = HybridIndex(docs: many)
        let ranked = index.keywordRanking("clock")
        #expect(ranked.count == 200)
        #expect(ranked.first?.index == 7) // "clock" starts a word of its title as well as being in its address
        #expect(index.keywordRanking("zebra").isEmpty)
        #expect(index.keywordRanking("").isEmpty)
    }

    @Test func eachProfileHasItsOwnIndexAndItsOwnCacheFile() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tabla-emb-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let engine = AIEngine(local: nil, embedder: ConceptEmbedder(), cacheDirectory: dir)
        await engine.index(profile: "A", docs: [docs[0]])
        await engine.index(profile: "B", docs: [docs[1]])
        #expect(await engine.search(profile: "A", query: "sourdough", limit: 5).hits.isEmpty)
        #expect(await engine.search(profile: "B", query: "sourdough", limit: 5).hits.map(\.id) == ["bread"])
        #expect(try Set(FileManager.default.contentsOfDirectory(atPath: dir.path)) == ["A.bin", "B.bin"])
        // The cache holds what was embedded, comes back the same, and drops what the library no longer has.
        let cache = EmbeddingCache(contentsOf: dir.appendingPathComponent("A.bin"))
        let key = EmbeddingCache.key("\(docs[0].title)\n\(docs[0].url)")
        #expect(cache.entries.keys.sorted() == [key])
        #expect(cache.entries[key] == Vector.normalized([3, 0, 0])) // lamport, timestamps, hlc
        await engine.index(profile: "A", docs: [docs[2]])
        #expect(EmbeddingCache(contentsOf: dir.appendingPathComponent("A.bin")).entries.keys.sorted() == [EmbeddingCache.key("\(docs[2].title)\n\(docs[2].url)")])
        try Data("garbage".utf8).write(to: dir.appendingPathComponent("A.bin"))
        #expect(EmbeddingCache(contentsOf: dir.appendingPathComponent("A.bin")).entries.isEmpty)
    }
}

@Suite struct Clustering {
    @Test func oneRepresentativeComesFromEachGroupAndTheAnswerIsRepeatable() {
        // Three tight groups of five, around three axes.
        var vectors: [[Float]] = []
        for group in 0..<3 { for i in 0..<5 { var v: [Float] = [0.02, 0.02, 0.02]; v[group] = 1; v[(group + 1) % 3] += Float(i) * 0.01; vectors.append(v) } }
        let picks = Clusterer.representatives(vectors, count: 3)
        #expect(picks.count == 3)
        #expect(Set(picks.map { $0 / 5 }) == [0, 1, 2])
        #expect(Clusterer.representatives(vectors, count: 3) == picks)
        #expect(Clusterer.representatives(vectors, count: 99) == Array(0..<15))
        #expect(Clusterer.representatives(vectors, count: 0).isEmpty)
        let labels = Clusterer.kmeans(vectors, k: 3)
        for group in 0..<3 { #expect(Set(labels[(group * 5)..<(group * 5 + 5)]).count == 1) }
    }

    @Test func theShortlistIsTheNearestLabelsBestFirstAndAcceptsAtPointEight() {
        let labels: [(id: String, vector: [Float])] = [("far", [0, 1]), ("near", [1, 0.1]), ("exact", [1, 0])] + (0..<10).map { ("filler\($0)", [-1, Float($0)]) }
        let list = Clusterer.shortlist([1, 0], labels: labels)
        #expect(list.count == 8)
        #expect(list.prefix(3).map(\.id) == ["exact", "near", "far"])
        #expect(list[0].similarity == 1)
        #expect(Clusterer.accept == 0.8)
        #expect(list[1].similarity >= Clusterer.accept && list[2].similarity < Clusterer.accept)
    }

    @Test func wordHashingIsTheSameEveryRun() {
        // Fixed by FNV-1a: a regression here would silently change every cluster.
        #expect(HashedEmbedder.slot("clock", 256) == HashedEmbedder.slot("clock", 256))
        #expect(HashedEmbedder().vector("a clock, a clock") == HashedEmbedder().vector("clock clock"))
        #expect(Vector.cosine(HashedEmbedder().vector("sourdough bread"), HashedEmbedder().vector("bread sourdough")) > 0.999)
        #expect(Vector.cosine([0, 0], [1, 0]) == 0)
    }
}

@Suite struct TokenBudgetAndModelErrors {
    private func bigSpace(_ n: Int) -> AISpace {
        AISpace(id: "big", title: "Big", tabs: (0..<n).map { tab("t\($0)", "A fairly long page title number \($0) about topic \($0 % 7) and more words to fill the line", "https://site\($0 % 7).example.com/some/long/path/segment/\($0)") })
    }

    @Test func aPromptIsShrunkUntilItFitsTheContextWithRoomForTheAnswer() async throws {
        let model = ScriptedModel(contextSize: 1800, script: [.success(.kind(kind: "work", confidence: 0.9, rationale: "tools"))])
        let engine = AIEngine(local: model, embedder: nil)
        _ = try await engine.classify(bigSpace(60))
        let prompt = try #require(await model.prompts.first)
        let used = await model.tokenCount(for: prompt) + (await model.tokenCount(for: Prompts.kindInstructions))
        #expect(used <= 1800 - AIEngine.answerHeadroom)
        let lines = prompt.split(separator: "\n").filter { $0.first?.isNumber == true }.count
        #expect(lines < 60 && lines >= AIEngine.minimumTabs)
        // A Space that fits is sent whole, capped at 60 tabs.
        let roomy = ScriptedModel(contextSize: 100_000, script: [.success(.kind(kind: "work", confidence: 0.9, rationale: "tools"))])
        _ = try await AIEngine(local: roomy, embedder: nil).classify(bigSpace(90))
        #expect(try #require(await roomy.prompts.first).split(separator: "\n").filter { $0.first?.isNumber == true }.count == 60)
    }

    @Test func contextSizeExceededHalvesThePromptAndTriesOnce() async throws {
        let model = ScriptedModel(contextSize: 100_000, script: [.failure(.contextSizeExceeded), .success(.name("Topics"))])
        let result = try await AIEngine(local: model, embedder: nil).suggestSpaceName(bigSpace(40))
        #expect(result.title == "Topics" && result.provider == .appleIntelligence)
        let prompts = await model.prompts
        #expect(prompts.count == 2)
        #expect(prompts[1].split(separator: "\n").count - 1 == 20) // half of 40, plus the heading line
        // Still too large the second time: a plain failure, not a third try.
        let stubborn = ScriptedModel(contextSize: 100_000, script: [.failure(.contextSizeExceeded)])
        await #expect(throws: AIError.failed("These tabs are too much for the model to read at once.")) { _ = try await AIEngine(local: stubborn, embedder: nil).suggestSpaceName(bigSpace(40)) }
        #expect(await stubborn.prompts.count == 2)
    }

    @Test func aGuardrailOrLanguageRefusalLeavesTheSpaceUnclassifiedWithTheReason() async throws {
        for (error, reason) in [(TextModelError.guardrailViolation, "guardrail"), (.unsupportedLanguage, "unsupported-language")] {
            let model = ScriptedModel(script: [.failure(error)])
            #expect(try await AIEngine(local: model, embedder: nil).classify(inbox) == .skipped(reason: reason, provider: .appleIntelligence))
            #expect(await model.prompts.count == 1) // not retried
        }
        #expect(try await AIEngine(local: ScriptedModel(script: [.success(.name("x"))]), embedder: nil).classify(AISpace(id: "e", title: "Empty", tabs: [])) == .skipped(reason: "empty", provider: .appleIntelligence))
    }

    @Test func beingRateLimitedIsReportedAsSuchSoTheCallerBacksOff() async {
        let model = ScriptedModel(script: [.failure(.rateLimited)])
        await #expect(throws: AIError.rateLimited(retryAfterSeconds: 30)) { _ = try await AIEngine(local: model, embedder: nil).classify(inbox) }
        await #expect(throws: AIError.rateLimited(retryAfterSeconds: 30)) { _ = try await AIEngine(local: model, embedder: nil).suggestMoves(in: inbox, candidates: [research], mode: .reorganize) }
    }

    @Test func aSuggestedNameIsNeverShoutedAndLosesItsQuotes() {
        #expect(AIEngine.tidyName("BAKING AND TRAVEL") == "Baking and travel")
        #expect(AIEngine.tidyName("\"Clock papers.\"") == "Clock papers")
        #expect(AIEngine.tidyName("HLC") == "HLC")
        #expect(AIEngine.tidyName("AWS billing") == "AWS billing")
        #expect(AIEngine.tidyName(String(repeating: "long ", count: 40)).count <= 60)
        #expect(AIEngine.tidyName(" \n ") == "")
    }

    @Test func anAnswerThatIsNotWorkOrKnowledgeIsAFailureNotAGuess() async {
        let model = ScriptedModel(script: [.success(.kind(kind: "play", confidence: 1, rationale: ""))])
        await #expect(throws: AIError.self) { _ = try await AIEngine(local: model, embedder: nil).classify(inbox) }
    }

    @Test func theSdkErrorsOfMacOS26MapToTheFourOutcomes() {
        let context = LanguageModelSessionContext.make()
        #expect(AppleIntelligenceModel.map(context.exceeded) == .contextSizeExceeded)
        #expect(AppleIntelligenceModel.map(context.guardrail) == .guardrailViolation)
        #expect(AppleIntelligenceModel.map(context.language) == .unsupportedLanguage)
        #expect(AppleIntelligenceModel.map(context.rate) == .rateLimited)
        if case .other = AppleIntelligenceModel.map(CocoaError(.fileNoSuchFile)) {} else { Issue.record("an unknown error must not be mistaken for one of the four") }
    }
}

@Suite struct MoveSuggestions {
    @Test func onlyShownTabsAndOfferedSpacesSurviveAndOnlyConfidentOnesWhenLookingForMisplacedTabs() async throws {
        let raw: [ModelMove] = [
            .init(tab: 1, to: "A", why: "about clocks", confidence: 0.93), .init(tab: 2, to: "b", why: "baking", confidence: 0.6),
            .init(tab: 9, to: "A", why: "no such tab", confidence: 0.99), .init(tab: 3, to: "Z", why: "no such space", confidence: 0.99), .init(tab: 1, to: "B", why: "again", confidence: 0.99),
            .init(tab: 3, to: "H", why: "a letter that was not offered", confidence: 0.99), .init(tab: 0, to: "A", why: "tabs are numbered from 1", confidence: 0.99),
        ]
        let misplaced = try await AIEngine(local: ScriptedModel(script: [.success(.moves(raw))]), embedder: nil).suggestMoves(in: inbox, candidates: [research, baking], mode: .misplaced)
        #expect(misplaced.moves == [AIMove(tabId: "t1", fromSpaceId: "inbox", toSpaceId: "research", rationale: "about clocks", confidence: 0.93)])
        let all = try await AIEngine(local: ScriptedModel(script: [.success(.moves(raw))]), embedder: nil).suggestMoves(in: inbox, candidates: [research, baking], mode: .reorganize)
        #expect(all.moves.map { [$0.tabId, $0.toSpaceId] } == [["t1", "research"], ["t2", "baking"]])
    }

    @Test func atMostEightSpacesAreOfferedAndTheMostAlikeComeFirst() async throws {
        let fillers = (0..<30).map { AISpace(id: "f\($0)", title: "Tax receipts \($0)", tabs: [tab("x\($0)", "Invoice \($0)")]) }
        let model = ScriptedModel(script: [.success(.moves([]))])
        let clocks = AISpace(id: "c", title: "Clocks", tabs: [tab("c1", "Lamport timestamps"), tab("c2", "Raft consensus")])
        _ = try await AIEngine(local: model, embedder: ConceptEmbedder()).suggestMoves(in: clocks, candidates: fillers + [research], mode: .reorganize)
        let prompt = try #require(await model.prompts.first)
        let offered = prompt.components(separatedBy: "Other workspaces:\n")[1].split(separator: "\n")
        #expect(offered.count == 8)
        #expect(offered[0].hasPrefix("A. Distributed systems"))
        // The Space itself is never offered as its own destination.
        #expect(await AIEngine(local: model, embedder: nil).shortlist(for: research, among: [baking]).map(\.id) == ["baking"])
    }

    @Test func aShareKeyAndQueryParametersNeverReachAPrompt() async throws {
        let model = ScriptedModel(script: [.success(.name("x"))])
        let space = AISpace(id: "s", title: "Shared https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42", tabs: [
            tab("a", "See tabla.pragnyalabs.com/s/abc#k=SENTINELKEY42", "https://tabla.pragnyalabs.com/s/abc#k=SENTINELKEY42"), tab("b", "Reset", "https://app.example.com/reset?token=SECRETTOKEN#frag"),
        ])
        _ = try await AIEngine(local: model, embedder: nil).suggestSpaceName(space)
        _ = try? await AIEngine(local: model, embedder: nil).classify(space)
        for prompt in await model.prompts {
            #expect(!prompt.contains("SENTINELKEY42"))
            #expect(!prompt.contains("SECRETTOKEN"))
        }
        #expect(space.tabs[0].url == "https://tabla.pragnyalabs.com/s/abc")
    }
}

@Suite struct ProvidersAndKeys {
    /// Records every request and answers with canned bodies by host.
    final class Recorder: @unchecked Sendable {
        let lock = NSLock()
        var requests: [URLRequest] = []
        var replies: [String: (Int, String)]
        init(_ replies: [String: (Int, String)]) { self.replies = replies }
        var transport: HTTPTransport {
            { [self] request in
                let (status, body) = lock.withLock { () -> (Int, String) in
                    requests.append(request)
                    return replies[request.url!.host!] ?? (500, "{}")
                }
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
            }
        }
        func body(_ index: Int) -> JSONValue { lock.withLock { try! JSON.value(from: requests[index].httpBody!) } }
    }

    final class KeyLog: @unchecked Sendable {
        let lock = NSLock()
        var reads: [String] = []
        func source(_ stored: [String: String]) -> KeySource {
            KeySource(has: { stored[$0] != nil }, read: { [self] account in lock.withLock { reads.append(account) }; return stored[account] })
        }
    }

    @Test func withNoModelAndNoKeyEveryActionSaysWhatIsMissing() async {
        let engine = AIEngine(local: nil, embedder: nil)
        await #expect(throws: AIError.unavailable("Suggest name needs Apple Intelligence on this Mac or a Claude key.")) { _ = try await engine.suggestSpaceName(inbox) }
        await #expect(throws: AIError.self) { _ = try await engine.classify(inbox) }
        await #expect(throws: AIError.self) { _ = try await engine.suggestMoves(in: inbox, candidates: [research], mode: .misplaced) }
        #expect(await engine.capabilities() == BridgeCapabilities())
    }

    @Test func aStoredKeyIsNotReadUntilARequestNeedsIt() async throws {
        let log = KeyLog()
        let recorder = Recorder(["api.typesafe.ai": (200, #"{"answers":{"kind":{"choice":"knowledge","confidence":0.88}}}"#)])
        let engine = AIEngine(local: nil, embedder: nil, keys: log.source([KeychainStore.jevAccount: "jev-secret", KeychainStore.anthropicAccount: "sk-ant-secret"]), transport: recorder.transport)
        // What the menu bar and the hello handshake ask: presence only.
        let caps = await engine.capabilities()
        #expect(caps.jevConfigured && caps.byoLlmConfigured && !caps.foundationModels)
        #expect(log.reads.isEmpty)
    }

    @Test func withOnlyAJevKeyItClassifiesAndPicksDestinationsButNeverNamesOrReorganizes() async throws {
        let recorder = Recorder(["api.typesafe.ai": (200, #"{"answers":{"kind":{"choice":"knowledge","confidence":0.88},"tab_1":{"choice":"A","confidence":0.91},"tab_2":{"choice":"B","confidence":0.5},"tab_3":{"choice":"stay","confidence":0.99}}}"#)])
        let engine = AIEngine(local: nil, embedder: nil, keys: KeyLog().source([KeychainStore.jevAccount: "jev-secret"]), transport: recorder.transport)
        #expect(try await engine.classify(inbox) == .classified(kind: "knowledge", confidence: 0.88, rationale: "", provider: .jev))
        let moves = try await engine.suggestMoves(in: inbox, candidates: [research, baking], mode: .misplaced)
        #expect(moves.provider == .jev)
        #expect(moves.moves == [AIMove(tabId: "t1", fromSpaceId: "inbox", toSpaceId: "research", rationale: "", confidence: 0.91)])
        await #expect(throws: AIError.self) { _ = try await engine.suggestSpaceName(inbox) }
        await #expect(throws: AIError.unavailable("Reorganize needs Apple Intelligence on this Mac or a Claude key.")) { _ = try await engine.suggestMoves(in: inbox, candidates: [research], mode: .reorganize) }
        let first = recorder.requests[0]
        #expect(first.url?.absoluteString == "https://api.typesafe.ai/v1/systemone")
        #expect(first.value(forHTTPHeaderField: "Authorization") == "Bearer jev-secret")
        #expect(recorder.body(0)["model"] == "jev-latest")
        #expect(recorder.body(0)["questions"]?["kind"]?["type"] == "choice")
        #expect(recorder.body(1)["questions"]?["tab_1"]?["criteria"]?.objectValue?.keys.sorted() == ["A", "B", "stay"])
    }

    @Test func aClaudeKeyIsUsedWithHaikuLowEffortAndNoSamplingParametersAndARefusalIsASkip() async throws {
        let recorder = Recorder(["api.anthropic.com": (200, #"{"stop_reason":"end_turn","content":[{"type":"thinking","thinking":""},{"type":"text","text":"{\"kind\":\"work\",\"confidence\":0.7,\"rationale\":\"tools\"}"}]}"#)])
        let engine = AIEngine(local: nil, embedder: nil, keys: KeyLog().source([KeychainStore.anthropicAccount: "sk-ant-secret"]), transport: recorder.transport)
        #expect(try await engine.classify(inbox) == .classified(kind: "work", confidence: 0.7, rationale: "tools", provider: .anthropic))
        let request = recorder.requests[0]
        #expect(request.url?.absoluteString == "https://api.anthropic.com/v1/messages")
        #expect(request.value(forHTTPHeaderField: "x-api-key") == "sk-ant-secret" && request.value(forHTTPHeaderField: "anthropic-version") == "2023-06-01")
        let body = recorder.body(0)
        #expect(body["model"] == "claude-haiku-5-5" && body["output_config"] == ["effort": "low"])
        for banned in ["temperature", "top_p", "top_k", "thinking"] { #expect(body[banned] == nil) }
        recorder.replies["api.anthropic.com"] = (200, #"{"stop_reason":"refusal","stop_details":{"type":"refusal","category":null},"content":[]}"#)
        #expect(try await engine.classify(inbox) == .skipped(reason: "guardrail", provider: .anthropic))
        recorder.replies["api.anthropic.com"] = (401, #"{"error":{"message":"invalid x-api-key sk-ant-secret"}}"#)
        do { _ = try await engine.classify(inbox); Issue.record("a 401 must fail") } catch { #expect(!String(describing: error).contains("sk-ant")) }
    }

    @Test func checkingWhetherAKeyExistsAsksForAttributesOnlyNeverTheSecret() throws {
        let query = KeychainStore.presenceQuery(KeychainStore.anthropicAccount)
        #expect(query[kSecReturnAttributes] as? Bool == true)
        #expect(query[kSecReturnData] == nil)
        #expect(query[kSecAttrService] as? String == "com.pragnyalabs.tabla")
        #expect(KeychainStore.has("no-such-account-\(UUID().uuidString)", service: "com.pragnyalabs.tabla.tests") == false)
    }

    @Test func aKeyTheAppStoresCanBeFoundAndRemoved() throws {
        let service = "com.pragnyalabs.tabla.tests", account = "roundtrip-\(UUID().uuidString)"
        defer { KeychainStore.delete(account, service: service) }
        // A machine with no usable login keychain cannot run this; everywhere else it must hold.
        guard (try? KeychainStore.save(account, "  value-1\n", service: service)) != nil else { return }
        #expect(KeychainStore.has(account, service: service))
        #expect(KeychainStore.read(account, service: service) == "value-1")
        try KeychainStore.save(account, "value-2", service: service)
        #expect(KeychainStore.read(account, service: service) == "value-2")
        KeychainStore.delete(account, service: service)
        #expect(!KeychainStore.has(account, service: service))
    }
}

@Suite struct OnDeviceEmbedder {
    @Test func aTitleLongerThanTheModelReadsIsEmbeddedNotCrashedOn() async throws {
        let embedder = NLContextualEmbedder()
        // The model's files are fetched by macOS on demand; without them there is nothing to check here.
        guard embedder.isAvailable else { return }
        let long = "Lamport timestamps " + String(repeating: "and hybrid logical clocks ", count: 80) // about 2,000 characters
        let vectors = try #require(await embedder.embed([long, "Sourdough starter", ""]))
        #expect(vectors.count == 3)
        #expect(vectors[0].count == vectors[1].count && vectors[0].count > 0)
        #expect(abs(Vector.dot(vectors[0], vectors[0]) - 1) < 0.001) // unit length
        #expect(vectors[2].allSatisfy { $0 == 0 }) // nothing to embed
        // Texts about the same thing are closer than texts about different things.
        let more = try #require(await embedder.embed(["Vector clocks and causal ordering in distributed systems", "Bread flour protein content for baking"]))
        #expect(Vector.cosine(vectors[0], more[0]) > Vector.cosine(vectors[0], more[1]))
    }
}
