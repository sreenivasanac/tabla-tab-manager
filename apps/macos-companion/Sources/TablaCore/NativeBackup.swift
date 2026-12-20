import Foundation

/// The Mac app's own hourly backup of a profile's library:
/// `<support>/backups/<profileLabel>-<deviceId8>/latest.json` plus one dated copy a day, 14 kept.
/// It runs beside the extension's Downloads backup and never replaces it.
public struct NativeBackupWriter: Sendable {
    public let root: URL

    public init(root: URL) { self.root = root }

    /// Letters, digits, dot, dash and underscore only, so a label can never climb out of the folder.
    public static func safeLabel(_ label: String) -> String {
        let cleaned = label.trimmingCharacters(in: .whitespaces).replacing(/[^A-Za-z0-9._-]+/, with: "-").trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return cleaned.isEmpty || cleaned.allSatisfy({ $0 == "." }) ? "Chromium" : cleaned
    }

    public func folder(profileLabel: String, deviceId8: String) -> URL {
        root.appendingPathComponent("\(Self.safeLabel(profileLabel))-\(Self.safeLabel(deviceId8))", isDirectory: true)
    }

    private static func day(_ ms: Int64) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let c = calendar.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: Double(ms) / 1000))
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    /// Writes `latest.json` and today's dated file (each atomically), then drops dated files beyond
    /// the newest `retention`. Returns the path of `latest.json` and its size.
    @discardableResult
    public func write(_ library: Library, nowMs: Int64, retention: Int = Tabla.backupDailyRetention) throws -> (path: String, bytes: Int) {
        let dir = folder(profileLabel: library.profileLabel, deviceId8: library.deviceId8)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let body = try JSON.encode(library.backup(exportedAt: nowMs))
        let latest = dir.appendingPathComponent("latest.json")
        try body.write(to: latest, options: .atomic)
        try body.write(to: dir.appendingPathComponent("\(Self.day(nowMs)).json"), options: .atomic)
        let dated = ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0.wholeMatch(of: /\d{4}-\d{2}-\d{2}\.json/) != nil }.sorted()
        for name in dated.dropLast(retention) { try? FileManager.default.removeItem(at: dir.appendingPathComponent(name)) }
        return (latest.path, body.count)
    }
}
