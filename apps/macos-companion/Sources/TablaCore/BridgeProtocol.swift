import Foundation

/// What the Mac app can do for a browser profile, sent in its `hello`.
public struct BridgeCapabilities: Codable, Sendable, Equatable {
    public var foundationModels: Bool
    public var localEmbeddings: Bool
    public var jevConfigured: Bool
    public var byoLlmConfigured: Bool
    public var icloudAvailable: Bool

    public init(foundationModels: Bool = false, localEmbeddings: Bool = false, jevConfigured: Bool = false, byoLlmConfigured: Bool = false, icloudAvailable: Bool = false) {
        self.foundationModels = foundationModels
        self.localEmbeddings = localEmbeddings
        self.jevConfigured = jevConfigured
        self.byoLlmConfigured = byoLlmConfigured
        self.icloudAvailable = icloudAvailable
    }
}

public enum BridgeRole: String, Codable, Sendable { case `extension`, companion, mcp }

public enum BridgeErrorCode: String, Codable, Sendable {
    case frameTooLarge = "ERR_FRAME_TOO_LARGE"
    case schemaVersion = "ERR_SCHEMA_VERSION"
    case unavailable = "ERR_UNAVAILABLE"
    case timeout = "ERR_TIMEOUT"
    case badRequest = "ERR_BAD_REQUEST"
    case aiUnavailable = "ERR_AI_UNAVAILABLE"
    case `internal` = "ERR_INTERNAL"
}

/// One frame between the extension, `tabla-bridge`, `tabla-mcp` and the Mac app. Mirrors
/// `NativeBridgeMessageV1` in `packages/shared-schema/src/contracts.ts`; both are checked against
/// `tests/fixtures/golden-bridge.json`.
public enum BridgeMessage: Sendable, Equatable {
    case hello(Hello)
    case chunkBegin(transferId: String, messageType: String, totalBytes: Int, totalChunks: Int, sha256: String)
    case chunkData(transferId: String, index: Int, dataB64: String)
    case chunkCommit(transferId: String)
    case chunkAck(transferId: String)
    case chunkError(transferId: String, code: String, message: String)
    case error(id: String, code: BridgeErrorCode, message: String)
    /// Sent by `tabla-bridge` itself when its link to the Mac app comes up or goes down.
    case bridgeStatus(companion: String)
    /// A request (`type` names it) or the answer to one (`type` is "reply"; `id` names the request).
    case domain(type: String, id: String, payload: JSONValue)

    public struct Hello: Sendable, Equatable {
        public var role: BridgeRole?
        public var schemaVersion: Int?
        public var deviceId: String
        public var profileLabel: String
        public var capabilities: BridgeCapabilities
        public var version: String?

        public init(role: BridgeRole?, deviceId: String, profileLabel: String, capabilities: BridgeCapabilities = .init(), version: String? = nil, schemaVersion: Int? = Tabla.schemaVersion) {
            self.role = role
            self.schemaVersion = schemaVersion
            self.deviceId = deviceId
            self.profileLabel = profileLabel
            self.capabilities = capabilities
            self.version = version
        }
    }

    /// Request types either side may send. "reply" answers any of them.
    public static let domainTypes: Set<String> = [
        "library.syncSnapshot", "library.delta", "ai.suggestSpaceName", "ai.suggestMoves", "ai.classifySpace", "ai.reorganize", "search.semantic",
        "backup.write", "status.get", "folderSync.configure", "mcp.response", "library.remoteDelta", "mcp.request", "theme.get", "theme.set", "reply",
        // Spoken only between `tabla-mcp` and the Mac app, never to the browser.
        "mcp.call",
    ]

    public var type: String {
        switch self {
        case .hello: "hello"
        case .chunkBegin: "chunk.begin"
        case .chunkData: "chunk.data"
        case .chunkCommit: "chunk.commit"
        case .chunkAck: "chunk.ack"
        case .chunkError: "chunk.error"
        case .error: "error"
        case .bridgeStatus: "bridge.status"
        case .domain(let type, _, _): type
        }
    }

    public static func reply(id: String, _ payload: JSONValue) -> BridgeMessage { .domain(type: "reply", id: id, payload: payload) }
}

public struct BridgeDecodingError: Error, CustomStringConvertible, Sendable {
    public var code: BridgeErrorCode
    public var description: String
    public init(_ code: BridgeErrorCode, _ description: String) {
        self.code = code
        self.description = description
    }
}

