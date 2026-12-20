import Foundation

/// `KoshaCaptureEnvelopeV1`: what the extension POSTs to a Kosha server's `/api/captures`. The Mac
/// app never sends one (the extension alone mirrors to Kosha); the type is here so both languages
/// are held to the same golden fixture.
public struct KoshaCaptureEnvelope: Codable, Sendable, Equatable {
    public struct Meta: Codable, Sendable, Equatable {
        public var captured_at: String
        public var client: String
        public var schema_version: Int
    }
    public struct Item: Codable, Sendable, Equatable {
        public var tabId: String
        public var url: String
        public var strictUrlKey: String
        public var title: String
        public var description: String?
        public var capturedAt: String
    }
    public struct Payload: Codable, Sendable, Equatable {
        public var spaceId: String
        public var spaceTitle: String
        public var spaceColor: String
        public var spaceKindSource: String
        public var items: [Item]
    }
    public var source: String
    public var kind: String
    public var meta: Meta
    public var payload: Payload

    public static let kinds: Set<String> = ["space_upsert", "space_archive_items", "space_archive"]

    /// The same refusals the TypeScript schema makes: wrong source or kind, or a share key anywhere.
    public func validate() throws {
        guard source == "tabla" else { throw EntityDecodingError("A Tabla capture has source tabla") }
        guard Self.kinds.contains(kind) else { throw EntityDecodingError("Unknown capture kind \(kind)") }
        guard meta.schema_version == Tabla.schemaVersion else { throw EntityDecodingError("Unknown schema version") }
        guard ["user", "ai"].contains(payload.spaceKindSource) else { throw EntityDecodingError("spaceKindSource is user or ai") }
        let texts = [payload.spaceTitle] + payload.items.flatMap { [$0.url, $0.strictUrlKey, $0.title, $0.description ?? ""] }
        guard !texts.contains(where: { ShareKey.isPresent(in: $0) }) else { throw EntityDecodingError("A share link must not carry its key") }
    }
}

/// `ThemeSchemaV1`. Unknown fields are kept at every level, as in the TypeScript schema.
public struct Theme: Codable, Sendable, Equatable {
    public static let roles = ["sidebar", "canvas", "surface", "surfaceRaised", "text", "textMuted", "border", "accent"]
    public static let fonts = ["Inter", "IBM Plex Sans", "System UI", "JetBrains Mono"]

    public var raw: [String: JSONValue]

    public var id: String { raw["id"]?.stringValue ?? "" }
    public var name: String { raw["name"]?.stringValue ?? "" }

    public init(from decoder: Decoder) throws {
        raw = try [String: JSONValue](from: decoder)
        try validate()
    }

    public func encode(to encoder: Encoder) throws { try raw.encode(to: encoder) }

    /// `#rrggbb`, `#rrggbbaa` or `oklch(l c h)`: the only colour forms a theme may carry.
    static func isColor(_ value: JSONValue?) -> Bool {
        guard let text = value?.stringValue else { return false }
        // A regex literal is built where it is used: a stored one is not Sendable.
        return text.wholeMatch(of: /#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|oklch\(\s*(\d+\.?\d*|\.\d+)%?\s+(\d+\.?\d*|\.\d+)\s+(\d+\.?\d*|\.\d+)(deg)?(\s*\/\s*(\d+\.?\d*|\.\d+)%?)?\s*\)/) != nil
    }

    func validate() throws {
        guard raw["schemaVersion"]?.intValue == Tabla.schemaVersion else { throw EntityDecodingError("Unknown theme schema version") }
        guard let id = raw["id"]?.stringValue, (1...64).contains(id.count), let name = raw["name"]?.stringValue, (1...64).contains(name.count) else { throw EntityDecodingError("A theme needs an id and a name") }
        guard let font = raw["fontFamily"]?.stringValue, Self.fonts.contains(font) else { throw EntityDecodingError("Unknown theme font") }
        guard let size = raw["fontSizePx"]?.intValue, (12...18).contains(size) else { throw EntityDecodingError("Theme font size is 12 to 18") }
        guard let density = raw["density"]?.stringValue, ["compact", "comfortable"].contains(density) else { throw EntityDecodingError("Theme density is compact or comfortable") }
        for mode in ["dark", "light"] {
            guard let variant = raw["variants"]?[mode]?.objectValue else { throw EntityDecodingError("A theme needs a \(mode) variant") }
            for role in Self.roles where !Self.isColor(variant[role]) { throw EntityDecodingError("\(mode).\(role) is not a colour") }
            if let ink = variant["accentInk"], !Self.isColor(ink) { throw EntityDecodingError("\(mode).accentInk is not a colour") }
            if let palette = variant["spaceColors"]?.objectValue {
                for name in ["red", "purple", "orange", "green", "magenta", "teal", "blue", "neutral"] where !Self.isColor(palette[name]) { throw EntityDecodingError("\(mode).spaceColors.\(name) is not a colour") }
            }
        }
    }
}

/// `BackupV1`: a backup file. The entity lists are typed; anything else in the file is kept.
public struct BackupFile: Codable, Sendable, Equatable {
    public var schemaVersion: Int
    public var app: String
    public var exportedAt: Double
    public var deviceId8: String
    public var profileLabel: String
    public var spaceGroups: [SpaceGroup]
    public var spaces: [JSONValue]
    public var tabs: [JSONValue]
    public var tabGroups: [TabGroupRecord]

