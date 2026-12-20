import Foundation
import TablaCore

/// Where a browser profile's folder sync points. Off until the person picks.
public struct FolderSyncSetting: Codable, Sendable, Equatable {
    /// "folder" or "icloud".
    public var mode: String
    public var path: String
    public init(mode: String, path: String) {
        self.mode = mode
        self.path = path
    }
}

/// Settings of the Mac app that are not secrets (`config.json`). Keys live in the Keychain.
public struct CompanionConfig: Codable, Sendable, Equatable {
    /// Keyed by browser profile (device id): each profile chooses its own folder, or none.
    public var folderSync: [String: FolderSyncSetting] = [:]
    public init() {}
}

/// Bookkeeping for one browser profile that must survive a restart of the Mac app.
public struct ProfileState: Codable, Sendable, Equatable {
    /// Bytes already read from each other device's ops file.
    public var folderOffsets: [String: UInt64] = [:]
    /// Other devices whose snapshot this profile has already merged.
    public var seenSnapshots: [String] = []
    public var lastFolderSyncAt: Int64?
    public var lastBackupAt: Int64?
    public var lastBackupPath: String?
    public var folderSyncError: String?
    /// Changes that could not be written to the sync folder yet (it was unreachable). Written first on the next try.
    public var pendingFolderOps: [SyncItem]?
    /// Checksum of the last full library the extension sent, as verified on arrival.
    public var lastSnapshotSha256: String?
    public init() {}
}

/// Everything the Mac app keeps on disk, each file keyed by browser profile so two profiles
/// (Comet Default and Profile 2, Chrome, Brave) can never read or overwrite each other's data.
public struct ProfileStore: Sendable {
    public let root: URL

    public init(root: URL) { self.root = root }

    /// A device id is used in file names: only letters, digits, dash and underscore are accepted.
    public static func isSafeDeviceId(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 64 && id.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 45 || $0 == 95 }
    }

    var cacheDirectory: URL { root.appendingPathComponent("library-cache", isDirectory: true) }
    var stateDirectory: URL { root.appendingPathComponent("state", isDirectory: true) }
    public var backupsDirectory: URL { root.appendingPathComponent("backups", isDirectory: true) }
    public var embeddingsDirectory: URL { root.appendingPathComponent("embeddings", isDirectory: true) }
    var configFile: URL { root.appendingPathComponent("config.json") }

    private struct Cached: Codable {
        var deviceId: String
        var profileLabel: String
        var libraryHlc: String
        var lastActiveAt: Int64
        var backup: JSONValue
    }

    private func write(_ data: Data, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
    }

    public func saveLibrary(_ library: Library, lastActiveAt: Int64) throws {
        guard Self.isSafeDeviceId(library.deviceId) else { return }
        // Written as the extension would restore it, but with local-only fields left in: this is a cache, not a backup.
        var rows: [String: JSONValue] = [:]
        for store in EntityStore.allCases { rows[store.rawValue] = .array(library.all(store).map { .object($0) }) }
        try write(try JSON.encode(Cached(deviceId: library.deviceId, profileLabel: library.profileLabel, libraryHlc: library.libraryHlc, lastActiveAt: lastActiveAt, backup: .object(rows))),
                  to: cacheDirectory.appendingPathComponent("\(library.deviceId).json"))
    }

    /// Every profile cached on disk, with when it was last active.
    public func loadLibraries() -> [(library: Library, lastActiveAt: Int64)] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: cacheDirectory.path)) ?? []
        return names.filter { $0.hasSuffix(".json") }.sorted().compactMap { name in
            guard let cached = try? JSON.decode(Cached.self, from: Data(contentsOf: cacheDirectory.appendingPathComponent(name))), Self.isSafeDeviceId(cached.deviceId), "\(cached.deviceId).json" == name else { return nil }
            var library = Library(deviceId: cached.deviceId, profileLabel: cached.profileLabel)
            library.replace(withBackup: cached.backup, libraryHlc: cached.libraryHlc)
            return (library, cached.lastActiveAt)
        }
    }

    public func loadState(_ deviceId: String) -> ProfileState {
        guard Self.isSafeDeviceId(deviceId) else { return ProfileState() }
        return (try? JSON.decode(ProfileState.self, from: Data(contentsOf: stateDirectory.appendingPathComponent("\(deviceId).json")))) ?? ProfileState()
    }

    public func saveState(_ state: ProfileState, for deviceId: String) throws {
        guard Self.isSafeDeviceId(deviceId) else { return }
        try write(try JSON.encode(state), to: stateDirectory.appendingPathComponent("\(deviceId).json"))
    }

    public func loadConfig() -> CompanionConfig { (try? JSON.decode(CompanionConfig.self, from: Data(contentsOf: configFile))) ?? CompanionConfig() }
    public func saveConfig(_ config: CompanionConfig) throws { try write(try JSON.encode(config), to: configFile) }
}
