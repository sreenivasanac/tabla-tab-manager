import Foundation
import TablaCore

/// Accepts connections on the Unix socket and feeds what they say to the core, one message at a
/// time per connection, in the order it arrived.
public final class SocketServer: @unchecked Sendable {
    private let listener: Int32
    private let core: CompanionCore
    public let path: String
    private let lock = NSLock()
    private var stopped = false
    private var connections: Set<Connection> = []

    public init(path: String, core: CompanionCore) throws {
        self.path = path
        self.core = core
        signal(SIGPIPE, SIG_IGN)
        listener = try UnixSocket.listen(path: path)
    }

    public func start() {
        Thread.detachNewThread { [self] in
            while true {
                let fd = UnixSocket.accept(listener)
                if fd < 0 { return }
                let connection = Connection(fd: fd)
                let keep = lock.withLock { () -> Bool in
                    if stopped { return false }
                    connections.insert(connection)
                    return true
                }
                guard keep else { connection.close(); close(fd); return }
                serve(connection)
            }
        }
    }

    private func serve(_ connection: Connection) {
        enum Event: Sendable { case message(BridgeMessage, String?), closed }
        let (stream, continuation) = AsyncStream.makeStream(of: Event.self)
        // One task per connection drains the stream, so a connection's messages are handled in order.
        Task { [core] in
            for await event in stream {
                switch event {
                case .message(let message, let sha): await core.receive(message, sha256: sha, from: connection)
                case .closed: await core.disconnected(connection)
                }
            }
        }
        Thread.detachNewThread { [self] in
            connection.readLoop { message, sha in continuation.yield(.message(message, sha)) }
            continuation.yield(.closed)
            continuation.finish()
            lock.withLock { _ = connections.remove(connection) }
        }
    }

    /// Stops listening, closes every connection and removes the socket file.
    public func stop() {
        let open = lock.withLock { () -> [Connection] in
            stopped = true
            return Array(connections)
        }
        for connection in open { connection.close() }
        shutdown(listener, SHUT_RDWR)
        close(listener)
        unlink(path)
    }
}
