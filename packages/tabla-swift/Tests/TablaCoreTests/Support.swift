import Foundation
import TablaCore

/// The repository root, found from this file's own path.
let repoRoot: URL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

func fixtureData(_ name: String) throws -> Data { try Data(contentsOf: repoRoot.appendingPathComponent("tests/fixtures/\(name)")) }
func fixture(_ name: String) throws -> JSONValue { try JSON.value(from: fixtureData(name)) }

/// What a value looks like once written to JSON and read back: the form two languages agree on.
func roundTrip<T: Codable>(_ value: T) throws -> JSONValue { try JSON.value(from: JSON.encode(value)) }

func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("tabla-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

func tabFields(id: String, spaceId: String = "S1", title: String, url: String = "https://example.com/a", hlc: String, extra: [String: JSONValue] = [:]) -> [String: JSONValue] {
    var fields: [String: JSONValue] = [
        "id": .string(id), "state": 0, "spaceId": .string(spaceId), "url": .string(url), "strictUrlKey": .string(url), "looseUrlKey": .string(url), "title": .string(title),
        "order": 0, "pinned": false, "pinnedScope": "window", "keepRunning": false, "lastActiveAt": 7, "hlc": .string(hlc),
        "fieldHlcs": .object(Dictionary(uniqueKeysWithValues: ["state", "spaceId", "url", "strictUrlKey", "looseUrlKey", "title", "order", "pinned", "pinnedScope", "keepRunning"].map { ($0, JSONValue.string(hlc)) })),
    ]
    for (k, v) in extra { fields[k] = v }
    return fields
}

/// A short folder for a Unix socket: a socket path may be at most 103 bytes, and the usual
/// temporary folder is already close to that.
func socketDirectory() throws -> URL {
    let url = URL(fileURLWithPath: "/tmp/tabla-\(UUID().uuidString.prefix(8))", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}
