import Foundation

/// One entity as it travels: in a bridge delta, in a line of `ops/<deviceId>.jsonl`, in a folder
/// snapshot. Mirrors the plain (not encrypted) form of `SyncItemV1`.
public struct SyncItem: Codable, Sendable, Equatable {
    public var entityType: String
    public var entityId: String
    public var hlc: String
    public var state: Int
    public var encrypted: Bool
    public var payload: JSONValue

    public init(entityType: String, entityId: String, hlc: String, state: Int, encrypted: Bool = false, payload: JSONValue) {
        self.entityType = entityType
        self.entityId = entityId
        self.hlc = hlc
        self.state = state
        self.encrypted = encrypted
        self.payload = payload
    }

    /// The sync item for an entity's raw fields: local-only fields and their clocks are left out,
    /// and a Tabla share link loses its key once more, so neither can reach a file or the wire.
    public init(store: EntityStore, fields: [String: JSONValue]) throws {
        guard let id = fields["id"]?.stringValue, let hlc = fields["hlc"]?.stringValue, HLC.isValid(hlc), let state = fields["state"]?.intValue else {
            throw EntityDecodingError("An entity needs id, hlc and state to be synced")
        }
        let drop = Set(Tabla.localOnlyFields[store] ?? [])
        var payload = fields.filter { !drop.contains($0.key) && !["id", "hlc", "state"].contains($0.key) }
        if let clocks = payload["fieldHlcs"]?.objectValue { payload["fieldHlcs"] = .object(clocks.filter { !drop.contains($0.key) }) }
        for key in ShareKey.textFields {
            if let text = payload[key]?.stringValue { payload[key] = .string(ShareKey.redact(text)) }
        }
        self.init(entityType: store.syncType, entityId: id, hlc: hlc, state: state, payload: ShareKey.clean(.object(payload)))
    }

    /// The entity fields this item describes, or nil when it is encrypted or malformed.
    public func entityFields() -> (store: EntityStore, fields: [String: JSONValue])? {
        guard !encrypted, let store = EntityStore(syncType: entityType), var fields = payload.objectValue, HLC.isValid(hlc), (0...2).contains(state), !entityId.isEmpty else { return nil }
        fields["id"] = .string(entityId)
        fields["hlc"] = .string(hlc)
        fields["state"] = .int(Int64(state))
        return (store, fields)
    }
}

/// A Tabla share link carries its decryption key after `#`. Mirrors `redactShareKey` in `url.ts`.
public enum ShareKey {
    /// Every field of an entity that holds text a person or a page wrote, where a share link could sit.
    public static let textFields = ["url", "title", "description", "strictUrlKey", "looseUrlKey", "favIconUrl"]

    public static func redact(_ raw: String, hosts: [String] = Tabla.shareLinkHosts) -> String {
        guard raw.contains("#") else { return raw }
        var out = raw
        for host in hosts {
            // The host must start where a host can start: "evil-tabla.example" is another site.
            let pattern = "(?<![a-z0-9.-])((?:https?://)?" + NSRegularExpression.escapedPattern(for: host) + "(?::\\d+)?/s/[^\\s#]*)#\\S*"
            guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { continue }
            out = regex.stringByReplacingMatches(in: out, range: NSRange(out.startIndex..., in: out), withTemplate: "$1")
        }
        return out
    }

    public static func isPresent(in raw: String, hosts: [String] = Tabla.shareLinkHosts) -> Bool { redact(raw, hosts: hosts) != raw }
}
