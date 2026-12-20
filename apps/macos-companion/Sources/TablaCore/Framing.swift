import Foundation

/// Length-prefixed frames on a file descriptor: a 4-byte little-endian length, then that many bytes
/// of JSON. This is Chrome's Native Messaging framing; the Unix socket uses the same so the relay
/// copies frames without re-encoding them.
public enum FrameIO {
    /// Largest single frame accepted from a peer. Chunking keeps real frames under 256 KiB; this
    /// only bounds memory when something sends an unchunked message.
    public static let maxFrameBytes = Tabla.bridgeMaxTransferBytes

    public enum ReadResult: Sendable {
        case frame(Data)
        /// The peer closed the stream.
        case closed
        /// A frame longer than `maxFrameBytes` was announced; its bytes were read and thrown away.
        case tooLarge(Int)
    }

    private static func readExactly(_ fd: Int32, _ count: Int, keep: Bool = true) -> Data? {
        var out = Data()
        if keep { out.reserveCapacity(count) }
        var remaining = count
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while remaining > 0 {
            let n = buffer.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, min($0.count, remaining)) }
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return nil }
            if keep { out.append(buffer, count: n) }
            remaining -= n
        }
        return out
    }

    public static func read(_ fd: Int32, maxBytes: Int = maxFrameBytes) -> ReadResult {
        guard let header = readExactly(fd, 4) else { return .closed }
        let length = Int(header.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).littleEndian })
        if length > maxBytes {
            // Skip the body so the stream stays in step and the next frame can still be read.
            return readExactly(fd, length, keep: false) == nil ? .closed : .tooLarge(length)
        }
        guard let body = readExactly(fd, length) else { return .closed }
        return .frame(body)
    }

    /// Writes one frame. Returns false when the peer is gone.
    @discardableResult
    public static func write(_ fd: Int32, _ payload: Data) -> Bool {
        var length = UInt32(payload.count).littleEndian
        var frame = Data(bytes: &length, count: 4)
        frame.append(payload)
        return frame.withUnsafeBytes { raw -> Bool in
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
                if n < 0 && errno == EINTR { continue }
                if n <= 0 { return false }
                offset += n
            }
            return true
        }
    }
}

public enum UnixSocket {
    private static func address(_ path: String) -> sockaddr_un? {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        let capacity = MemoryLayout.size(ofValue: addr.sun_path)
        guard bytes.count < capacity else { return nil }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in bytes.enumerated() { raw[i] = b }
            raw[bytes.count] = 0
        }
        return addr
    }

    /// Connects to the socket at `path`. Returns -1 when nothing is listening there.
    public static func connect(path: String) -> Int32 {
        guard var addr = address(path) else { return -1 }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return -1 }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let result = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Foundation.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        if result != 0 { close(fd); return -1 }
        return fd
    }

    /// Listens at `path` (owner-only), replacing a stale socket file left by an earlier run.
    public static func listen(path: String) throws -> Int32 {
        guard var addr = address(path) else { throw CocoaError(.fileWriteInvalidFileName) }
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        // A live listener answers a connect; a dead one's file is safe to remove.
        let probe = connect(path: path)
        if probe >= 0 { close(probe); throw CocoaError(.fileWriteFileExists) }
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        // The file is made owner-only before anyone can be accepted: bind, restrict, and only then listen.
        // (umask would do it in one step, but it is process-wide and would leak into files other threads create.)
        let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard bound == 0, chmod(path, 0o600) == 0, Foundation.listen(fd, 16) == 0 else {
            let code = errno
            close(fd)
            throw POSIXError(.init(rawValue: code) ?? .EIO)
        }
        return fd
    }

    /// Waits for the next connection. Returns -1 when the listener was closed.
    public static func accept(_ listener: Int32) -> Int32 {
        while true {
            let fd = Foundation.accept(listener, nil, nil)
            if fd < 0 && errno == EINTR { continue }
            if fd >= 0 {
                var on: Int32 = 1
                setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            }
            return fd
        }
    }
}
