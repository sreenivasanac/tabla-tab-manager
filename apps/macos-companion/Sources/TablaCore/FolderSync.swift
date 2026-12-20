import Foundation

/// `FolderSyncV1`: a folder (local, or in iCloud Drive) that several devices share.
///
///     manifest.json                  who has written here
///     ops/<deviceId>.jsonl           one line per change; each device appends only to its own file
///     snapshots/<deviceId>-latest.json   everything that device holds, replaced atomically
///
/// Because no two devices ever write the same file, there is nothing for iCloud to conflict on.
/// Every reader merges all devices' lines by clock.
public struct FolderSyncStore: Sendable {
    public struct Op: Codable, Sendable, Equatable {
        public var deviceId: String
        public var hlc: String
        public var item: SyncItem
    }

    public struct Snapshot: Codable, Sendable, Equatable {
        public var schemaVersion: Int
        public var deviceId: String
        public var libraryHlc: String
        public var writtenAt: Int64
        public var items: [SyncItem]
    }

    public struct Manifest: Codable, Sendable, Equatable {
        public struct Device: Codable, Sendable, Equatable {
            public var label: String
            public var lastSeenAt: Int64
        }
        public var schemaVersion: Int
        public var devices: [String: Device]
    }

    public let root: URL
    public let deviceId: String

    public init(root: URL, deviceId: String) {
        self.root = root
        self.deviceId = deviceId
    }

    var opsDirectory: URL { root.appendingPathComponent("ops", isDirectory: true) }
    var snapshotsDirectory: URL { root.appendingPathComponent("snapshots", isDirectory: true) }
    public var ownOpsFile: URL { opsDirectory.appendingPathComponent("\(deviceId).jsonl") }
    public var ownSnapshotFile: URL { snapshotsDirectory.appendingPathComponent("\(deviceId)-latest.json") }
    var manifestFile: URL { root.appendingPathComponent("manifest.json") }

    public func prepare() throws {
        try FileManager.default.createDirectory(at: opsDirectory, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: snapshotsDirectory, withIntermediateDirectories: true)
    }

    /// Appends this device's changes to its own file, one JSON line each. Nothing already written is touched.
    public func append(_ items: [SyncItem]) throws {
        guard !items.isEmpty else { return }
        try prepare()
        var lines = Data()
        for item in items {
            lines.append(try JSON.encode(Op(deviceId: deviceId, hlc: item.hlc, item: item)))
            lines.append(0x0A)
        }
        // An earlier append can have stopped part-way through a record (the disk filled up). Starting a
        // new line first leaves that fragment as a line of its own, which readers skip; joined to it,
        // the record written now would be skipped with it and never reach the other devices.
        if let handle = try? FileHandle(forReadingFrom: ownOpsFile) {
            defer { try? handle.close() }
            if let size = try? handle.seekToEnd(), size > 0, (try? handle.seek(toOffset: size - 1)) != nil, let last = try? handle.read(upToCount: 1), last != Data([0x0A]) {
                lines.insert(0x0A, at: 0)
            }
        }
        let fd = open(ownOpsFile.path, O_WRONLY | O_APPEND | O_CREAT, 0o644)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        defer { close(fd) }
        let ok = lines.withUnsafeBytes { raw -> Bool in
            var offset = 0
            while offset < raw.count {
                let n = write(fd, raw.baseAddress! + offset, raw.count - offset)
                if n <= 0 { return false }
                offset += n
            }
            return true
        }
        if !ok { throw POSIXError(.EIO) }
    }

    /// Replaces this device's snapshot. A reader sees the old file or the new one, never half of one:
    /// the new file is written beside it and renamed into place.
    public func writeSnapshot(items: [SyncItem], libraryHlc: String, nowMs: Int64) throws {
        try prepare()
        let body = try JSON.encode(Snapshot(schemaVersion: Tabla.schemaVersion, deviceId: deviceId, libraryHlc: libraryHlc, writtenAt: nowMs, items: items))
        try body.write(to: ownSnapshotFile, options: .atomic)
    }

    /// Notes that this device was here. Another device's entry is never removed.
    public func touchManifest(label: String, nowMs: Int64) throws {
        try prepare()
        var manifest = (try? JSON.decode(Manifest.self, from: Data(contentsOf: manifestFile))) ?? Manifest(schemaVersion: Tabla.schemaVersion, devices: [:])
        manifest.devices[deviceId] = .init(label: label, lastSeenAt: nowMs)
        try JSON.encode(manifest).write(to: manifestFile, options: .atomic)
    }

    public func manifest() -> Manifest? { try? JSON.decode(Manifest.self, from: Data(contentsOf: manifestFile)) }

    /// Device ids that have an ops file here, other than this device.
    public func otherDevices() -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: opsDirectory.path)) ?? []
        return names.filter { $0.hasSuffix(".jsonl") }.map { String($0.dropLast(6)) }.filter { $0 != deviceId }.sorted()
    }

    /// Changes other devices wrote since `offsets` (bytes already read per device). Only whole lines
    /// are taken, so a line another device is still writing waits for the next read; a damaged line
    /// is skipped. `offsets` is moved past what was read.
    public func readNew(offsets: inout [String: UInt64]) -> [SyncItem] {
        var out: [SyncItem] = []
        for device in otherDevices() {
            let url = opsDirectory.appendingPathComponent("\(device).jsonl")
            guard let handle = try? FileHandle(forReadingFrom: url) else { continue }
            defer { try? handle.close() }
            var offset = offsets[device] ?? 0
            let size = (try? handle.seekToEnd()) ?? 0
            if size < offset { offset = 0 } // the file was replaced by a shorter one: read it again from the start
            guard (try? handle.seek(toOffset: offset)) != nil, let data = try? handle.readToEnd(), !data.isEmpty else { offsets[device] = offset; continue }
            guard let lastNewline = data.lastIndex(of: 0x0A) else { offsets[device] = offset; continue }
            let whole = data[data.startIndex...lastNewline]
            for line in whole.split(separator: 0x0A) {
                if let op = try? JSON.decode(Op.self, from: Data(line)) { out.append(op.item) }
            }
            offsets[device] = offset + UInt64(whole.count)
        }
        return out
    }

    /// Other devices' latest snapshots: what a device joining the folder starts from.
    /// The snapshot this device last left in the folder, if it has been here before.
    public func ownSnapshot() -> Snapshot? { try? JSON.decode(Snapshot.self, from: Data(contentsOf: ownSnapshotFile)) }

    public func otherSnapshots() -> [Snapshot] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: snapshotsDirectory.path)) ?? []
        return names.filter { $0.hasSuffix("-latest.json") && $0 != "\(deviceId)-latest.json" }.sorted().compactMap {
            guard let snap = try? JSON.decode(Snapshot.self, from: Data(contentsOf: snapshotsDirectory.appendingPathComponent($0))), snap.schemaVersion == Tabla.schemaVersion else { return nil }
            return snap
        }
    }
}
