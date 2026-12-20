import Foundation
import TablaCore

/// Where the optional cloud keys come from. `has` must not read a secret (it runs at launch and
/// when the menu draws); `read` is called only when a request is about to be sent.
public struct KeySource: Sendable {
    public var has: @Sendable (String) -> Bool
    public var read: @Sendable (String) -> String?
    public init(has: @escaping @Sendable (String) -> Bool, read: @escaping @Sendable (String) -> String?) {
        self.has = has
        self.read = read
    }
    public static let keychain = KeySource(has: { KeychainStore.has($0) }, read: { KeychainStore.read($0) })
    public static let none = KeySource(has: { _ in false }, read: { _ in nil })
}

/// The AI layer of the Mac app: names, Work/Knowledge, move suggestions and hybrid search.
/// Apple Intelligence does the work when this Mac has it, at no cost. A cloud key is used only
/// when it does not, and only for a request someone made.
public actor AIEngine: AIProviding {
    /// Tokens left free for the model's answer when a prompt is sized.
    static let answerHeadroom = 700
    /// Never fewer tabs than this in a prompt, however small the context.
    static let minimumTabs = 4

    let local: (any TextModel)?
    let embedder: (any TextEmbedder)?
    let keys: KeySource
    let transport: HTTPTransport
    let cacheDirectory: URL?
    let fallbackEmbedder = HashedEmbedder()
    private var indexes: [String: HybridIndex] = [:]
    private var totals: [String: Int] = [:]
    /// Docs of each profile that have their embedding so far (progress while a library is indexed).
    private var embedded: [String: Int] = [:]
    /// Counts index calls per profile, so an older pass stops when a newer one starts.
    private var generation: [String: Int] = [:]

    /// - Parameters:
    ///   - local: the on-device model, or nil when this Mac has none.
    ///   - embedder: on-device sentence vectors, or nil for keyword-only search.
    ///   - cacheDirectory: where per-profile embeddings are kept between runs.
    public init(local: (any TextModel)?, embedder: (any TextEmbedder)?, keys: KeySource = .none, transport: @escaping HTTPTransport = Transport.live, cacheDirectory: URL? = nil) {
        self.local = local
        self.embedder = embedder
        self.keys = keys
        self.transport = transport
        self.cacheDirectory = cacheDirectory
    }

    /// The engine the app runs: Apple Intelligence if this Mac has it, on-device embeddings, Keychain keys.
    public static func live(cacheDirectory: URL?) -> AIEngine {
        AIEngine(local: AppleIntelligenceModel.isAvailable ? AppleIntelligenceModel() : nil, embedder: NLContextualEmbedder(), keys: .keychain, cacheDirectory: cacheDirectory)
    }

    public func capabilities() async -> BridgeCapabilities {
        let semantic = embedder.map { $0.isSemantic && $0.isAvailable } ?? false
        return BridgeCapabilities(foundationModels: local != nil, localEmbeddings: semantic, jevConfigured: keys.has(KeychainStore.jevAccount), byoLlmConfigured: keys.has(KeychainStore.anthropicAccount))
    }

    // MARK: Choosing a model

    private func textModel() -> (model: any TextModel, provider: AIProviderName)? {
        if let local { return (local, .appleIntelligence) }
        if keys.has(KeychainStore.anthropicAccount), let key = keys.read(KeychainStore.anthropicAccount) { return (AnthropicModel(apiKey: key, transport: transport), .anthropic) }
        return nil
    }

    private func jev() -> JevClient? {
        guard keys.has(KeychainStore.jevAccount), let key = keys.read(KeychainStore.jevAccount) else { return nil }
        return JevClient(apiKey: key, transport: transport)
    }

    // MARK: Fitting a prompt into the model

    private func vectors(_ texts: [String]) async -> [[Float]] {
        if let real = await embedder?.embed(texts) { return real }
        return texts.map(fallbackEmbedder.vector)
    }

    /// At most `count` tabs that stand for the whole Space (one from each cluster of similar tabs).
    func sample(_ tabs: [AITab], count: Int, vectors known: [[Float]]? = nil) async -> [AITab] {
        guard tabs.count > count else { return tabs }
        let all: [[Float]]
        if let known { all = known } else { all = await vectors(tabs.map { "\($0.title) \($0.url)" }) }
        return Clusterer.representatives(all, count: count).map { tabs[$0] }
    }

    /// The largest sample of `tabs` whose prompt, with room for the answer, fits `model`.
    /// Shrinks by a quarter at a time; `build` makes the prompt for a given sample.
    func fit(_ tabs: [AITab], limit: Int, model: any TextModel, instructions: String, build: ([AITab]) -> String) async -> [AITab] {
        let budget = await model.contextSize - Self.answerHeadroom
        var count = min(limit, tabs.count)
        // Embedded once: each smaller sample is drawn from the same vectors.
        let all = await vectors(tabs.map { "\($0.title) \($0.url)" })
        while true {
            let chosen = await sample(tabs, count: count, vectors: all)
            let used = await model.tokenCount(for: instructions) + (await model.tokenCount(for: build(chosen)))
            if used <= budget || count <= Self.minimumTabs { return chosen }
            count = max(Self.minimumTabs, count * 3 / 4)
        }
    }

    /// Runs one generation. A prompt the model still says is too large is cut in half and tried once more.
    private func generate(_ task: ModelTask, model: any TextModel, tabs: [AITab], instructions: String, build: ([AITab]) -> String) async throws -> (reply: ModelReply, tabs: [AITab]) {
        let fitted = await fit(tabs, limit: Tabla.aiMaxTabsPerPrompt, model: model, instructions: instructions, build: build)
        do {
            return (try await model.generate(task, instructions: instructions, prompt: build(fitted)), fitted)
        } catch TextModelError.contextSizeExceeded {
            let half = await sample(fitted, count: max(2, fitted.count / 2))
            return (try await model.generate(task, instructions: instructions, prompt: build(half)), half)
        }
    }

    /// What a model failure means to the caller. Guardrail and language refusals are handled by the caller.
    private func rethrow(_ error: any Error) -> any Error {
        switch error {
        case TextModelError.rateLimited: AIError.rateLimited(retryAfterSeconds: 30)
        case TextModelError.contextSizeExceeded: AIError.failed("These tabs are too much for the model to read at once.")
        case TextModelError.other(let why): AIError.failed(why)
        default: error
        }
    }

    // MARK: Names, kinds, moves

    /// A model's name as Tabla shows it: no quotes or trailing full stop, at most 60 characters, and
    /// never shouted. A name of several words in capitals becomes sentence case; a short acronym is left alone.
    static func tidyName(_ raw: String) -> String {
        var title = String(raw.trimmingCharacters(in: CharacterSet(charactersIn: " \"'.\n")).prefix(60))
        let letters = title.filter(\.isLetter)
        if letters.count > 4, title.contains(" "), letters.allSatisfy(\.isUppercase) { title = title.prefix(1).uppercased() + title.dropFirst().lowercased() }
        return title
    }

    public func suggestSpaceName(_ space: AISpace) async throws -> (title: String, provider: AIProviderName) {
        guard let (model, provider) = textModel() else { throw AIError.unavailable("Suggest name needs Apple Intelligence on this Mac or a Claude key.") }
        guard !space.tabs.isEmpty else { throw AIError.failed("This space has no tabs to name it from.") }
        do {
            let (reply, _) = try await generate(.name, model: model, tabs: space.tabs, instructions: Prompts.nameInstructions) { Prompts.namePrompt($0) }
            guard case .name(let raw) = reply else { throw AIError.failed("The model did not suggest a name.") }
            let title = Self.tidyName(raw)
            guard !title.isEmpty else { throw AIError.failed("The model did not suggest a name.") }
            return (title, provider)
        } catch TextModelError.guardrailViolation {
            throw AIError.failed("The model declined to read these tabs.")
        } catch TextModelError.unsupportedLanguage {
            throw AIError.failed("The on-device model does not support this language yet.")
        } catch { throw rethrow(error) }
    }

    public func classify(_ space: AISpace) async throws -> AIClassification {
        if let (model, provider) = textModel() {
            guard !space.tabs.isEmpty else { return .skipped(reason: "empty", provider: provider) }
            do {
                let (reply, _) = try await generate(.kind, model: model, tabs: space.tabs, instructions: Prompts.kindInstructions) { Prompts.kindPrompt(title: space.title, $0) }
                guard case .kind(let kind, let confidence, let rationale) = reply, kind == "work" || kind == "knowledge" else { throw AIError.failed("The model did not choose Work or Knowledge.") }
                return .classified(kind: kind, confidence: min(1, max(0, confidence)), rationale: String(rationale.prefix(200)), provider: provider)
            } catch TextModelError.guardrailViolation {
                // An ordinary outcome for arbitrary tab titles: the Space is left as it is, with the reason.
                return .skipped(reason: "guardrail", provider: provider)
            } catch TextModelError.unsupportedLanguage {
                return .skipped(reason: "unsupported-language", provider: provider)
            } catch { throw rethrow(error) }
        }
        guard let jev = jev() else { throw AIError.unavailable("Classifying needs Apple Intelligence on this Mac, a Claude key or a Jev key.") }
        guard !space.tabs.isEmpty else { return .skipped(reason: "empty", provider: .jev) }
        return try await jev.classify(space)
    }

    /// The candidate Spaces most like `space`, by the meaning (or, without embeddings, the words) of their tabs.
    func shortlist(for space: AISpace, among candidates: [AISpace]) async -> [AISpace] {
        guard candidates.count > Tabla.aiShortlist else { return candidates }
        func text(_ s: AISpace) -> String { ([s.title] + s.tabs.prefix(12).map { "\($0.title) \(Prompts.bareUrl($0.url))" }).joined(separator: " ") }
        let all = await vectors([text(space)] + candidates.map(text))
        let picks = Clusterer.shortlist(all[0], labels: candidates.indices.map { (id: $0, vector: all[$0 + 1]) })
        return picks.map { candidates[$0.id] }
    }

    public func suggestMoves(in space: AISpace, candidates: [AISpace], mode: AIMoveMode) async throws -> (moves: [AIMove], provider: AIProviderName) {
        let shortlist = await shortlist(for: space, among: candidates.filter { $0.id != space.id })
        if let (model, provider) = textModel() {
            guard !space.tabs.isEmpty, !shortlist.isEmpty else { return ([], provider) }
            do {
                let instructions = Prompts.movesInstructions(mode)
                let (reply, shown) = try await generate(.moves, model: model, tabs: space.tabs, instructions: instructions) { Prompts.movesPrompt(space: space, tabs: $0, shortlist: shortlist) }
                guard case .moves(let raw) = reply else { return ([], provider) }
                var seen = Set<String>()
                var moves: [AIMove] = []
                for m in raw {
                    // Only a tab that was shown, only a Space that was offered. Anything else is dropped, never guessed.
                    guard m.tab >= 1, m.tab <= shown.count, let letter = Prompts.letters.firstIndex(of: m.to.trimmingCharacters(in: .whitespaces).uppercased()), letter < shortlist.count else { continue }
                    let tab = shown[m.tab - 1]
                    let confidence = min(1, max(0, m.confidence))
                    if mode == .misplaced && confidence < Tabla.jevAcceptThreshold { continue }
                    guard seen.insert(tab.id).inserted else { continue }
                    moves.append(AIMove(tabId: tab.id, fromSpaceId: space.id, toSpaceId: shortlist[letter].id, rationale: String(m.why.prefix(200)), confidence: confidence))
                }
                return (moves, provider)
            } catch TextModelError.guardrailViolation {
                throw AIError.failed("The model declined to read these tabs.")
            } catch TextModelError.unsupportedLanguage {
                throw AIError.failed("The on-device model does not support this language yet.")
            } catch { throw rethrow(error) }
        }
        // Jev can pick a destination for a tab; it cannot weigh a whole Space, so it does not reorganize.
        guard mode == .misplaced, let jev = jev() else { throw AIError.unavailable(mode == .reorganize ? "Reorganize needs Apple Intelligence on this Mac or a Claude key." : "Move suggestions need Apple Intelligence on this Mac, a Claude key or a Jev key.") }
        return (try await jev.suggestMoves(space: space, tabs: Array(space.tabs.prefix(20)), shortlist: shortlist), .jev)
    }

    // MARK: Search

    private func cacheFile(_ profile: String) -> URL? { cacheDirectory?.appendingPathComponent("\(profile).bin") }

    /// How many texts are embedded between looks at whether a newer library has arrived.
    static let embedBatch = 32

    public func index(profile: String, docs: [SearchDoc]) async {
        totals[profile] = docs.count
        generation[profile, default: 0] += 1
        let mine = generation[profile]!
        // Keyword search works from this moment; meaning is added when the embeddings are ready.
        indexes[profile] = HybridIndex(docs: docs)
        embedded[profile] = 0
        guard let embedder, embedder.isSemantic, embedder.isAvailable else { return }
        // Only texts not embedded before are sent to the model; the rest come from this profile's own cache file.
        var cache = cacheFile(profile).map { EmbeddingCache(contentsOf: $0) } ?? EmbeddingCache()
        let texts = docs.map { "\($0.title)\n\($0.url)" }
        let keysOf = texts.map(EmbeddingCache.key)
        let missing = texts.indices.filter { cache.entries[keysOf[$0]] == nil }
        embedded[profile] = docs.count - missing.count
        var next = 0
        while next < missing.count {
            let batch = Array(missing[next..<min(next + Self.embedBatch, missing.count)])
            // Embedding runs off this actor, so status and search stay answerable while a large library is indexed.
            guard let fresh = await embedder.embed(batch.map { texts[$0] }) else { return }
            // A newer library arrived meanwhile: its own pass replaces this one.
            guard generation[profile] == mine else { return }
            for (i, vector) in zip(batch, fresh) { cache.set(keysOf[i], vector) }
            next += batch.count
            embedded[profile] = docs.count - missing.count + next
            // Kept as it goes, so quitting part-way through a large library does not start it over.
            if (next / Self.embedBatch) % 16 == 0, let file = cacheFile(profile) { try? cache.write(to: file, keeping: Set(keysOf)) }
        }
        indexes[profile] = HybridIndex(docs: docs, vectors: keysOf.map { cache.entries[$0] ?? [] })
        if let file = cacheFile(profile) { try? cache.write(to: file, keeping: Set(keysOf)) }
    }

    public func search(profile: String, query: String, limit: Int) async -> SearchOutcome {
        guard let index = indexes[profile] else { return SearchOutcome(hits: [], mode: "keyword") }
        var queryVector: [Float]?
        if index.hasVectors, let embedder { queryVector = await embedder.embed([query])?.first }
        return index.search(query, queryVector: queryVector, limit: limit)
    }

    public func indexStatus(profile: String) async -> (indexed: Int, total: Int) {
        (embedded[profile] ?? 0, totals[profile] ?? 0)
    }
}
