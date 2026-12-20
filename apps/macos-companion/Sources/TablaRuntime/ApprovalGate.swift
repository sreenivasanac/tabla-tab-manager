import Foundation
import TablaCore

/// A change an MCP caller may ask for. Mirrors `McpWriteOpSchema`: existing Spaces only, no way to create one.
public enum McpWriteOp: Sendable, Equatable {
    case moveTabs(tabIds: [String], fromSpaceId: String, toSpaceId: String)
    case renameSpace(spaceId: String, title: String)
    case setSpaceKind(spaceId: String, spaceKind: String)
    case closeTabs(spaceId: String, tabIds: [String])
    case archiveSpace(spaceId: String, archived: Bool)
    case deleteSpace(spaceId: String)

    public struct Invalid: Error, CustomStringConvertible, Sendable {
        public var description: String
    }

    public init(_ json: JSONValue) throws {
        func str(_ key: String) throws -> String {
            guard let v = json[key]?.stringValue, !v.isEmpty else { throw Invalid(description: "\(json["op"]?.stringValue ?? "op") needs \(key)") }
            return v
        }
        func ids() throws -> [String] {
            guard let list = json["tabIds"]?.arrayValue, !list.isEmpty else { throw Invalid(description: "tabIds must name at least one tab") }
            let out = list.compactMap(\.stringValue).filter { !$0.isEmpty }
            guard out.count == list.count else { throw Invalid(description: "tabIds must be strings") }
            return out
        }
        switch json["op"]?.stringValue {
        case "move_tabs": self = .moveTabs(tabIds: try ids(), fromSpaceId: try str("fromSpaceId"), toSpaceId: try str("toSpaceId"))
        case "rename_space":
            let title = try str("title")
            guard title.count <= 200 else { throw Invalid(description: "A space title is at most 200 characters") }
            self = .renameSpace(spaceId: try str("spaceId"), title: title)
        case "set_space_kind":
            let kind = try str("spaceKind")
            guard kind == "work" || kind == "knowledge" else { throw Invalid(description: "spaceKind is work or knowledge") }
            self = .setSpaceKind(spaceId: try str("spaceId"), spaceKind: kind)
        case "close_tabs": self = .closeTabs(spaceId: try str("spaceId"), tabIds: try ids())
        case "archive_space":
            guard let archived = json["archived"]?.boolValue else { throw Invalid(description: "archive_space needs archived") }
            self = .archiveSpace(spaceId: try str("spaceId"), archived: archived)
        case "delete_space": self = .deleteSpace(spaceId: try str("spaceId"))
        case let other: throw Invalid(description: "Unknown op \(other ?? "(none)"). Tabla changes existing spaces only.")
        }
    }

    public var json: JSONValue {
        switch self {
        case .moveTabs(let tabIds, let from, let to): ["op": "move_tabs", "tabIds": .array(tabIds.map { .string($0) }), "fromSpaceId": .string(from), "toSpaceId": .string(to)]
        case .renameSpace(let id, let title): ["op": "rename_space", "spaceId": .string(id), "title": .string(title)]
        case .setSpaceKind(let id, let kind): ["op": "set_space_kind", "spaceId": .string(id), "spaceKind": .string(kind)]
        case .closeTabs(let id, let tabIds): ["op": "close_tabs", "spaceId": .string(id), "tabIds": .array(tabIds.map { .string($0) })]
        case .archiveSpace(let id, let archived): ["op": "archive_space", "spaceId": .string(id), "archived": .bool(archived)]
        case .deleteSpace(let id): ["op": "delete_space", "spaceId": .string(id)]
        }
    }

    public var isDestructive: Bool {
        switch self {
        case .closeTabs, .deleteSpace: true
        case .archiveSpace(_, let archived): archived
        default: false
        }
    }

    public var tabsTouched: Int {
        switch self {
        case .moveTabs(let ids, _, _), .closeTabs(_, let ids): ids.count
        default: 0
        }
    }

    /// The one approval rule for every MCP write: more than 5 tabs, anything destructive, or a restore.
    public static func requiresApproval(_ ops: [McpWriteOp], restore: Bool = false) -> Bool {
        restore || ops.reduce(0) { $0 + $1.tabsTouched } > Tabla.mcpConfirmThresholdTabs || ops.contains(where: \.isDestructive)
    }
}

/// Approvals for MCP changes. A proposal is made when a caller asks for something that needs a
/// person's yes; the person answers in the Mac app; the caller then repeats the call with the
/// proposal id alone. Nothing a caller can send approves a proposal.
public struct ApprovalGate: Sendable {
    public enum State: String, Sendable {
        case awaitingUser = "awaiting_user"
        case approved
        case declined
        case dismissed
        case used = "already_used"
        case stale = "stale_hlc"
    }

    public enum Decision: Sendable { case approve, decline, dismiss }

