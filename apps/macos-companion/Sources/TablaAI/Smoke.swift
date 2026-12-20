import Foundation
import TablaCore

/// `TablaCompanion --smoke-ai`: runs the real on-device model on synthetic tabs and reports what it
/// said. With `--live-jev`, also makes one tiny paid Jev request, stopping before the spend cap.
public enum SmokeAI {
    /// What one Jev System-1 question costs at most, for the cap. A stated ceiling, not a measurement.
    static let jevCostPerQuestionUsd = 0.001

    static let topics: [(String, [String])] = [
        ("Distributed systems", ["Lamport timestamps", "Hybrid logical clocks paper", "Raft consensus explained", "CRDT survey", "Vector clocks tutorial", "Paxos made simple", "Spanner TrueTime", "Dynamo paper", "Gossip protocols", "Byzantine fault tolerance"]),
        ("Baking", ["Sourdough starter guide", "Baguette shaping", "Rye bread hydration", "Croissant lamination", "Focaccia recipe", "Bread flour protein", "Dutch oven baking", "Brioche dough", "Autolyse explained", "Scoring patterns"]),
        ("Travel planning", ["Lisbon three day itinerary", "Train times Porto", "Hotel booking Alfama", "Travel insurance compare", "Packing list carry-on", "Airport transfer options", "Visa requirements", "Currency exchange rates", "Sintra day trip", "Restaurant reservations Lisbon"]),
    ]

    static func syntheticSpace(tabs count: Int) -> AISpace {
        var tabs: [AITab] = []
        for i in 0..<count {
            let (topic, titles) = topics[i % topics.count]
            let title = titles[(i / topics.count) % titles.count]
            tabs.append(AITab(id: "t\(i)", title: "\(title) \(i / 30 + 1)", url: "https://\(topic.lowercased().replacing(" ", with: "-")).example.com/\(i)"))
        }
        return AISpace(id: "mixed", title: "Unsorted", tabs: tabs)
    }

    /// Returns 0 when every step ran. `print` receives each line; no key is ever in one.
    public static func run(liveJev: Bool, environment: [String: String] = ProcessInfo.processInfo.environment, print: @Sendable (String) -> Void) async -> Int32 {
        var failures = 0
        print("Apple Intelligence available: \(AppleIntelligenceModel.isAvailable)")
        if AppleIntelligenceModel.isAvailable {
            let model = AppleIntelligenceModel()
            let engine = AIEngine(local: model, embedder: NLContextualEmbedder())
            let space = syntheticSpace(tabs: 60)
            let candidates = topics.map { topic in AISpace(id: topic.0, title: topic.0, tabs: topic.1.prefix(4).enumerated().map { AITab(id: "\(topic.0)-\($0.offset)", title: $0.element, url: "https://example.com/\($0.offset)") }) }
            print("Context size: \(await model.contextSize) tokens; a 60-tab Space is fitted before it is sent.")
            let clock = ContinuousClock()
            func step(_ name: String, _ work: () async throws -> String) async {
                let start = clock.now
                do { print("\(name): \(try await work()) [\(start.duration(to: clock.now).formatted(.units(allowed: [.seconds, .milliseconds])))] $0.00") } catch { failures += 1; print("\(name): FAILED \(error)") }
            }
            await step("Name a 60-tab Space") { "\"\(try await engine.suggestSpaceName(space).title)\"" }
            await step("Classify a 60-tab Space") {
                switch try await engine.classify(AISpace(id: "papers", title: "Papers", tabs: space.tabs.filter { $0.url.contains("distributed") })) {
                case .classified(let kind, let confidence, let rationale, _): "\(kind) (\(String(format: "%.2f", confidence))) — \(rationale)"
                case .skipped(let reason, _): "skipped: \(reason)"
                }
            }
            await step("Reorganize a 60-tab Space into 3 existing Spaces") {
                let result = try await engine.suggestMoves(in: space, candidates: candidates, mode: .reorganize)
                let byTarget = Dictionary(grouping: result.moves, by: \.toSpaceId).mapValues(\.count)
                return "\(result.moves.count) moves proposed \(byTarget.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)" }.joined(separator: ", "))"
            }
            let docs = space.tabs.map { SearchDoc(id: $0.id, spaceId: "mixed", title: $0.title, url: $0.url, spaceTitle: "Unsorted") }
            await engine.index(profile: "smoke", docs: docs)
            let found = await engine.search(profile: "smoke", query: "distributed clock ordering", limit: 3)
            print("Search \"distributed clock ordering\" (\(found.mode)): \(found.hits.compactMap { hit in docs.first { $0.id == hit.id }?.title }.joined(separator: " | "))")
        } else {
            print("Skipped the on-device steps: Apple Intelligence is not available on this Mac.")
        }
        guard liveJev else { return failures == 0 ? 0 : 1 }
        guard let key = environment["JEV_API_KEY"], !key.isEmpty else { print("Jev: JEV_API_KEY is not set; skipped."); return 1 }
        // Three synthetic tabs, three questions, plus one classification: well under the cap. Checked before sending.
        let questions = 4
        let worstCase = Double(questions) * jevCostPerQuestionUsd
        guard worstCase < Tabla.jevSmokeBudgetUsd else { print("Jev: this run could cost $\(worstCase), over the $\(Tabla.jevSmokeBudgetUsd) cap; not sent."); return 1 }
        let jev = JevClient(apiKey: key)
        let space = AISpace(id: "smoke", title: "Unsorted", tabs: [AITab(id: "a", title: "Lamport timestamps", url: "https://papers.example.org/lamport"), AITab(id: "b", title: "Sourdough starter guide", url: "https://bread.example.com/starter"), AITab(id: "c", title: "Lisbon itinerary", url: "https://travel.example.com/lisbon")])
        let shortlist = topics.map { AISpace(id: $0.0, title: $0.0, tabs: $0.1.prefix(3).enumerated().map { AITab(id: "x\($0.offset)", title: $0.element, url: "https://example.com") }) }
        do {
            let kind = try await jev.classify(AISpace(id: "p", title: "Papers", tabs: [space.tabs[0]]))
            let moves = try await jev.suggestMoves(space: space, tabs: space.tabs, shortlist: shortlist)
            print("Jev live (\(Tabla.jevModel)): classify -> \(kind); moves -> \(moves.map { "\($0.tabId)→\($0.toSpaceId) \(String(format: "%.2f", $0.confidence))" }.joined(separator: ", ")); at most $\(String(format: "%.3f", worstCase)) of a $\(Tabla.jevSmokeBudgetUsd) cap")
        } catch {
            failures += 1
            print("Jev live: FAILED \(error)")
        }
        return failures == 0 ? 0 : 1
    }
}