    /// Keys that must never appear at the top level of a backup file.
    public static let excludedKeys = ["deviceId", "windowBindings", "vaultWindowId", "vaultTabs", "wal", "syncCursors", "pushedHlcByBackend"]

    public func validate() throws {
        guard schemaVersion == Tabla.schemaVersion, app == "tabla" else { throw EntityDecodingError("Not a Tabla backup this build can read") }
    }
}

// MARK: - Phase 3: the sync server's envelopes, the encrypted payload and the share bundle

/// `EncryptedPayloadV1`: what a sync item or a share holds when it was encrypted before it left a
/// device. `kdf` is `none` for a share, whose random key travels in the link and never to a server.
public struct EncryptedPayload: Codable, Sendable, Equatable {
    public static let kdfs: Set<String> = ["PBKDF2-SHA256", "none"]

    public var v: Int
    public var alg: String
    public var kdf: String
    public var saltB64: String
    public var ivB64: String
    /// `<entityType>:<entityId>:<hlc>:<state>` for a sync item, `tabla-share:v1:<shareId>` for a share.
    public var aad: String
    public var ctB64: String

    public func validate() throws {
        guard v == 1, alg == "AES-256-GCM", Self.kdfs.contains(kdf) else { throw EntityDecodingError("Unknown encrypted payload version, cipher or key derivation") }
    }
}

/// `ShareBundleV1`: one shared Space as the recipient's browser sees it once decrypted. Unknown
/// fields are kept at every level, as in the TypeScript schema.
public struct ShareBundle: Codable, Sendable, Equatable {
    /// `SPACE_COLORS` in `constants.ts`.
    public static let colors: Set<String> = ["red", "purple", "orange", "green", "magenta", "teal", "blue", "neutral"]

    public var raw: [String: JSONValue]

    public var shareId: String { raw["shareId"]?.stringValue ?? "" }
    public var title: String { raw["title"]?.stringValue ?? "" }

    public init(from decoder: Decoder) throws {
        raw = try [String: JSONValue](from: decoder)
        guard raw["schemaVersion"]?.intValue == Tabla.schemaVersion else { throw EntityDecodingError("Unknown share schema version") }
        guard raw["shareId"]?.stringValue != nil, raw["title"]?.stringValue != nil, raw["createdAt"]?.doubleValue != nil, let spaces = raw["spaces"]?.arrayValue else { throw EntityDecodingError("A share needs shareId, title, createdAt and spaces") }
        if let desc = raw["description"], desc.stringValue == nil { throw EntityDecodingError("Share description must be a string") }
        if let exp = raw["expiresAt"], exp.doubleValue == nil { throw EntityDecodingError("Share expiresAt must be a number") }
        for space in spaces {
            guard space["title"]?.stringValue != nil, let color = space["color"]?.stringValue, ShareBundle.colors.contains(color), let tabs = space["tabs"]?.arrayValue else { throw EntityDecodingError("A shared space needs a title, a colour and tabs") }
            guard tabs.allSatisfy({ $0["title"]?.stringValue != nil && $0["url"]?.stringValue != nil }) else { throw EntityDecodingError("A shared tab needs a title and an address") }
        }
    }

