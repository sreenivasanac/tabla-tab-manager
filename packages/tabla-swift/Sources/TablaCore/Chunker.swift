import Foundation

/// Splits one large message into chunk frames, and puts them back together on the other side.
/// Byte-compatible with `apps/extension/src/bridge/chunker.ts`.
public enum Chunker {
    /// True when a message of this many bytes must travel in chunks.
    public static func needsChunking(_ byteCount: Int) -> Bool { byteCount > Tabla.bridgeChunkThresholdBytes }

    /// The frames that carry `message` (the UTF-8 JSON of one bridge message): begin, data…, commit.
    public static func frames(for message: Data, messageType: String, transferId: String, chunkBytes: Int = Tabla.bridgeChunkDataBytes) -> [BridgeMessage] {
        let total = message.count
        let count = max(1, Int((Double(total) / Double(chunkBytes)).rounded(.up)))
        var out: [BridgeMessage] = [.chunkBegin(transferId: transferId, messageType: messageType, totalBytes: total, totalChunks: count, sha256: JSON.sha256Hex(message))]
        out.reserveCapacity(count + 2)
        for index in 0..<count {
            let start = message.startIndex + index * chunkBytes
            let end = min(start + chunkBytes, message.endIndex)
            out.append(.chunkData(transferId: transferId, index: index, dataB64: message[start..<end].base64EncodedString()))
        }
        out.append(.chunkCommit(transferId: transferId))
        return out
    }
}

/// Collects the chunks of incoming transfers. A transfer is handed over only after its length,
/// chunk count and SHA-256 all match what `chunk.begin` announced.
public struct ChunkAssembler: Sendable {
    public enum Outcome: Sendable, Equatable {
        /// More frames are expected.
        case pending
        /// Verified: the bytes of the original message, and the checksum they were verified against.
        case complete(messageType: String, data: Data, sha256: String)
        case failed(transferId: String, code: String, message: String)
    }

    private struct Transfer: Sendable {
        var messageType: String
        var totalBytes: Int
        var totalChunks: Int
        var sha256: String
        var parts: [Int: Data] = [:]
        var received = 0
        var startedAtMs: Int64
    }

    private var transfers: [String: Transfer] = [:]
    public init() {}

    public var openTransfers: Int { transfers.count }

    /// Feeds one frame. Frames that are not chunk frames return nil.
    public mutating func accept(_ frame: BridgeMessage, nowMs: Int64) -> Outcome? {
        switch frame {
        case .chunkBegin(let id, let messageType, let totalBytes, let totalChunks, let sha):
            guard totalBytes >= 0, totalBytes <= Tabla.bridgeMaxTransferBytes else {
                return .failed(transferId: id, code: BridgeErrorCode.frameTooLarge.rawValue, message: "A transfer may be at most \(Tabla.bridgeMaxTransferBytes) bytes")
            }
            guard totalChunks >= 1, totalChunks <= totalBytes / 1 + 1 else { return .failed(transferId: id, code: BridgeErrorCode.badRequest.rawValue, message: "Bad chunk count") }
            transfers[id] = Transfer(messageType: messageType, totalBytes: totalBytes, totalChunks: totalChunks, sha256: sha, startedAtMs: nowMs)
            return .pending
        case .chunkData(let id, let index, let b64):
            guard var t = transfers[id] else { return .failed(transferId: id, code: "ERR_UNKNOWN_TRANSFER", message: "No transfer with this id is open") }
            guard index >= 0, index < t.totalChunks, let data = Data(base64Encoded: b64) else {
                transfers[id] = nil
                return .failed(transferId: id, code: BridgeErrorCode.badRequest.rawValue, message: "Bad chunk")
            }
            if let old = t.parts[index] { t.received -= old.count }
            t.received += data.count
            guard t.received <= t.totalBytes else {
                transfers[id] = nil
                return .failed(transferId: id, code: BridgeErrorCode.frameTooLarge.rawValue, message: "More bytes arrived than were announced")
            }
            t.parts[index] = data
            transfers[id] = t
            return .pending
        case .chunkCommit(let id):
            guard let t = transfers.removeValue(forKey: id) else { return .failed(transferId: id, code: "ERR_UNKNOWN_TRANSFER", message: "No transfer with this id is open") }
            guard t.parts.count == t.totalChunks else { return .failed(transferId: id, code: "ERR_INCOMPLETE", message: "\(t.totalChunks - t.parts.count) chunks are missing") }
            var joined = Data(capacity: t.totalBytes)
            for index in 0..<t.totalChunks { joined.append(t.parts[index]!) }
            guard joined.count == t.totalBytes, JSON.sha256Hex(joined) == t.sha256 else { return .failed(transferId: id, code: "ERR_CHECKSUM", message: "The transfer did not match its checksum") }
            return .complete(messageType: t.messageType, data: joined, sha256: t.sha256)
        default:
            return nil
        }
    }

    /// Drops transfers that began longer ago than the timeout and returns their ids.
    public mutating func expire(nowMs: Int64, timeoutMs: Int = Tabla.bridgeTransferTimeoutMs) -> [String] {
        let stale = transfers.filter { nowMs - $0.value.startedAtMs > Int64(timeoutMs) }.map(\.key)
        for id in stale { transfers[id] = nil }
        return stale
    }

    /// Forgets everything half-received: the other end went away.
    public mutating func reset() { transfers.removeAll() }
}
