import Foundation

/// Hybrid logical clock: "<epochMs_13>:<counter_4hex>:<deviceId_8>". Fixed width, so plain string
/// comparison orders timestamps by time, then counter, then device. Byte-identical to `hlc.ts`.
public enum HLC {
    public struct Parts: Equatable, Sendable {
        public var epochMs: Int64
        public var counter: Int
        public var deviceId: String
    }

    public static func isValid(_ value: String) -> Bool { parse(value) != nil }

    public static func format(epochMs: Int64, counter: Int, deviceId8: String) -> String {
        func padded(_ text: String, to width: Int) -> String { String(repeating: "0", count: Swift.max(0, width - text.count)) + text }
        return "\(padded(String(epochMs), to: 13)):\(padded(String(counter, radix: 16), to: 4)):\(deviceId8)"
    }

    public static func parse(_ hlc: String) -> Parts? {
        let parts = hlc.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0].count == 13, parts[1].count == 4, parts[2].count == 8 else { return nil }
        let digit: (UInt8) -> Bool = { $0 >= 48 && $0 <= 57 }
        let hexLetter: (UInt8) -> Bool = { $0 >= 97 && $0 <= 102 }
        let letter: (UInt8) -> Bool = { $0 >= 97 && $0 <= 122 }
        guard parts[0].utf8.allSatisfy(digit) else { return nil }
        guard parts[1].utf8.allSatisfy({ digit($0) || hexLetter($0) }) else { return nil }
        guard parts[2].utf8.allSatisfy({ digit($0) || letter($0) }) else { return nil }
        guard let ms = Int64(parts[0]), let counter = Int(parts[1], radix: 16) else { return nil }
        return Parts(epochMs: ms, counter: counter, deviceId: String(parts[2]))
    }

    /// -1, 0 or 1. A missing clock sorts before any clock.
    public static func compare(_ a: String?, _ b: String?) -> Int {
        if a == b { return 0 }
        guard let a else { return -1 }
        guard let b else { return 1 }
        // Compared as bytes, the way JavaScript compares these ASCII strings.
        return a.utf8.lexicographicallyPrecedes(b.utf8) ? -1 : 1
    }

    public static func max(_ a: String?, _ b: String?) -> String? { compare(a, b) >= 0 ? a : b }
}

/// Issues timestamps strictly greater than every one it has issued or received.
public struct HLCClock: Sendable {
    public let deviceId8: String
    private var lastMs: Int64 = 0
    private var counter = 0
    public private(set) var last: String?

    public init(deviceId8: String, seed: String? = nil) {
        self.deviceId8 = deviceId8
        if let seed { receive(seed) }
    }

    public mutating func tick(now: Int64) -> String {
        if now > lastMs {
            lastMs = now
            counter = 0
        } else if counter >= 0xffff {
            // Counter exhausted inside one millisecond: borrow the next millisecond.
            lastMs += 1
            counter = 0
        } else {
            counter += 1
        }
        let stamp = HLC.format(epochMs: lastMs, counter: counter, deviceId8: deviceId8)
        last = stamp
        return stamp
    }

    /// Fold in a timestamp seen from another device so later ticks sort after it.
    public mutating func receive(_ remote: String) {
        guard let p = HLC.parse(remote) else { return }
        if p.epochMs > lastMs || (p.epochMs == lastMs && p.counter > counter) {
            lastMs = p.epochMs
            counter = p.counter
        }
        if HLC.compare(remote, last) > 0 { last = remote }
    }
}

public enum Merge {
    static let metaFields: Set<String> = ["id", "hlc", "fieldHlcs", "pushedHlcByBackend"]

    /// Deterministic field-level merge of two copies of one entity, as raw fields. For each field
    /// the higher field clock wins. `state` moves only through `fieldHlcs.state`, so a late title
    /// edit never brings back a deleted entity. Fields this build does not know are carried through.
    /// Local-only fields always stay as they are on this side.
    public static func entity(local: [String: JSONValue], incoming: [String: JSONValue]) -> [String: JSONValue] {
        var out = local
        let localClocks = local["fieldHlcs"]?.objectValue ?? [:]
        let incomingClocks = incoming["fieldHlcs"]?.objectValue ?? [:]
        var clocks = localClocks
        // A field can be absent and still have a clock (it was removed then): the clocks' keys are walked too.
        for key in Set(local.keys).union(incoming.keys).union(localClocks.keys).union(incomingClocks.keys) {
            if metaFields.contains(key) || Tabla.localOnlyFieldNames.contains(key) { continue }
            let l = localClocks[key]?.stringValue
            let r = incomingClocks[key]?.stringValue
            let newer = HLC.compare(r, l) > 0
            let unknownToBoth = local[key] == nil && r == nil && l == nil
            if newer || unknownToBoth {
                if let value = incoming[key] { out[key] = value } else { out.removeValue(forKey: key) }
                if let r { clocks[key] = .string(r) }
            }
        }
        out["fieldHlcs"] = .object(clocks)
        if let hlc = HLC.max(local["hlc"]?.stringValue, incoming["hlc"]?.stringValue) { out["hlc"] = .string(hlc) }
        return out
    }
}
