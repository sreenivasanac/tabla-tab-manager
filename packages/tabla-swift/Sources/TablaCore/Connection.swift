import Foundation

/// One end of a Tabla socket connection: the Mac app's side of a browser profile or of `tabla-mcp`,
/// or `tabla-mcp`'s side of the Mac app.
///
/// Outbound frames are appended to an ordered queue drained by a single dedicated writer thread, so
/// neither `send()` nor the read loop (sending `chunk.ack` / `chunk.error`) ever blocks on socket
/// back-pressure. That prevents deadlocks when both endpoints send large chunked transfers at once.
/// `close()` shuts the socket down and wakes the writer; the read loop waits for the writer to exit
/// before closing the descriptor.
public final class Connection: @unchecked Sendable, Hashable {
    public let id = UUID()
    private let fd: Int32
    private let lock = NSLock()
    private let writeCond = NSCondition()
    private let state = NSLock()
    private var closed = false
    /// The descriptor has been closed: its number may already be another socket's.
    private var released = false
    private var outbox: [Data] = []
    private var outboxBytes = 0
    private let maxOutboxBytes: Int
    private var writerStarted = false
    private var writerDone = false
    /// Chunked transfers the peer has not acknowledged yet, kept so a rejected one can be sent again.
    private var unacked: [String: (frames: [BridgeMessage], attempts: Int)] = [:]

    public init(fd: Int32, maxOutboxBytes: Int = Tabla.bridgeMaxTransferBytes * 2) {
        self.fd = fd
        self.maxOutboxBytes = maxOutboxBytes
    }

    public static func == (a: Connection, b: Connection) -> Bool { a.id == b.id }
    public func hash(into hasher: inout Hasher) { hasher.combine(id) }

    public var isClosed: Bool { state.withLock { closed } }

    private func enqueue(_ payloads: [Data]) -> Bool {
        guard !payloads.isEmpty else { return true }
        let addedBytes = payloads.reduce(0) { $0 + $1.count }
        var overflowed = false
        writeCond.lock()
        if isClosed {
            writeCond.unlock()
            return false
        }
        if addedBytes > maxOutboxBytes || outboxBytes > maxOutboxBytes - addedBytes {
            overflowed = true
        } else {
            outbox.append(contentsOf: payloads)
            outboxBytes += addedBytes
            if !writerStarted {
                writerStarted = true
                Thread.detachNewThread { [self] in self.writerLoop() }
            }
            writeCond.signal()
        }
        writeCond.unlock()
        // Close outside writeCond so lock ordering stays state -> release -> writeCond.
        if overflowed {
            close()
            return false
        }
        return true
    }

    private func writerLoop() {
        while true {
            writeCond.lock()
            while outbox.isEmpty && !isClosed { writeCond.wait() }
            if outbox.isEmpty {
                writerDone = true
                writeCond.broadcast()
                writeCond.unlock()
                return
            }
            let payload = outbox.removeFirst()
            outboxBytes = max(0, outboxBytes - payload.count)
            let shuttingDown = isClosed
            writeCond.unlock()
            if shuttingDown || !FrameIO.write(fd, payload) {
                close()
                writeCond.lock()
                outbox.removeAll()
                outboxBytes = 0
                writerDone = true
                writeCond.broadcast()
                writeCond.unlock()
                return
            }
        }
    }

    /// Queues one message to send, in chunks when it is large. Returns false when the peer is gone.
    @discardableResult
    public func send(_ message: BridgeMessage) -> Bool {
        guard let data = try? message.data() else { return false }
        guard Chunker.needsChunking(data.count) else { return enqueue([data]) }
        let transferId = UUID().uuidString
        let frames = Chunker.frames(for: data, messageType: message.type, transferId: transferId)
        let payloads = frames.compactMap { try? $0.data() }
        guard payloads.count == frames.count else { return false }
        lock.withLock {
            guard !isClosed else { return }
            unacked[transferId] = (frames, 0)
        }
        if !enqueue(payloads) {
            lock.withLock { unacked[transferId] = nil }
            return false
        }
        return true
    }

    /// The peer verified a transfer: forget it.
    public func acknowledged(_ transferId: String) { lock.withLock { unacked[transferId] = nil } }

    /// The peer rejected a transfer: send it again, a limited number of times.
    public func rejected(_ transferId: String) {
        let payloads: [Data]? = lock.withLock {
            guard var entry = unacked.removeValue(forKey: transferId), entry.attempts < Tabla.bridgeChunkRetries else { return nil }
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
            let encoded = frames.compactMap { try? $0.data() }
            guard encoded.count == frames.count else { return nil }
            unacked[retryId] = (frames, entry.attempts)
            return encoded
        }
        if let payloads { _ = enqueue(payloads) }
    }

    public func close() {
        state.lock()
        let shouldShutdown = !closed && !released
        if shouldShutdown {
            closed = true
            // Keep state locked through shutdown() so readLoop cannot release/reuse fd before it finishes.
            shutdown(fd, SHUT_RDWR)
        }
        state.unlock()
        if shouldShutdown {
            writeCond.lock()
            writeCond.broadcast()
            writeCond.unlock()
        }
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
        // Shutting the socket down first releases a writer blocked on a peer that stopped reading.
        close()
        writeCond.lock()
        outbox.removeAll()
        outboxBytes = 0
        writeCond.broadcast()
        while writerStarted && !writerDone { writeCond.wait() }
        writeCond.unlock()
        lock.lock()
        unacked.removeAll()
        state.withLock { closed = true; released = true; Darwin.close(fd) }
        lock.unlock()
    }
}
