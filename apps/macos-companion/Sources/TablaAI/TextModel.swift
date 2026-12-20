import Foundation
import FoundationModels
import TablaCore

/// What is asked of a text model, and what comes back. Three fixed shapes, so the on-device model
/// can be held to a schema and a stand-in can answer in tests.
public enum ModelTask: Sendable, Equatable {
    case name
    case kind
    case moves
}

public struct ModelMove: Sendable, Equatable {
    /// The number of the tab in the prompt's list, from 1.
    public var tab: Int
    /// The letter of the destination Space in the prompt's list.
    public var to: String
    public var why: String
    public var confidence: Double
    public init(tab: Int, to: String, why: String, confidence: Double) {
        self.tab = tab
        self.to = to
        self.why = why
        self.confidence = confidence
    }
}

public enum ModelReply: Sendable, Equatable {
    case name(String)
    case kind(kind: String, confidence: Double, rationale: String)
    case moves([ModelMove])
}

/// The failures a caller treats differently. Everything else is `.other`.
public enum TextModelError: Error, Sendable, Equatable {
    /// The prompt (plus room for the answer) does not fit the model's context.
    case contextSizeExceeded
    /// The model's safety guardrails declined the content.
    case guardrailViolation
    case unsupportedLanguage
    case rateLimited
    case other(String)
}

/// A model that reads a prompt and answers in one of the fixed shapes.
public protocol TextModel: Sendable {
    /// Tokens the model can hold: instructions, prompt and answer together.
    var contextSize: Int { get async }
    func tokenCount(for text: String) async -> Int
    func generate(_ task: ModelTask, instructions: String, prompt: String) async throws -> ModelReply
}

@Generable
struct NameOutput {
    @Guide(description: "A workspace name of 1 to 4 words, normal capitalisation, no quotes")
    var title: String
}

@Generable
struct KindOutput {
    @Guide(description: "work or knowledge", .anyOf(["work", "knowledge"]))
    var kind: String
    @Guide(description: "How sure you are, from 0 to 1", .range(0...1))
    var confidence: Double
    @Guide(description: "The reason, in at most 12 words")
    var rationale: String
}

@Generable
struct MoveOutput {
    @Guide(description: "The number of the tab in the list")
    var tab: Int
    @Guide(description: "The letter of the workspace to move it to")
    var to: String
    @Guide(description: "The reason, in at most 12 words")
    var why: String
    @Guide(description: "How sure you are, from 0 to 1", .range(0...1))
    var confidence: Double
}

@Generable
struct MovesOutput {
    @Guide(description: "Only the tabs that should move. Empty when every tab is where it belongs.")
    var moves: [MoveOutput]
}

/// Apple Intelligence on this Mac: free, private, and the only model Tabla runs without being asked.
public struct AppleIntelligenceModel: TextModel {
    public init() {}

    /// True when the on-device model can be used right now.
    public static var isAvailable: Bool { SystemLanguageModel.default.availability == .available }

    public var contextSize: Int { get async { SystemLanguageModel.default.contextSize } }

    public func tokenCount(for text: String) async -> Int {
        if #available(macOS 26.4, *), let exact = try? await SystemLanguageModel.default.tokenCount(for: text) { return exact }
        // Before 26.4 there is no counter: assume the worst case of about three characters a token.
        return text.utf8.count / 3 + 1
    }

    public func generate(_ task: ModelTask, instructions: String, prompt: String) async throws -> ModelReply {
        let session = LanguageModelSession(instructions: instructions)
        do {
            switch task {
            case .name:
                return .name(try await session.respond(to: prompt, generating: NameOutput.self).content.title)
            case .kind:
                let out = try await session.respond(to: prompt, generating: KindOutput.self).content
                return .kind(kind: out.kind, confidence: out.confidence, rationale: out.rationale)
            case .moves:
                let out = try await session.respond(to: prompt, generating: MovesOutput.self).content
                return .moves(out.moves.map { ModelMove(tab: $0.tab, to: $0.to, why: $0.why, confidence: $0.confidence) })
            }
        } catch {
            throw Self.map(error)
        }
    }

    /// macOS 26 reports failures as `LanguageModelSession.GenerationError`; macOS 27 as `LanguageModelError`.
    static func map(_ error: any Error) -> TextModelError {
        if #available(macOS 27.0, *), let modern = error as? LanguageModelError {
            switch modern {
            case .contextSizeExceeded: return .contextSizeExceeded
            case .guardrailViolation, .refusal: return .guardrailViolation
            case .unsupportedLanguageOrLocale: return .unsupportedLanguage
            case .rateLimited: return .rateLimited
            default: return .other(modern.localizedDescription)
            }
        }
        if let legacy = error as? LanguageModelSession.GenerationError {
            switch legacy {
            case .exceededContextWindowSize: return .contextSizeExceeded
            case .guardrailViolation, .refusal: return .guardrailViolation
            case .unsupportedLanguageOrLocale: return .unsupportedLanguage
            case .rateLimited: return .rateLimited
            default: return .other(legacy.localizedDescription)
            }
        }
        return .other(error.localizedDescription)
    }
}
