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
