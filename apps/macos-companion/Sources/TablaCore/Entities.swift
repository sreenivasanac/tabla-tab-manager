import Foundation

/// A synced entity as Swift sees it: typed access to the fields this build knows, with everything
/// else kept in `extraFields` so a record written by a newer build survives a read and a write here
/// (the Swift side of TypeScript's `.loose()`).
public protocol LooseEntity: Codable, Sendable, Equatable {
    static var store: EntityStore { get }
    /// Names of the fields this type has properties for.
    static var knownFields: Set<String> { get }
    var extraFields: [String: JSONValue] { get set }
    init(fields: [String: JSONValue]) throws
    /// Every field, known and unknown, as it goes on the wire.
    var fields: [String: JSONValue] { get }
}

public struct EntityDecodingError: Error, CustomStringConvertible, Sendable {
    public var description: String
    public init(_ description: String) { self.description = description }
}

extension LooseEntity {
    public init(from decoder: Decoder) throws {
        try self.init(fields: try [String: JSONValue](from: decoder))
    }

    public func encode(to encoder: Encoder) throws { try fields.encode(to: encoder) }

    static func extras(_ fields: [String: JSONValue]) -> [String: JSONValue] {
        fields.filter { !knownFields.contains($0.key) }
    }
}

/// Reads typed values out of raw fields, naming the entity and field when one is missing or mistyped.
struct FieldReader {
    let fields: [String: JSONValue]
    let entity: String

    func string(_ key: String) throws -> String {
        guard let v = fields[key]?.stringValue else { throw EntityDecodingError("\(entity).\(key) must be a string") }
        return v
    }
    func optionalString(_ key: String) -> String? { fields[key]?.stringValue }
    func nullableString(_ key: String) throws -> String? {
        guard let v = fields[key] else { throw EntityDecodingError("\(entity).\(key) is missing") }
        if v.isNull { return nil }
        guard let s = v.stringValue else { throw EntityDecodingError("\(entity).\(key) must be a string or null") }
        return s
    }
    func bool(_ key: String) throws -> Bool {
        guard let v = fields[key]?.boolValue else { throw EntityDecodingError("\(entity).\(key) must be true or false") }
        return v
    }
    func double(_ key: String) throws -> Double {
        guard let v = fields[key]?.doubleValue else { throw EntityDecodingError("\(entity).\(key) must be a number") }
        return v
    }
    func optionalDouble(_ key: String) -> Double? { fields[key]?.doubleValue }
    func state() throws -> Int {
        guard let v = fields["state"]?.intValue, (0...2).contains(v) else { throw EntityDecodingError("\(entity).state must be 0, 1 or 2") }
        return v
    }
    func hlc() throws -> String {
        let v = try string("hlc")
        guard HLC.isValid(v) else { throw EntityDecodingError("\(entity).hlc is not a clock") }
        return v
    }
    func clocks(_ key: String = "fieldHlcs", required: Bool = true) throws -> [String: String]? {
        guard let raw = fields[key]?.objectValue else {
            if required { throw EntityDecodingError("\(entity).\(key) is missing") }
            return nil
        }
        var out: [String: String] = [:]
        for (k, v) in raw {
            guard let s = v.stringValue, HLC.isValid(s) else { throw EntityDecodingError("\(entity).\(key).\(k) is not a clock") }
            out[k] = s
        }
        return out
    }
}

/// Builds the wire form: known fields first, then whatever a newer build added. `nil` leaves a key out.
struct FieldWriter {
    var out: [String: JSONValue]
    init(extra: [String: JSONValue]) { out = extra }
    mutating func set(_ key: String, _ value: JSONValue?) { if let value { out[key] = value } }
    mutating func clocks(_ key: String, _ value: [String: String]?) { if let value { out[key] = .object(value.mapValues { .string($0) }) } }
}

public struct SpaceGroup: LooseEntity {
    public static let store = EntityStore.spaceGroups
    public static let knownFields: Set<String> = ["id", "state", "hlc", "fieldHlcs", "pushedHlcByBackend", "title", "order", "collapsed"]
    public var id: String
    /// 0 = active, 1 = archived, 2 = deleted.
    public var state: Int
    public var hlc: String
    public var fieldHlcs: [String: String]
    public var pushedHlcByBackend: [String: String]?
    public var title: String
    public var order: Double
    public var collapsed: Bool
    public var extraFields: [String: JSONValue]

    public init(fields: [String: JSONValue]) throws {
        let r = FieldReader(fields: fields, entity: "SpaceGroup")
        id = try r.string("id"); state = try r.state(); hlc = try r.hlc(); fieldHlcs = try r.clocks()!
        pushedHlcByBackend = try r.clocks("pushedHlcByBackend", required: false)
        title = try r.string("title"); order = try r.double("order"); collapsed = try r.bool("collapsed")
        extraFields = Self.extras(fields)
    }