extension BridgeMessage: Codable {
    public init(from decoder: Decoder) throws {
        let raw = try JSONValue(from: decoder)
        guard let o = raw.objectValue, let type = o["type"]?.stringValue else { throw BridgeDecodingError(.badRequest, "A bridge message needs a type") }
        func str(_ key: String) throws -> String {
            guard let v = o[key]?.stringValue else { throw BridgeDecodingError(.badRequest, "\(type) needs \(key)") }
            return v
        }
        func int(_ key: String) throws -> Int {
            guard let v = o[key]?.intValue else { throw BridgeDecodingError(.badRequest, "\(type) needs \(key)") }
            return v
        }
        switch type {
        case "hello":
            guard o["protocolVersion"]?.intValue == Tabla.bridgeProtocolVersion else { throw BridgeDecodingError(.schemaVersion, "This Tabla speaks bridge protocol \(Tabla.bridgeProtocolVersion)") }
            if let v = o["schemaVersion"], v.intValue != Tabla.schemaVersion { throw BridgeDecodingError(.schemaVersion, "This Tabla reads schema version \(Tabla.schemaVersion)") }
            let caps = try JSON.decode(BridgeCapabilities.self, from: JSON.encode(o["capabilities"] ?? .null))
            var role: BridgeRole?
            if let r = o["role"]?.stringValue {
                guard let parsed = BridgeRole(rawValue: r) else { throw BridgeDecodingError(.badRequest, "Unknown role \(r)") }
                role = parsed
            }
            self = .hello(Hello(role: role, deviceId: try str("deviceId"), profileLabel: try str("profileLabel"), capabilities: caps, version: o["version"]?.stringValue, schemaVersion: o["schemaVersion"]?.intValue))
        case "chunk.begin":
            self = .chunkBegin(transferId: try str("transferId"), messageType: try str("messageType"), totalBytes: try int("totalBytes"), totalChunks: try int("totalChunks"), sha256: try str("sha256"))
        case "chunk.data": self = .chunkData(transferId: try str("transferId"), index: try int("index"), dataB64: try str("dataB64"))
        case "chunk.commit": self = .chunkCommit(transferId: try str("transferId"))
        case "chunk.ack": self = .chunkAck(transferId: try str("transferId"))
        case "chunk.error": self = .chunkError(transferId: try str("transferId"), code: try str("code"), message: try str("message"))
        case "error":
            guard let code = BridgeErrorCode(rawValue: try str("code")) else { throw BridgeDecodingError(.badRequest, "Unknown error code") }
            self = .error(id: try str("id"), code: code, message: try str("message"))
        case "bridge.status":
            let companion = try str("companion")
            guard companion == "connected" || companion == "absent" else { throw BridgeDecodingError(.badRequest, "bridge.status is connected or absent") }
            self = .bridgeStatus(companion: companion)
        default:
            guard BridgeMessage.domainTypes.contains(type) else { throw BridgeDecodingError(.badRequest, "Unknown message type \(type)") }
            guard let payload = o["payload"], payload.objectValue != nil else { throw BridgeDecodingError(.badRequest, "\(type) needs a payload") }
            // A payload from a newer major schema version is refused, not guessed at.
            if let v = payload["schemaVersion"], v.intValue != Tabla.schemaVersion { throw BridgeDecodingError(.schemaVersion, "This Tabla reads schema version \(Tabla.schemaVersion)") }
            self = .domain(type: type, id: try str("id"), payload: payload)
        }
    }

    public var json: JSONValue {
        switch self {
        case .hello(let h):
            var o: [String: JSONValue] = [
                "protocolVersion": .int(Int64(Tabla.bridgeProtocolVersion)), "type": "hello", "deviceId": .string(h.deviceId), "profileLabel": .string(h.profileLabel),
                "capabilities": [
                    "foundationModels": .bool(h.capabilities.foundationModels), "localEmbeddings": .bool(h.capabilities.localEmbeddings), "jevConfigured": .bool(h.capabilities.jevConfigured),
                    "byoLlmConfigured": .bool(h.capabilities.byoLlmConfigured), "icloudAvailable": .bool(h.capabilities.icloudAvailable),
                ],
            ]
            if let role = h.role { o["role"] = .string(role.rawValue) }
            if let v = h.schemaVersion { o["schemaVersion"] = .int(Int64(v)) }
            if let v = h.version { o["version"] = .string(v) }
            return .object(o)
        case .chunkBegin(let id, let messageType, let totalBytes, let totalChunks, let sha):
            return ["type": "chunk.begin", "transferId": .string(id), "messageType": .string(messageType), "totalBytes": .int(Int64(totalBytes)), "totalChunks": .int(Int64(totalChunks)), "sha256": .string(sha)]
        case .chunkData(let id, let index, let data): return ["type": "chunk.data", "transferId": .string(id), "index": .int(Int64(index)), "dataB64": .string(data)]
        case .chunkCommit(let id): return ["type": "chunk.commit", "transferId": .string(id)]
        case .chunkAck(let id): return ["type": "chunk.ack", "transferId": .string(id)]
        case .chunkError(let id, let code, let message): return ["type": "chunk.error", "transferId": .string(id), "code": .string(code), "message": .string(message)]
        case .error(let id, let code, let message): return ["type": "error", "id": .string(id), "code": .string(code.rawValue), "message": .string(message)]
        case .bridgeStatus(let companion): return ["type": "bridge.status", "companion": .string(companion)]
        case .domain(let type, let id, let payload): return ["type": .string(type), "id": .string(id), "payload": payload]
        }
    }

    public func encode(to encoder: Encoder) throws { try json.encode(to: encoder) }

    public func data() throws -> Data { try JSON.encode(json) }
    public static func parse(_ data: Data) throws -> BridgeMessage { try JSON.decode(BridgeMessage.self, from: data) }
}
