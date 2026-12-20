import Foundation

/// One browser profile's library as the Mac app holds it: the four entity stores as raw fields, so
/// nothing a newer extension wrote is lost. Value type; the owner decides where it lives.
public struct Library: Sendable, Equatable {
    public var deviceId: String
    public var profileLabel: String
    public var libraryHlc: String
    public private(set) var entities: [EntityStore: [String: [String: JSONValue]]] = [:]

    public init(deviceId: String, profileLabel: String, libraryHlc: String = "") {
        self.deviceId = deviceId
        self.profileLabel = profileLabel
        self.libraryHlc = libraryHlc
        for store in EntityStore.allCases { entities[store] = [:] }
    }

    public var deviceId8: String { String(deviceId.suffix(8)).lowercased() }

    public func all(_ store: EntityStore) -> [[String: JSONValue]] { Array((entities[store] ?? [:]).values) }
    public func get(_ store: EntityStore, _ id: String) -> [String: JSONValue]? { entities[store]?[id] }

    /// Replaces the library with a full snapshot (a `BackupV1` payload from the extension).
    public mutating func replace(withBackup backup: JSONValue, libraryHlc: String) {
        for store in EntityStore.allCases {
            var rows: [String: [String: JSONValue]] = [:]
            for row in backup[store.rawValue]?.arrayValue ?? [] {
                if let fields = row.objectValue, let id = fields["id"]?.stringValue { rows[id] = fields }
            }
            entities[store] = rows
        }
        self.libraryHlc = libraryHlc
    }

    /// Merges sync items in, field by field. Returns the items that changed something here, as they are now.
    @discardableResult
    public mutating func apply(_ items: [SyncItem]) -> [SyncItem] {
        var changed: [SyncItem] = []
        for item in items {
            guard let (store, incoming) = item.entityFields() else { continue }
            let id = item.entityId
            let merged: [String: JSONValue]
            if let local = entities[store]?[id] {
                merged = Merge.entity(local: local, incoming: incoming)
                if merged == local { continue }
            } else {
                merged = incoming
            }
            entities[store, default: [:]][id] = merged
            if HLC.compare(item.hlc, libraryHlc.isEmpty ? nil : libraryHlc) > 0 { libraryHlc = item.hlc }
            if let out = try? SyncItem(store: store, fields: merged) { changed.append(out) }
        }
        return changed
    }

    /// Every entity as a sync item (a folder snapshot).
    public func syncItems() -> [SyncItem] {
        EntityStore.allCases.flatMap { store in (entities[store] ?? [:]).values.compactMap { try? SyncItem(store: store, fields: $0) } }
            .sorted { ($0.entityType, $0.entityId) < ($1.entityType, $1.entityId) }
    }

    /// The library as a `BackupV1` file body.
    public func backup(exportedAt: Int64) -> JSONValue {
        func rows(_ store: EntityStore) -> JSONValue {
            let drop = Set(Tabla.localOnlyFields[store] ?? [])
            let list = (entities[store] ?? [:]).values.sorted { ($0["id"]?.stringValue ?? "") < ($1["id"]?.stringValue ?? "") }
            return .array(list.map { fields in
                var out = fields.filter { !drop.contains($0.key) }
                if let clocks = out["fieldHlcs"]?.objectValue { out["fieldHlcs"] = .object(clocks.filter { !drop.contains($0.key) }) }
                // A share link's key is cut here as well, whatever the record held: a backup file never carries one.
                for key in ["url", "title", "strictUrlKey", "looseUrlKey", "favIconUrl"] {
                    if let text = out[key]?.stringValue { out[key] = .string(ShareKey.redact(text)) }
                }
                return .object(out)
            })
        }
        return [
            "schemaVersion": .int(Int64(Tabla.schemaVersion)), "app": "tabla", "exportedAt": .int(exportedAt), "deviceId8": .string(deviceId8), "profileLabel": .string(profileLabel),
            "spaceGroups": rows(.spaceGroups), "spaces": rows(.spaces), "tabs": rows(.tabs), "tabGroups": rows(.tabGroups),
        ]
    }

    // Typed views, for the parts of the Mac app that read rather than relay.

    /// Spaces that are not deleted.
    public func spaces(includeArchived: Bool = true) -> [Space] {
        all(.spaces).compactMap { try? Space(fields: withLocalDefaults(.spaces, $0)) }
            .filter { $0.state == 0 || (includeArchived && $0.state == 1) }
            .sorted { ($0.order, $0.id) < ($1.order, $1.id) }
    }

    /// Live tabs of a Space, in display order.
    public func tabs(of spaceId: String) -> [TabRecord] {
        all(.tabs).filter { $0["spaceId"]?.stringValue == spaceId && $0["state"]?.intValue == 0 }
            .compactMap { try? TabRecord(fields: $0) }
            .sorted { ($0.order, $0.id) < ($1.order, $1.id) }
    }

    /// Every live tab of every Space that is not deleted.
    public func liveTabs(includeArchived: Bool = false) -> [TabRecord] {
        let keep = Set(spaces(includeArchived: includeArchived).map(\.id))
        return all(.tabs).filter { $0["state"]?.intValue == 0 && keep.contains($0["spaceId"]?.stringValue ?? "") }.compactMap { try? TabRecord(fields: $0) }
    }

    /// A Space in a snapshot has no local-only fields; give them the defaults the extension uses.
    private func withLocalDefaults(_ store: EntityStore, _ fields: [String: JSONValue]) -> [String: JSONValue] {
        var out = fields
        if store == .spaces, out["activeTabId"] == nil { out["activeTabId"] = .null }
        return out
    }
}