    public var fields: [String: JSONValue] {
        var w = FieldWriter(extra: extraFields)
        w.set("id", .string(id)); w.set("state", .int(Int64(state))); w.set("hlc", .string(hlc)); w.clocks("fieldHlcs", fieldHlcs)
        w.clocks("pushedHlcByBackend", pushedHlcByBackend)
        w.set("title", .string(title)); w.set("order", .double(order)); w.set("collapsed", .bool(collapsed))
        return w.out
    }
}

public struct Space: LooseEntity {
    public static let store = EntityStore.spaces
    public static let knownFields: Set<String> = [
        "id", "state", "hlc", "fieldHlcs", "pushedHlcByBackend", "groupId", "title", "description", "color", "order", "isTemporary", "spaceKind", "spaceKindSource",
        "spaceKindConfidence", "spaceKindRationale", "koshaSyncEnabled", "koshaLastSyncedAt", "activeTabId", "lastOpenedAt", "closedAt", "createdAt",
    ]
    public var id: String
    public var state: Int
    public var hlc: String
    public var fieldHlcs: [String: String]
    public var pushedHlcByBackend: [String: String]?
    public var groupId: String?
    public var title: String
    public var description: String?
    public var color: String
    public var order: Double
    public var isTemporary: Bool
    /// "work" or "knowledge".
    public var spaceKind: String
    /// "default", "user" or "ai".
    public var spaceKindSource: String
    public var spaceKindConfidence: Double?
    public var spaceKindRationale: String?
    public var koshaSyncEnabled: Bool
    /// Epoch milliseconds.
    public var koshaLastSyncedAt: Double?
    /// Local to one browser profile; absent in a sync item or a backup.
    public var activeTabId: String?
    public var lastOpenedAt: Double?
    public var closedAt: Double?
    public var createdAt: Double
    public var extraFields: [String: JSONValue]

    public init(fields: [String: JSONValue]) throws {
        let r = FieldReader(fields: fields, entity: "Space")
        id = try r.string("id"); state = try r.state(); hlc = try r.hlc(); fieldHlcs = try r.clocks()!
        pushedHlcByBackend = try r.clocks("pushedHlcByBackend", required: false)
        groupId = try r.nullableString("groupId"); title = try r.string("title"); description = r.optionalString("description")
        color = try r.string("color"); order = try r.double("order"); isTemporary = try r.bool("isTemporary")
        spaceKind = try r.string("spaceKind"); spaceKindSource = try r.string("spaceKindSource")
        guard ["work", "knowledge"].contains(spaceKind) else { throw EntityDecodingError("Space.spaceKind must be work or knowledge") }
        guard ["default", "user", "ai"].contains(spaceKindSource) else { throw EntityDecodingError("Space.spaceKindSource must be default, user or ai") }
        spaceKindConfidence = r.optionalDouble("spaceKindConfidence"); spaceKindRationale = r.optionalString("spaceKindRationale")
        koshaSyncEnabled = try r.bool("koshaSyncEnabled"); koshaLastSyncedAt = r.optionalDouble("koshaLastSyncedAt")
        activeTabId = r.optionalString("activeTabId"); lastOpenedAt = r.optionalDouble("lastOpenedAt"); closedAt = r.optionalDouble("closedAt")
        createdAt = try r.double("createdAt")
        // `activeTabId: null` is a value of its own (no tab was active); keep it apart from "absent".
        var extra = Self.extras(fields)
        if fields["activeTabId"] == .null { extra["activeTabId"] = .null }
        extraFields = extra
    }

    public var fields: [String: JSONValue] {
        var w = FieldWriter(extra: extraFields)
        w.set("id", .string(id)); w.set("state", .int(Int64(state))); w.set("hlc", .string(hlc)); w.clocks("fieldHlcs", fieldHlcs)
        w.clocks("pushedHlcByBackend", pushedHlcByBackend)
        w.set("groupId", groupId.map { .string($0) } ?? .null); w.set("title", .string(title)); w.set("description", description.map { .string($0) })
        w.set("color", .string(color)); w.set("order", .double(order)); w.set("isTemporary", .bool(isTemporary))
        w.set("spaceKind", .string(spaceKind)); w.set("spaceKindSource", .string(spaceKindSource))
        w.set("spaceKindConfidence", spaceKindConfidence.map { .double($0) }); w.set("spaceKindRationale", spaceKindRationale.map { .string($0) })
        w.set("koshaSyncEnabled", .bool(koshaSyncEnabled)); w.set("koshaLastSyncedAt", koshaLastSyncedAt.map { .double($0) })
        w.set("activeTabId", activeTabId.map { .string($0) }); w.set("lastOpenedAt", lastOpenedAt.map { .double($0) }); w.set("closedAt", closedAt.map { .double($0) })
        w.set("createdAt", .double(createdAt))
        return w.out
    }
}