    public func encode(to encoder: Encoder) throws { try raw.encode(to: encoder) }
}

/// `SyncEnvelopeV1`: a push, its answer, or the answer to a pull. Bodies keep unknown fields; an
/// item marked encrypted must carry a supported `EncryptedPayload`.
public struct SyncEnvelope: Codable, Sendable, Equatable {
    public static let kinds: Set<String> = ["push", "pushResponse", "pullResponse"]

    public var kind: String
    public var body: [String: JSONValue]

    /// The items a push or a pull answer carries.
    public var items: [SyncItem] { get throws { try JSON.decode([SyncItem].self, from: JSON.encode(body["items"] ?? .array([]))) } }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decode(String.self, forKey: .kind)
        body = try container.decode([String: JSONValue].self, forKey: .body)
        try validate()
    }

    private static let rejectionCodes: Set<String> = ["invalid", "too_large", "schema", "conflict"]

    private static func validateItem(_ item: SyncItem) throws {
        guard EntityStore(syncType: item.entityType) != nil, HLC.isValid(item.hlc), (0...2).contains(item.state) else { throw EntityDecodingError("Malformed sync item") }
        if item.encrypted { try JSON.decode(EncryptedPayload.self, from: JSON.encode(item.payload)).validate() } else if item.payload.objectValue == nil { throw EntityDecodingError("A plain sync item carries an object") }
    }

    public func validate() throws {
        guard Self.kinds.contains(kind) else { throw EntityDecodingError("Unknown sync envelope kind \(kind)") }
        switch kind {
        case "push":
            guard body["schemaVersion"]?.intValue == Tabla.schemaVersion else { throw EntityDecodingError("Unknown sync schema version") }
            guard body["deviceId"]?.stringValue != nil, body["batchId"]?.stringValue != nil else { throw EntityDecodingError("A sync push needs deviceId and batchId") }
            if let cursor = body["baseServerCursor"], cursor.stringValue == nil { throw EntityDecodingError("baseServerCursor must be a string") }
            guard let rawItems = body["items"]?.arrayValue else { throw EntityDecodingError("A sync push needs an items array") }
            for item in try JSON.decode([SyncItem].self, from: JSON.encode(JSONValue.array(rawItems))) { try Self.validateItem(item) }
        case "pullResponse":
            guard body["schemaVersion"]?.intValue == Tabla.schemaVersion else { throw EntityDecodingError("Unknown sync schema version") }
            guard body["serverCursor"]?.stringValue != nil, body["hasMore"]?.boolValue != nil, body["isEmptyStore"]?.boolValue != nil else { throw EntityDecodingError("A pull response needs serverCursor, hasMore and isEmptyStore") }
            if let storeId = body["storeId"], storeId.stringValue == nil { throw EntityDecodingError("storeId must be a string") }
            guard let rawItems = body["items"]?.arrayValue else { throw EntityDecodingError("A pull response needs an items array") }
            for item in try JSON.decode([SyncItem].self, from: JSON.encode(JSONValue.array(rawItems))) { try Self.validateItem(item) }
        case "pushResponse":
            guard body["accepted"]?.intValue != nil, body["serverCursor"]?.stringValue != nil,
                  let rejected = body["rejected"]?.arrayValue,
                  let conflicts = body["conflicts"]?.arrayValue
            else { throw EntityDecodingError("A push response needs accepted, serverCursor, rejected and conflicts") }
            for entry in rejected {
                guard let obj = entry.objectValue,
                      obj["entityType"]?.stringValue != nil,
                      obj["entityId"]?.stringValue != nil,
                      let hlc = obj["hlc"]?.stringValue, HLC.isValid(hlc),
                      let code = obj["code"]?.stringValue, Self.rejectionCodes.contains(code),
                      obj["message"]?.stringValue != nil
                else { throw EntityDecodingError("Malformed rejected entry in push response") }
            }
            for entry in conflicts {
                guard let obj = entry.objectValue,
                      obj["entityType"]?.stringValue != nil,
                      obj["entityId"]?.stringValue != nil,
                      let rawServerItem = obj["serverItem"]
                else { throw EntityDecodingError("Malformed conflict entry in push response") }
                try Self.validateItem(JSON.decode(SyncItem.self, from: JSON.encode(rawServerItem)))
            }
        default:
            throw EntityDecodingError("Unknown sync envelope kind \(kind)")
        }
    }
}
