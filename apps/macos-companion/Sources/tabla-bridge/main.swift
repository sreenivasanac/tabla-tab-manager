// tabla-bridge: the Native Messaging host a Chromium browser starts for the Tabla extension.
// It copies frames between the browser's stdio (4-byte little-endian length + JSON) and the Mac
// app's Unix socket, which uses the same framing. It never interprets a frame, never exits because
// one is large, and keeps running while the Mac app is away: it tells the extension when the link
// goes down and comes back, and exits only when the browser closes stdin.
import Foundation
import TablaCore

signal(SIGPIPE, SIG_IGN)
let socketPath = Tabla.socketPath()
/// Chrome refuses a host-to-extension message of 1 MiB or more and then drops the port.
let browserFrameLimit = 1_048_576

/// The link to the Mac app. Guarded by a lock: the stdin pump writes to it, the socket pump reads from it.
final class CompanionLink: @unchecked Sendable {
    private let lock = NSLock()
    private var fd: Int32 = -1
    /// Counts connections. A descriptor's number is reused as soon as it is closed, so the number
    /// alone cannot say which connection a late clean-up means.
    private var generation = 0

    var current: (fd: Int32, generation: Int) { lock.withLock { (fd, generation) } }

    /// Connects if not connected. Returns true when a link exists afterwards.
    func ensure() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if fd >= 0 { return true }
        fd = UnixSocket.connect(path: socketPath)
        if fd >= 0 { generation += 1 }
        return fd >= 0
    }

    /// Closes the link if connection `stale` is still the one in use (another thread may already have replaced it).
    func drop(_ stale: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard generation == stale, fd >= 0 else { return }
        close(fd)
        fd = -1
    }
}

let link = CompanionLink()
let stdoutLock = NSLock()
let statusLock = NSLock()
nonisolated(unsafe) var lastStatus = ""

func toBrowser(_ message: BridgeMessage) {
    guard let data = try? message.data() else { return }
    stdoutLock.withLock { _ = FrameIO.write(STDOUT_FILENO, data) }
}

func toBrowser(raw data: Data) {
    stdoutLock.withLock { _ = FrameIO.write(STDOUT_FILENO, data) }
}

/// Tells the extension the link state, once per change.
func announce(_ status: String) {
    // Sent under the same lock that records it, so two threads can never deliver their statuses in the other order.
    statusLock.withLock {
        if lastStatus == status { return }
        lastStatus = status
        toBrowser(.bridgeStatus(companion: status))
    }
}

// Mac app -> browser.
Thread.detachNewThread {
    while true {
        guard link.ensure() else {
            announce("absent")
            Thread.sleep(forTimeInterval: 1)
            continue
        }
        announce("connected")
        let (fd, connection) = link.current
        reading: while true {
            switch FrameIO.read(fd) {
            case .frame(let data):
                if data.count >= browserFrameLimit {
                    // The Mac app chunks anything large; a frame this size would make Chrome close the port.
                    _ = FrameIO.write(fd, (try? BridgeMessage.error(id: "", code: .frameTooLarge, message: "A frame to the browser must be under 1 MiB").data()) ?? Data())
                } else {
                    toBrowser(raw: data)
                }
            case .tooLarge:
                continue
            case .closed:
                break reading
            }
        }
        link.drop(connection)
        announce("absent")
        Thread.sleep(forTimeInterval: 1)
    }
}

// Browser -> Mac app. Ends when the browser closes stdin.
while true {
    switch FrameIO.read(STDIN_FILENO) {
    case .closed:
        exit(0)
    case .tooLarge(let bytes):
        toBrowser(.error(id: "", code: .frameTooLarge, message: "A frame of \(bytes) bytes is over the limit. Large messages travel in chunks."))
    case .frame(let data):
        guard link.ensure() else { announce("absent"); continue }
        let (fd, connection) = link.current
        if !FrameIO.write(fd, data) {
            link.drop(connection)
            announce("absent")
        }
    }
}