public struct TabRecord: LooseEntity {
    public static let store = EntityStore.tabs
    public static let knownFields: Set<String> = [
        "id", "state", "hlc", "fieldHlcs", "pushedHlcByBackend", "spaceId", "url", "strictUrlKey", "looseUrlKey", "title", "favIconUrl", "order", "pinned", "pinnedScope",
        "keepRunning", "tabGroupId", "splitViewPairId", "lastActiveAt", "importedFrom",
    ]
    public var id: String
    public var state: Int
    public var hlc: String
    public var fieldHlcs: [String: String]
    public var pushedHlcByBackend: [String: String]?
    public var spaceId: String
    public var url: String
    public var strictUrlKey: String
    public var looseUrlKey: String
    public var title: String
    public var favIconUrl: String?
    public var order: Double
    public var pinned: Bool
    public var pinnedScope: String
    public var keepRunning: Bool
    public var tabGroupId: String?
    public var splitViewPairId: String?
    /// Local to one browser profile; absent in a sync item or a backup.
    public var lastActiveAt: Double?
    /// "workona-resource" on tabs made from a legacy saved resource: never mirrored to Kosha.
    public var importedFrom: String?
    public var extraFields: [String: JSONValue]

    public init(fields: [String: JSONValue]) throws {
        let r = FieldReader(fields: fields, entity: "TabRecord")
        id = try r.string("id"); state = try r.state(); hlc = try r.hlc(); fieldHlcs = try r.clocks()!
        pushedHlcByBackend = try r.clocks("pushedHlcByBackend", required: false)
        spaceId = try r.string("spaceId"); url = try r.string("url"); strictUrlKey = try r.string("strictUrlKey"); looseUrlKey = try r.string("looseUrlKey")
        title = try r.string("title"); favIconUrl = r.optionalString("favIconUrl"); order = try r.double("order"); pinned = try r.bool("pinned")
        pinnedScope = try r.string("pinnedScope"); keepRunning = try r.bool("keepRunning")
        tabGroupId = r.optionalString("tabGroupId"); splitViewPairId = r.optionalString("splitViewPairId")
        lastActiveAt = r.optionalDouble("lastActiveAt"); importedFrom = r.optionalString("importedFrom")
        extraFields = Self.extras(fields)
    }

    public var fields: [String: JSONValue] {
        var w = FieldWriter(extra: extraFields)
        w.set("id", .string(id)); w.set("state", .int(Int64(state))); w.set("hlc", .string(hlc)); w.clocks("fieldHlcs", fieldHlcs)
        w.clocks("pushedHlcByBackend", pushedHlcByBackend)
        w.set("spaceId", .string(spaceId)); w.set("url", .string(url)); w.set("strictUrlKey", .string(strictUrlKey)); w.set("looseUrlKey", .string(looseUrlKey))
        w.set("title", .string(title)); w.set("favIconUrl", favIconUrl.map { .string($0) }); w.set("order", .double(order)); w.set("pinned", .bool(pinned))
        w.set("pinnedScope", .string(pinnedScope)); w.set("keepRunning", .bool(keepRunning))
        w.set("tabGroupId", tabGroupId.map { .string($0) }); w.set("splitViewPairId", splitViewPairId.map { .string($0) })
        w.set("lastActiveAt", lastActiveAt.map { .double($0) }); w.set("importedFrom", importedFrom.map { .string($0) })
        return w.out
    }
}

public struct TabGroupRecord: LooseEntity {
    public static let store = EntityStore.tabGroups
    public static let knownFields: Set<String> = ["id", "state", "hlc", "fieldHlcs", "pushedHlcByBackend", "spaceId", "title", "color", "collapsed"]
    public var id: String
    public var state: Int
    public var hlc: String
    public var fieldHlcs: [String: String]
    public var pushedHlcByBackend: [String: String]?
    public var spaceId: String
    public var title: String
    public var color: String
    public var collapsed: Bool
    public var extraFields: [String: JSONValue]

    public init(fields: [String: JSONValue]) throws {
        let r = FieldReader(fields: fields, entity: "TabGroupRecord")
        id = try r.string("id"); state = try r.state(); hlc = try r.hlc(); fieldHlcs = try r.clocks()!
        pushedHlcByBackend = try r.clocks("pushedHlcByBackend", required: false)
        spaceId = try r.string("spaceId"); title = try r.string("title"); color = try r.string("color"); collapsed = try r.bool("collapsed")
        extraFields = Self.extras(fields)
    }

    public var fields: [String: JSONValue] {
        var w = FieldWriter(extra: extraFields)
        w.set("id", .string(id)); w.set("state", .int(Int64(state))); w.set("hlc", .string(hlc)); w.clocks("fieldHlcs", fieldHlcs)
        w.clocks("pushedHlcByBackend", pushedHlcByBackend)
        w.set("spaceId", .string(spaceId)); w.set("title", .string(title)); w.set("color", .string(color)); w.set("collapsed", .bool(collapsed))
        return w.out
    }
}

extension LooseEntity {
    /// Field-level merge with another copy of the same entity (see `Merge.entity`).
    public func merged(with incoming: Self) throws -> Self {
        try Self(fields: Merge.entity(local: fields, incoming: incoming.fields))
    }
}
