import Foundation
import TablaCore

/// Sends one HTTP request. Injected so tests answer without a network.
public typealias HTTPTransport = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

public enum Transport {
    public static let live: HTTPTransport = { request in
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        let (data, response) = try await URLSession(configuration: configuration).data(for: request)
        guard let http = response as? HTTPURLResponse else { throw AIError.failed("Not an HTTP response") }
        return (data, http)
    }
}

/// TypeSafe Jev (System 1): answers fixed-form questions. Tabla asks it to choose, never to write.
public struct JevClient: Sendable {
    let apiKey: String
    let transport: HTTPTransport

    public init(apiKey: String, transport: @escaping HTTPTransport = Transport.live) {
        self.apiKey = apiKey
        self.transport = transport
    }

    func ask(state: JSONValue, questions: JSONValue) async throws -> [String: JSONValue] {
        var request = URLRequest(url: URL(string: Tabla.jevEndpoint)!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSON.encode(JSONValue.object(["model": .string(Tabla.jevModel), "state": state, "questions": questions]))
        let (data, response) = try await transport(request)
        if response.statusCode == 429 { throw AIError.rateLimited(retryAfterSeconds: 30) }
        // The body of an error is never quoted: it could repeat what was sent.
        guard response.statusCode == 200 else { throw AIError.failed("Jev answered with an error (\(response.statusCode))") }
        guard let answers = (try? JSON.value(from: data))?["answers"]?.objectValue else { throw AIError.failed("Jev answered in a form Tabla could not read") }
        return answers
    }

    public func classify(_ space: AISpace) async throws -> AIClassification {
        let answers = try await ask(
            state: ["workspace_title": .string(space.title), "tabs": .array(space.tabs.prefix(Tabla.aiMaxTabsPerPrompt).map { .string("\(Prompts.clip($0.title, 90)) — \(Prompts.bareUrl($0.url))") })],
            questions: ["kind": ["type": "choice", "instructions": "Is this browser workspace for active work, or a collection kept for reading and reference?",
                                 "criteria": ["work": "Active tasks: tools, tickets, documents being edited, dashboards, communication", "knowledge": "Kept to read or refer to: articles, papers, documentation, reference, bookmarks"]]])
        guard let kind = answers["kind"]?["choice"]?.stringValue, kind == "work" || kind == "knowledge" else { throw AIError.failed("Jev did not choose Work or Knowledge") }
        return .classified(kind: kind, confidence: answers["kind"]?["confidence"]?.doubleValue ?? 0, rationale: "", provider: .jev)
    }

    /// One choice per tab: stay, or one of the shortlisted Spaces. Only answers at or above the accept threshold become moves.
    public func suggestMoves(space: AISpace, tabs: [AITab], shortlist: [AISpace]) async throws -> [AIMove] {
        guard !tabs.isEmpty, !shortlist.isEmpty else { return [] }
        var criteria: [String: JSONValue] = ["stay": .string("It belongs in \"\(space.title)\", where it is now")]
        for (i, s) in shortlist.prefix(Tabla.aiShortlist).enumerated() { criteria[Prompts.letters[i]] = .string("\"\(s.title)\" (pages like: \(s.tabs.prefix(3).map(\.title).joined(separator: "; ")))") }
        var questions: [String: JSONValue] = [:], state: [String: JSONValue] = ["current_workspace": .string(space.title)]
        for (i, tab) in tabs.enumerated() {
            questions["tab_\(i + 1)"] = ["type": "choice", "instructions": .string("Which workspace does the page in `tab_\(i + 1)` belong in?"), "criteria": .object(criteria)]
            state["tab_\(i + 1)"] = .string("\(Prompts.clip(tab.title, 90)) — \(Prompts.bareUrl(tab.url))")
        }
        let answers = try await ask(state: .object(state), questions: .object(questions))
        return tabs.enumerated().compactMap { i, tab in
            guard let choice = answers["tab_\(i + 1)"]?["choice"]?.stringValue, let index = Prompts.letters.firstIndex(of: choice), index < shortlist.count,
                  let confidence = answers["tab_\(i + 1)"]?["confidence"]?.doubleValue, confidence >= Tabla.jevAcceptThreshold else { return nil }
            return AIMove(tabId: tab.id, fromSpaceId: space.id, toSpaceId: shortlist[index].id, rationale: "", confidence: confidence)
        }
    }
}

/// The person's own Anthropic key, as a text model: used only when Apple Intelligence is not there
/// and only for an action someone asked for. No sampling parameters are sent; depth is set by effort.
public struct AnthropicModel: TextModel {
    let apiKey: String
    let model: String
    let transport: HTTPTransport

    public init(apiKey: String, model: String = Tabla.anthropicDefaultModel, transport: @escaping HTTPTransport = Transport.live) {
        self.apiKey = apiKey
        self.model = model
        self.transport = transport
    }

    public var contextSize: Int { get async { 200_000 } }
    public func tokenCount(for text: String) async -> Int { text.utf8.count / 3 + 1 }

    static func shape(_ task: ModelTask) -> String {
        switch task {
        case .name: #"Reply with JSON only: {"title": string}"#
        case .kind: #"Reply with JSON only: {"kind": "work" | "knowledge", "confidence": number from 0 to 1, "rationale": string of at most 12 words}"#
        case .moves: #"Reply with JSON only: {"moves": [{"tab": tab number, "to": workspace letter, "why": string of at most 12 words, "confidence": number from 0 to 1}]}"#
        }
    }

    public func generate(_ task: ModelTask, instructions: String, prompt: String) async throws -> ModelReply {
        var request = URLRequest(url: URL(string: Tabla.anthropicEndpoint)!)
        request.httpMethod = "POST"
        request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
        request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSON.encode(JSONValue.object([
            "model": .string(model), "max_tokens": 4000, "system": .string("\(instructions) \(Self.shape(task))"),
            "messages": [["role": "user", "content": .string(prompt)]], "output_config": ["effort": "low"],
        ]))
        let (data, response) = try await transport(request)
        if response.statusCode == 429 || response.statusCode == 529 { throw TextModelError.rateLimited }
        guard response.statusCode == 200, let body = try? JSON.value(from: data) else { throw TextModelError.other("Anthropic answered with an error (\(response.statusCode))") }
        // A refusal arrives as an ordinary 200: it is checked before any content is read.
        if body["stop_reason"]?.stringValue == "refusal" { throw TextModelError.guardrailViolation }
        let text = (body["content"]?.arrayValue ?? []).filter { $0["type"]?.stringValue == "text" }.compactMap { $0["text"]?.stringValue }.joined()
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end, let json = try? JSON.value(from: Data(text[start...end].utf8)) else {
            throw TextModelError.other("Claude answered in a form Tabla could not read")
        }
        switch task {
        case .name:
            guard let title = json["title"]?.stringValue, !title.isEmpty else { throw TextModelError.other("Claude did not suggest a name") }
            return .name(title)
        case .kind:
            guard let kind = json["kind"]?.stringValue else { throw TextModelError.other("Claude did not choose Work or Knowledge") }
            return .kind(kind: kind, confidence: json["confidence"]?.doubleValue ?? 0.5, rationale: json["rationale"]?.stringValue ?? "")
        case .moves:
            return .moves((json["moves"]?.arrayValue ?? []).compactMap { m in
                guard let tab = m["tab"]?.intValue, let to = m["to"]?.stringValue else { return nil }
                return ModelMove(tab: tab, to: to, why: m["why"]?.stringValue ?? "", confidence: m["confidence"]?.doubleValue ?? 0)
            })
        }
    }
}
