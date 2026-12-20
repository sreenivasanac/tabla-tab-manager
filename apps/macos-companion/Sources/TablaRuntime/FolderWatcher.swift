import CoreServices
import Foundation

/// Watches sync folders with FSEvents and calls back when anything under them changes: a line
/// appended to an existing `ops/<deviceId>.jsonl`, a new device's file, a replaced snapshot.
/// (A kqueue watch on the `ops` directory would only see files being created or removed, never
/// the appends that carry every ordinary change.)
public final class FolderWatcher: @unchecked Sendable {
    private let onChange: @Sendable () -> Void
    private let queue = DispatchQueue(label: "com.pragnyalabs.tabla.folder-watcher")
    private var stream: FSEventStreamRef?
    private var watched: [String] = []

    public init(onChange: @escaping @Sendable () -> Void) { self.onChange = onChange }

    deinit { stop() }

    /// Watches exactly these folders. Called as often as you like: the stream is rebuilt only when
    /// the set of folders is different, so no event is lost to a needless restart.
    public func update(_ folders: [URL]) {
        let paths = Set(folders.map { $0.resolvingSymlinksInPath().path }).sorted()
        queue.sync {
            guard paths != watched else { return }
            stopLocked()
            watched = paths
            guard !paths.isEmpty else { return }
            var context = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(), retain: nil, release: nil, copyDescription: nil)
            let callback: FSEventStreamCallback = { _, info, _, _, _, _ in
                guard let info else { return }
                Unmanaged<FolderWatcher>.fromOpaque(info).takeUnretainedValue().onChange()
            }
            let flags = UInt32(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer)
            guard let created = FSEventStreamCreate(nil, callback, &context, paths as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.3, flags) else { return }
            FSEventStreamSetDispatchQueue(created, queue)
            FSEventStreamStart(created)
            stream = created
        }
    }

    public func stop() { queue.sync { stopLocked(); watched = [] } }

    private func stopLocked() {
        guard let stream else { return }
        FSEventStreamStop(stream)
        FSEventStreamInvalidate(stream)
        FSEventStreamRelease(stream)
        self.stream = nil
    }
}