    public struct Proposal: Sendable, Equatable, Identifiable {
        public var id: String
        public var deviceId: String
        public var profileLabel: String
        public var tool: String
        /// SHA-256 of the canonical JSON of what was asked: the approval is for exactly this.
        public var diffHash: String
        /// The library revision the proposal was made at. A library that has moved on refuses it.
        public var expectedLibraryHlc: String
        /// Monotonic mutation counter captured alongside the revision so older deltas that change records still invalidate approvals.
        public var expectedMutationEpoch: UInt64
        public var summary: [String]
        /// What is sent to the extension once approved.
        public var request: JSONValue
        public var createdAt: Int64
        public var expiresAt: Int64
        public var state: State

        public init(id: String, deviceId: String, profileLabel: String, tool: String, diffHash: String, expectedLibraryHlc: String, expectedMutationEpoch: UInt64 = 0, summary: [String], request: JSONValue, createdAt: Int64, expiresAt: Int64, state: State) {
            self.id = id; self.deviceId = deviceId; self.profileLabel = profileLabel; self.tool = tool; self.diffHash = diffHash; self.expectedLibraryHlc = expectedLibraryHlc; self.expectedMutationEpoch = expectedMutationEpoch
            self.summary = summary; self.request = request; self.createdAt = createdAt; self.expiresAt = expiresAt; self.state = state
        }
    }

    public enum Redeemed: Sendable, Equatable {
        case ok(Proposal)
        /// `status` is one of: unknown_proposal, expired, declined, dismissed, already_used, awaiting_user, stale_hlc.
        case refused(status: String, message: String)
    }

    private var proposals: [String: Proposal] = [:]
    public init() {}

    public func proposal(_ id: String) -> Proposal? { proposals[id] }

    /// Proposals still waiting for an answer and not yet expired.
    public func awaiting(now: Int64) -> [Proposal] {
        proposals.values.filter { $0.state == .awaitingUser && now <= $0.expiresAt }.sorted { $0.createdAt < $1.createdAt }
    }

    public mutating func propose(id: String = UUID().uuidString, deviceId: String, profileLabel: String, tool: String, diffHash: String, expectedLibraryHlc: String, expectedMutationEpoch: UInt64 = 0, summary: [String], request: JSONValue, now: Int64) -> Proposal {
        let proposal = Proposal(id: id, deviceId: deviceId, profileLabel: profileLabel, tool: tool, diffHash: diffHash, expectedLibraryHlc: expectedLibraryHlc, expectedMutationEpoch: expectedMutationEpoch, summary: summary, request: request,
                                createdAt: now, expiresAt: now + Int64(Tabla.mcpProposalTtlMs), state: .awaitingUser)
        proposals[id] = proposal
        // Old, finished proposals are dropped so the table stays small.
        proposals = proposals.filter { now - $0.value.expiresAt < 3_600_000 }
        return proposal
    }

    /// Records the person's answer. Only a proposal that is still waiting and not expired can be answered.
    @discardableResult
    public mutating func resolve(_ id: String, _ decision: Decision, now: Int64) -> Bool {
        guard var p = proposals[id], p.state == .awaitingUser, now <= p.expiresAt else { return false }
        switch decision {
        case .approve: p.state = .approved
        case .decline: p.state = .declined
        case .dismiss: p.state = .dismissed
        }
        proposals[id] = p
        return true
    }

    /// Uses an approved proposal, once. Refused when it was not approved, has expired, was used
    /// before, or the library has changed since it was made.
    public mutating func redeem(_ id: String, currentLibraryHlc: String, currentMutationEpoch: UInt64 = 0, now: Int64) -> Redeemed {
        guard var p = proposals[id] else { return .refused(status: "unknown_proposal", message: "No such proposal. Ask again without a proposal id.") }
        switch p.state {
        case .declined: return .refused(status: "declined", message: "The change was declined in the Tabla Mac app.")
        case .dismissed: return .refused(status: "dismissed", message: "The approval window was closed without an answer. Ask again to show it.")
        case .used: return .refused(status: "already_used", message: "This approval was already used. Ask again for a new one.")
        case .stale: return .refused(status: "stale_hlc", message: "The spaces changed after this was approved. Ask again so the change is reviewed against the current spaces.")
        case .awaitingUser, .approved: break
        }
        if now > p.expiresAt { return .refused(status: "expired", message: "The approval expired after 5 minutes. Ask again.") }
        if p.state == .awaitingUser { return .refused(status: "awaiting_user", message: "Waiting for approval in the Tabla Mac app.") }
        if p.expectedLibraryHlc != currentLibraryHlc || p.expectedMutationEpoch != currentMutationEpoch {
            p.state = .stale
            proposals[id] = p
            return .refused(status: "stale_hlc", message: "The spaces changed after this was approved. Ask again so the change is reviewed against the current spaces.")
        }
        p.state = .used
        proposals[id] = p
        return .ok(p)
    }
}
