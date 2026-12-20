import Foundation
import TablaCore

/// A tab as the AI sees it: an id to answer with, and the two things it may read.
public struct AITab: Sendable, Equatable {
    public var id: String
    public var title: String
    public var url: String
    public init(id: String, title: String, url: String) {
        self.id = id
        // A Tabla share link loses its key before any model sees it.
        self.title = ShareKey.redact(title)
        self.url = ShareKey.redact(url)
    }
}

public struct AISpace: Sendable, Equatable {
    public var id: String
    public var title: String
    public var tabs: [AITab]
    public init(id: String, title: String, tabs: [AITab]) {
        self.id = id
        self.title = ShareKey.redact(title)
        self.tabs = tabs
    }
}

/// One suggested move of a tab into an existing Space. The AI never proposes a new Space.
public struct AIMove: Sendable, Equatable, Codable {
    public var tabId: String
    public var fromSpaceId: String
    public var toSpaceId: String
    public var rationale: String
    public var confidence: Double
    public init(tabId: String, fromSpaceId: String, toSpaceId: String, rationale: String, confidence: Double) {
        self.tabId = tabId
        self.fromSpaceId = fromSpaceId
        self.toSpaceId = toSpaceId
        self.rationale = rationale
        self.confidence = confidence
    }
}

public enum AIProviderName: String, Sendable, Codable {
    case appleIntelligence = "apple-intelligence"
    case anthropic
    case jev
}

public enum AIClassification: Sendable, Equatable {
    /// `kind` is "work" or "knowledge".
    case classified(kind: String, confidence: Double, rationale: String, provider: AIProviderName)
    /// The model would not look at this Space: "guardrail", "unsupported-language" or "empty".
    /// The Space stays as it is and is not asked about again until its tabs change.
    case skipped(reason: String, provider: AIProviderName)
}

public enum AIMoveMode: String, Sendable {
    /// Only tabs that clearly belong elsewhere.
    case misplaced
    /// Every tab that has a better home among the existing Spaces.
    case reorganize
}

public enum AIError: Error, Sendable, Equatable, CustomStringConvertible {
    /// No provider can do this here (no Apple Intelligence, no key).
    case unavailable(String)
    /// The provider asked to slow down; try again after this many seconds.
    case rateLimited(retryAfterSeconds: Double)
    case failed(String)

    public var description: String {
        switch self {
        case .unavailable(let why): why
        case .rateLimited(let s): "The AI is busy. Try again in \(Int(s.rounded(.up))) seconds."
        case .failed(let why): why
        }
    }
}

public struct SearchDoc: Sendable, Equatable {
    public var id: String
    public var spaceId: String
    public var title: String
    public var url: String
    public var spaceTitle: String
    public init(id: String, spaceId: String, title: String, url: String, spaceTitle: String) {
        self.id = id
        self.spaceId = spaceId
        self.title = title
        self.url = url
        self.spaceTitle = spaceTitle
    }
}

public struct SearchHit: Sendable, Equatable {
    public var id: String
    public var spaceId: String
    public var score: Double
    public init(id: String, spaceId: String, score: Double) {
        self.id = id
        self.spaceId = spaceId
        self.score = score
    }
}

public struct SearchOutcome: Sendable, Equatable {
    public var hits: [SearchHit]
    /// "hybrid" when meaning and keywords were fused; "keyword" when only keywords were available.
    public var mode: String
    public init(hits: [SearchHit], mode: String) {
        self.hits = hits
        self.mode = mode
    }
}

/// Everything the Mac app asks of the AI layer. The app talks to this protocol, so its tests run
/// against a stand-in and never need a model.
public protocol AIProviding: Sendable {
    /// What is usable right now. Must not read a secret's value (that can raise a Keychain prompt).
    func capabilities() async -> BridgeCapabilities
    func suggestSpaceName(_ space: AISpace) async throws -> (title: String, provider: AIProviderName)
    func classify(_ space: AISpace) async throws -> AIClassification
    func suggestMoves(in space: AISpace, candidates: [AISpace], mode: AIMoveMode) async throws -> (moves: [AIMove], provider: AIProviderName)
    /// Replaces the search index of one browser profile.
    func index(profile: String, docs: [SearchDoc]) async
    func search(profile: String, query: String, limit: Int) async -> SearchOutcome
    func indexStatus(profile: String) async -> (indexed: Int, total: Int)
}
