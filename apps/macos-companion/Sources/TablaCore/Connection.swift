import Foundation

/// One end of a Tabla socket connection: the Mac app's side of a browser profile or of `tabla-mcp`,
/// or `tabla-mcp`'s side of the Mac app.
/// Writes are serialized by a lock; a large message is split into chunks here, so callers just send.
///
/// Two locks. `lock` serializes writers and guards the transfers awaiting acknowledgement; a writer
/// holds it across a socket write, which can block when the peer stops reading. `state` guards only
/// the two flags, and is never held across I/O, so `close()` can always shut the socket down and
/// with that wake a blocked writer. The descriptor itself is closed by the read loop, under both
/// locks, when no writer can be using it.
public final class Connection: @unchecked Sendable, Hashable {
    public let id = UUID()
    private let fd: Int32
    private let lock = NSLock()
    private let state = NSLock()
    private var closed = false
    /// The descriptor has been closed: its number may already be another socket's.
    private var released = false
    /// Chunked transfers the peer has not acknowledged yet, kept so a rejected one can be sent again.
    private var unacked: [String: (frames: [BridgeMessage], attempts: Int)] = [:]

    public init(fd: Int32) { self.fd = fd }

    public static func == (a: Connection, b: Connection) -> Bool { a.id == b.id }
    public func hash(into hasher: inout Hasher) { hasher.combine(id) }

    public var isClosed: Bool { state.withLock { closed } }

    private func writeLocked(_ message: BridgeMessage) -> Bool {
        guard !isClosed, let data = try? message.data() else { return false }
        return FrameIO.write(fd, data)
    }

    /// Sends one message, in chunks when it is large. Returns false when the peer is gone.
    @discardableResult
    public func send(_ message: BridgeMessage) -> Bool {
        guard let data = try? message.data() else { return false }
        lock.lock()
        defer { lock.unlock() }
        guard !isClosed else { return false }
        guard Chunker.needsChunking(data.count) else { return FrameIO.write(fd, data) }
        let transferId = UUID().uuidString
        let frames = Chunker.frames(for: data, messageType: message.type, transferId: transferId)
        unacked[transferId] = (frames, 0)
        return frames.allSatisfy { writeLocked($0) }
    }

    /// The peer verified a transfer: forget it.
    public func acknowledged(_ transferId: String) { lock.withLock { unacked[transferId] = nil } }

    /// The peer rejected a transfer: send it again, a limited number of times.
    public func rejected(_ transferId: String) {
        lock.lock()
        defer { lock.unlock() }
        guard var entry = unacked.removeValue(forKey: transferId), entry.attempts < Tabla.bridgeChunkRetries else { return }
        entry.attempts += 1
        let retryId = UUID().uuidString
        let frames = entry.frames.map { frame -> BridgeMessage in
            switch frame {
            case .chunkBegin(_, let type, let bytes, let chunks, let sha): .chunkBegin(transferId: retryId, messageType: type, totalBytes: bytes, totalChunks: chunks, sha256: sha)
            case .chunkData(_, let index, let data): .chunkData(transferId: retryId, index: index, dataB64: data)
            case .chunkCommit: .chunkCommit(transferId: retryId)
            default: frame
            }
        }
        unacked[retryId] = (frames, entry.attempts)
        _ = frames.allSatisfy { writeLocked($0) }
    }

    public func close() {
        state.lock()
        defer { state.unlock() }
        guard !closed, !released else { return }
        closed = true
        // shutdown() wakes the reader thread out of read(), and a writer out of a write the peer was
        // not taking; the reader then closes the descriptor.
        shutdown(fd, SHUT_RDWR)
    }

    /// Reads frames until the peer goes away, handing each whole message to `deliver` in order.
    /// Chunked transfers are verified and acknowledged here; `deliver` only ever sees complete messages.
    public func readLoop(deliver: (BridgeMessage, _ sha256: String?) -> Void) {
        var assembler = ChunkAssembler()
        let nowMs = { Int64(Date().timeIntervalSince1970 * 1000) }
        loop: while true {
            switch FrameIO.read(fd) {
            case .closed:
                break loop
            case .tooLarge(let bytes):
                send(.error(id: "", code: .frameTooLarge, message: "A frame of \(bytes) bytes is over the limit"))
            case .frame(let data):
                let message: BridgeMessage
                do { message = try BridgeMessage.parse(data) } catch {
                    let code = (error as? BridgeDecodingError)?.code ?? .badRequest
                    let id = (try? JSON.value(from: data))?["id"]?.stringValue ?? ""
                    send(.error(id: id, code: code, message: String(describing: error)))
                    continue
                }
                for stale in assembler.expire(nowMs: nowMs()) { send(.chunkError(transferId: stale, code: BridgeErrorCode.timeout.rawValue, message: "The transfer was not finished in time")) }
                switch message {
                case .chunkAck(let id): acknowledged(id)
                case .chunkError(let id, _, _): rejected(id)
                case .chunkBegin(let transferId, _, _, _, _), .chunkData(let transferId, _, _), .chunkCommit(let transferId):
                    switch assembler.accept(message, nowMs: nowMs()) {
                    case .complete(_, let whole, let sha):
                        do {
                            let inner = try BridgeMessage.parse(whole)
                            send(.chunkAck(transferId: transferId))
                            deliver(inner, sha)
                        } catch {
                            send(.chunkError(transferId: transferId, code: BridgeErrorCode.badRequest.rawValue, message: String(describing: error)))
                        }
                    case .failed(let id, let code, let text): send(.chunkError(transferId: id, code: code, message: text))
                    case .pending, .none: break
                    }
                default:
                    deliver(message, nil)
                }
            }
        }
        // The peer is gone (or only its sending side is). Shutting the socket down first releases a
        // writer blocked on a peer that no longer reads, which would otherwise hold `lock` for good.
        close()
        // No writer is mid-write while `lock` is held, and none starts once `closed` is set.
        lock.lock()
        unacked.removeAll()
        state.withLock { closed = true; released = true; Darwin.close(fd) }
        lock.unlock()
    }
}
