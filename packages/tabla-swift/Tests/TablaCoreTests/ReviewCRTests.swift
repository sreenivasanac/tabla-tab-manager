import Foundation
import Testing
@testable import TablaCore

/// Checks for defects found by the CodeRabbit review of Phase 2.
@Suite struct ReviewCR {
    @Test func aShareKeyInASpaceDescriptionLeavesNeitherInSyncNorInABackup() throws {
        let share = "https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42"
        let clock = "1766000000000:0000:dev0000a"
        let space: [String: JSONValue] = ["id": "S1", "state": 0, "title": "Notes", "description": .string("See \(share) and ordinary text"), "hlc": .string(clock),
                                          "fieldHlcs": ["title": .string(clock), "description": .string(clock), "state": .string(clock)]]
        let item = try SyncItem(store: .spaces, fields: space)
        let synced = String(decoding: try JSON.encode(item), as: UTF8.self)
        #expect(!synced.contains("SENTINELKEY42"))
        #expect(synced.contains("https://tabla.pragnyalabs.com/s/tok and ordinary text"))
        var library = Library(deviceId: "DEVICEA", profileLabel: "A")
        library.replace(withBackup: ["spaces": [.object(space)], "tabs": [], "spaceGroups": [], "tabGroups": []], libraryHlc: clock)
        let backup = String(decoding: try JSON.encode(library.backup(exportedAt: 1)), as: UTF8.self)
        #expect(!backup.contains("SENTINELKEY42"))
        #expect(backup.contains("and ordinary text"))
    }

    /// A write that stopped inside a record (a full disk) left a fragment without a line end. The
    /// retried record was appended straight onto it, and readers skipped the joined line for good.
    @Test func aRecordAppendedAfterAnIncompleteOneIsStillRead() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let a = FolderSyncStore(root: root, deviceId: "DEVICEA")
        let b = FolderSyncStore(root: root, deviceId: "DEVICEB")
        func item(_ id: String, _ n: Int) throws -> SyncItem { try SyncItem(store: .tabs, fields: tabFields(id: id, title: "Tab \(id)", hlc: "176600000000\(n):0000:dev0000a")) }
        try a.append([try item("T1", 1)])
        let handle = try FileHandle(forWritingTo: a.ownOpsFile)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(#"{"deviceId":"DEVICEA","hlc":"17660"#.utf8)) // the write that never finished
        try handle.close()
        try a.append([try item("T2", 2)])
        try a.append([try item("T3", 3)])
        var offsets: [String: UInt64] = [:]
        #expect(b.readNew(offsets: &offsets).map(\.entityId) == ["T1", "T2", "T3"])
        // A log that ends properly gets no empty line added.
        let text = try String(contentsOf: a.ownOpsFile, encoding: .utf8)
        #expect(!text.contains("\n\n"))
    }

    /// `close()` took the lock a writer holds across a socket write. With a peer that had stopped
    /// reading, the writer never returned and neither did close (nor the server stopping).
    @Test func closeReturnsWhileAWriterIsBlockedOnAPeerThatStoppedReading() throws {
        var fds: [Int32] = [0, 0]
        #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        defer { Darwin.close(fds[1]) }
        var on: Int32 = 1
        setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let connection = Connection(fd: fds[0])
        let reader = Thread { connection.readLoop { _, _ in } } // owns the descriptor, as in the server
        reader.start()
        let writing = DispatchSemaphore(value: 0)
        let writerDone = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            writing.signal()
            // Nobody reads the other end: the socket fills up and a write blocks.
            let big = BridgeMessage.domain(type: "status.get", id: "x", payload: ["filler": .string(String(repeating: "x", count: 200_000))])
            for _ in 0..<200 where connection.send(big) {}
            writerDone.signal()
        }
        writing.wait()
        Thread.sleep(forTimeInterval: 0.5)
        let closed = DispatchSemaphore(value: 0)
        Thread.detachNewThread { connection.close(); closed.signal() }
        #expect(closed.wait(timeout: .now() + 3) == .success, "close() must not wait for the blocked writer")
        #expect(writerDone.wait(timeout: .now() + 3) == .success, "the blocked writer is released by the close")
        #expect(connection.isClosed && !connection.send(.domain(type: "status.get", id: "y", payload: [:])))
    }

    /// Both endpoints sending large chunked messages simultaneously must both complete without deadlocking on writer locks.
    @Test func concurrentChunkedTransfersBothCompleteWithoutDeadlock() throws {
        var fds: [Int32] = [0, 0]
        #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        var on: Int32 = 1
        setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fds[1], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let a = Connection(fd: fds[0])
        let b = Connection(fd: fds[1])
        defer { a.close(); b.close() }
        let gotA = DispatchSemaphore(value: 0)
        let gotB = DispatchSemaphore(value: 0)
        Thread.detachNewThread { a.readLoop { msg, _ in if case .domain("status.get", "fromB", _) = msg { gotA.signal() } } }
        Thread.detachNewThread { b.readLoop { msg, _ in if case .domain("status.get", "fromA", _) = msg { gotB.signal() } } }
        let big = String(repeating: "z", count: 1_400_000)
        // Release both sends simultaneously so the test catches serialized or lock-held writers.
        let ready = DispatchSemaphore(value: 0)
        let go = DispatchSemaphore(value: 0)
        let finished = DispatchSemaphore(value: 0)
        final class SendResults: @unchecked Sendable {
            private let lock = NSLock()
            var sentA = false
            var sentB = false
            func setA(_ value: Bool) { lock.withLock { sentA = value } }
            func setB(_ value: Bool) { lock.withLock { sentB = value } }
        }
        let results = SendResults()
        Thread.detachNewThread {
            ready.signal()
            go.wait()
            results.setA(a.send(.domain(type: "status.get", id: "fromA", payload: ["pad": .string(big)])))
            finished.signal()
        }
        Thread.detachNewThread {
            ready.signal()
            go.wait()
            results.setB(b.send(.domain(type: "status.get", id: "fromB", payload: ["pad": .string(big)])))
            finished.signal()
        }
        ready.wait()
        ready.wait()
        go.signal()
        go.signal()
        #expect(finished.wait(timeout: .now() + 5) == .success)
        #expect(finished.wait(timeout: .now() + 5) == .success)
        #expect(results.sentA && results.sentB)
        #expect(gotA.wait(timeout: .now() + 5) == .success)
        #expect(gotB.wait(timeout: .now() + 5) == .success)
    }

    /// Overflowing the bounded outbound queue closes the connection instead of buffering without limit.
    @Test func overflowingOutboundQueueClosesConnection() throws {
        var fds: [Int32] = [0, 0]
        #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        defer { Darwin.close(fds[1]) }
        var on: Int32 = 1
        setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let connection = Connection(fd: fds[0], maxOutboxBytes: 400_000)
        let readerDone = DispatchSemaphore(value: 0)
        Thread.detachNewThread { connection.readLoop { _, _ in }; readerDone.signal() }
        let msg = BridgeMessage.domain(type: "status.get", id: "x", payload: ["filler": .string(String(repeating: "x", count: 150_000))])
        var rejected = false
        for _ in 0..<20 {
            if !connection.send(msg) { rejected = true; break }
        }
        #expect(rejected, "bounded outbound queue must reject and close once limit is exceeded")
        #expect(connection.isClosed)
        #expect(readerDone.wait(timeout: .now() + 3) == .success)
    }
}
