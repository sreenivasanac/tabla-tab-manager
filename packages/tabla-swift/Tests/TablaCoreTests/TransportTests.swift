import Foundation
import Testing
@testable import TablaCore

@Suite struct ChunkerTests {
    private func bigMessage(bytes: Int) -> Data {
        // Not compressible, not repeating: a wrong chunk order or a dropped byte changes the checksum.
        var generator = SystemRandomNumberGenerator()
        let filler = (0..<bytes).map { _ in UInt8.random(in: 97...122, using: &generator) }
        return Data(#"{"type":"library.syncSnapshot","id":"r1","payload":{"blob":""#.utf8) + Data(filler) + Data(#""}}"#.utf8)
    }

    private func assemble(_ frames: [BridgeMessage]) -> ChunkAssembler.Outcome? {
        var assembler = ChunkAssembler()
        var last: ChunkAssembler.Outcome?
        for frame in frames { last = assembler.accept(frame, nowMs: 0) }
        return last
    }

    @Test func aFiveMegabyteMessageSurvivesChunkingAndEveryFrameFitsTheLimit() throws {
        let message = bigMessage(bytes: 5 * 1024 * 1024)
        let frames = Chunker.frames(for: message, messageType: "library.syncSnapshot", transferId: "t1")
        #expect(frames.count == Int((Double(message.count) / Double(Tabla.bridgeChunkDataBytes)).rounded(.up)) + 2)
        for frame in frames { #expect(try frame.data().count <= Tabla.bridgeChunkBytes) }
        #expect(assemble(frames) == .complete(messageType: "library.syncSnapshot", data: message, sha256: JSON.sha256Hex(message)))
    }

    @Test func chunksMayArriveInAnyOrder() {
        let message = bigMessage(bytes: 600_000)
        var frames = Chunker.frames(for: message, messageType: "x", transferId: "t")
        let data = frames[1..<(frames.count - 1)].reversed()
        frames.replaceSubrange(1..<(frames.count - 1), with: data)
        #expect(assemble(frames) == .complete(messageType: "x", data: message, sha256: JSON.sha256Hex(message)))
    }

    @Test func aTamperedChunkIsRejectedByChecksum() {
        let message = bigMessage(bytes: 400_000)
        var frames = Chunker.frames(for: message, messageType: "x", transferId: "t")
        guard case .chunkData(let id, let index, let b64) = frames[2] else { Issue.record("expected data"); return }
        var bytes = Data(base64Encoded: b64)!
        bytes[10] ^= 0x01
        frames[2] = .chunkData(transferId: id, index: index, dataB64: bytes.base64EncodedString())
        #expect(assemble(frames) == .failed(transferId: "t", code: "ERR_CHECKSUM", message: "The transfer did not match its checksum"))
    }

    @Test func aMissingChunkIsRejectedAndNothingIsDelivered() {
        var frames = Chunker.frames(for: bigMessage(bytes: 400_000), messageType: "x", transferId: "t")
        frames.remove(at: 2)
        guard case .failed(_, let code, _) = assemble(frames) else { Issue.record("a transfer with a missing chunk completed"); return }
        #expect(code == "ERR_INCOMPLETE")
    }

    @Test func aTransferOverTheLimitIsRefusedAtBegin() {
        var assembler = ChunkAssembler()
        let outcome = assembler.accept(.chunkBegin(transferId: "t", messageType: "x", totalBytes: Tabla.bridgeMaxTransferBytes + 1, totalChunks: 200, sha256: "0"), nowMs: 0)
        #expect(outcome == .failed(transferId: "t", code: "ERR_FRAME_TOO_LARGE", message: "A transfer may be at most \(Tabla.bridgeMaxTransferBytes) bytes"))
        #expect(assembler.openTransfers == 0)
    }

    @Test func moreBytesThanAnnouncedAreRefused() {
        var assembler = ChunkAssembler()
        _ = assembler.accept(.chunkBegin(transferId: "t", messageType: "x", totalBytes: 4, totalChunks: 1, sha256: "0"), nowMs: 0)
        guard case .failed(_, let code, _) = assembler.accept(.chunkData(transferId: "t", index: 0, dataB64: Data("too many bytes".utf8).base64EncodedString()), nowMs: 0) else { Issue.record("oversized chunk accepted"); return }
        #expect(code == "ERR_FRAME_TOO_LARGE")
    }

    @Test func aTransferLeftHalfDoneTimesOutAndADisconnectForgetsIt() {
        var assembler = ChunkAssembler()
        _ = assembler.accept(.chunkBegin(transferId: "old", messageType: "x", totalBytes: 10, totalChunks: 1, sha256: "0"), nowMs: 0)
        _ = assembler.accept(.chunkBegin(transferId: "new", messageType: "x", totalBytes: 10, totalChunks: 1, sha256: "0"), nowMs: 29_000)
        #expect(assembler.expire(nowMs: 30_001) == ["old"])
        #expect(assembler.openTransfers == 1)
        assembler.reset()
        #expect(assembler.openTransfers == 0)
        // Its late chunk is then an error, not a silent restart.
        guard case .failed(_, let code, _) = assembler.accept(.chunkCommit(transferId: "new"), nowMs: 31_000) else { Issue.record("commit of a forgotten transfer was accepted"); return }
        #expect(code == "ERR_UNKNOWN_TRANSFER")
    }

    @Test func smallMessagesAreNotChunked() {
        #expect(!Chunker.needsChunking(Tabla.bridgeChunkThresholdBytes))
        #expect(Chunker.needsChunking(Tabla.bridgeChunkThresholdBytes + 1))
    }

    @Test func anyBytesComeBackTheSame() {
        // Property: for any payload and any chunk size, assemble(frames(x)) == x.
        var generator = SystemRandomNumberGenerator()
        for _ in 0..<60 {
            let length = Int.random(in: 0...5_000, using: &generator)
            let payload = Data((0..<length).map { _ in UInt8.random(in: 0...255, using: &generator) })
            let size = Int.random(in: 1...700, using: &generator)
            let frames = Chunker.frames(for: payload, messageType: "x", transferId: "p", chunkBytes: size)
            #expect(assemble(frames) == .complete(messageType: "x", data: payload, sha256: JSON.sha256Hex(payload)))
        }
    }
}

@Suite struct FramingTests {
    @Test func framesCrossAPipeWholeAndAnOversizedOneIsSkippedWithoutLosingStep() throws {
        var fds: [Int32] = [0, 0]
        #expect(pipe(&fds) == 0)
        defer { close(fds[0]) }
        let small = Data(#"{"a":1}"#.utf8)
        let large = Data(repeating: 0x41, count: 300_000)
        let writer = Thread { [fds] in
            FrameIO.write(fds[1], small)
            FrameIO.write(fds[1], large)
            FrameIO.write(fds[1], small)
            close(fds[1])
        }
        writer.start()
        guard case .frame(let first) = FrameIO.read(fds[0], maxBytes: 1000) else { Issue.record("first frame"); return }
        #expect(first == small)
        guard case .tooLarge(let n) = FrameIO.read(fds[0], maxBytes: 1000) else { Issue.record("the oversized frame was not reported"); return }
        #expect(n == 300_000)
        guard case .frame(let third) = FrameIO.read(fds[0], maxBytes: 1000) else { Issue.record("the stream lost step after an oversized frame"); return }
        #expect(third == small)
        guard case .closed = FrameIO.read(fds[0]) else { Issue.record("end of stream"); return }
    }

    @Test func aSocketIsOwnerOnlyAndASecondListenerIsRefused() throws {
        let dir = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("b.sock").path
        let listener = try UnixSocket.listen(path: path)
        defer { close(listener) }
        let mode = try #require(try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber)
        #expect(mode.intValue & 0o777 == 0o600)
        #expect(throws: (any Error).self) { try UnixSocket.listen(path: path) }
        let client = UnixSocket.connect(path: path)
        #expect(client >= 0)
        close(client)
        #expect(UnixSocket.connect(path: dir.appendingPathComponent("nobody.sock").path) == -1)
    }

    @Test func aStaleSocketFileIsReplaced() throws {
        let dir = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("b.sock").path
        close(try UnixSocket.listen(path: path)) // the file stays behind, nobody listens
        let again = try UnixSocket.listen(path: path)
        close(again)
    }

    @Test func aSocketPathTooLongForTheSystemIsAnErrorNotACrash() {
        let path = "/tmp/" + String(repeating: "x", count: 200) + ".sock"
        #expect(throws: (any Error).self) { try UnixSocket.listen(path: path) }
        #expect(UnixSocket.connect(path: path) == -1)
    }
}
