import Foundation
import TablaAI
import TablaCore
import TablaRuntime

public func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

/// A stand-in for the AI layer: keyword search per profile and canned answers, so the runtime's
/// tests need no model. It records which profile each search and index call was for.
public actor FakeAI: AIProviding {
    public var docs: [String: [SearchDoc]] = [:]
    public var name = "Suggested name"
    public var classification: AIClassification = .classified(kind: "knowledge", confidence: 0.93, rationale: "Mostly reference pages", provider: .appleIntelligence)
    public var moves: [AIMove] = []
    /// How many times each profile was indexed, and whether indexing still reports nothing embedded
    /// (the language model for search by meaning had not arrived when the library was indexed).
    public var indexCalls: [String: Int] = [:]
    public var nothingEmbedded = false
    public init() {}
    public func setNothingEmbedded(_ value: Bool) { nothingEmbedded = value }

    public func setMoves(_ moves: [AIMove]) { self.moves = moves }
    /// Whether this stand-in has an on-device model. Without one it still answers (as a real engine with a cloud key would).
    public var onDevice = true
    public func setOnDevice(_ value: Bool) { onDevice = value }
    public var asked = 0
    public func capabilities() async -> BridgeCapabilities { BridgeCapabilities(foundationModels: onDevice, localEmbeddings: true, byoLlmConfigured: !onDevice) }
    public func suggestSpaceName(_ space: AISpace) async throws -> (title: String, provider: AIProviderName) { asked += 1; return (name, onDevice ? .appleIntelligence : .anthropic) }
    /// The Spaces handed to `classify`, as they were handed over.
    public var classified: [AISpace] = []
    public func classify(_ space: AISpace) async throws -> AIClassification { asked += 1; classified.append(space); return classification }
    public func suggestMoves(in space: AISpace, candidates: [AISpace], mode: AIMoveMode) async throws -> (moves: [AIMove], provider: AIProviderName) {
        (moves.filter { move in space.tabs.contains { $0.id == move.tabId } }, .appleIntelligence)
    }
    public func index(profile: String, docs: [SearchDoc]) async { self.docs[profile] = docs; indexCalls[profile, default: 0] += 1 }
    public func search(profile: String, query: String, limit: Int) async -> SearchOutcome {
        let words = query.lowercased().split(separator: " ")
        let hits = (docs[profile] ?? []).filter { doc in words.contains { doc.title.lowercased().contains($0) } }.prefix(limit).map { SearchHit(id: $0.id, spaceId: $0.spaceId, score: 1) }
        return SearchOutcome(hits: Array(hits), mode: "hybrid")
    }
    public func indexStatus(profile: String) async -> (indexed: Int, total: Int) { (nothingEmbedded ? 0 : docs[profile]?.count ?? 0, docs[profile]?.count ?? 0) }
}

/// The real clock plus an offset a test can push forward (to let an approval expire).
public final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var offset: Int64 = 0
    public init() {}
    public func now() -> Int64 { lock.withLock { nowMs() + offset } }
    public func advance(ms: Int64) { lock.withLock { offset += ms } }
}

/// A temporary Mac-app data folder, a socket in a short path, and a running core and server.
public final class Rig: @unchecked Sendable {
    public let home: URL
    public let socketPath: String
    public let ai = FakeAI()
    public let clock = TestClock()
    public private(set) var core: CompanionCore
    public private(set) var server: SocketServer?
    private let requestTimeoutMs: Int
    private let remoteDeltaBatchBytes: Int?

    public init(requestTimeoutMs: Int = 5_000, start: Bool = true, remoteDeltaBatchBytes: Int? = nil) throws {
        // Unix socket paths are short: keep the whole rig under /tmp.
        home = URL(fileURLWithPath: "/tmp/tabla-rig-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        socketPath = home.appendingPathComponent("b.sock").path
        self.requestTimeoutMs = requestTimeoutMs
        self.remoteDeltaBatchBytes = remoteDeltaBatchBytes
        core = Rig.makeCore(home: home, clock: clock, ai: ai, requestTimeoutMs: requestTimeoutMs, batchBytes: remoteDeltaBatchBytes)
        if start { try startServer() }
    }

    public func startServer() throws {
        let server = try SocketServer(path: socketPath, core: core)
        server.start()
        self.server = server
    }

    /// Stops the Mac app's side as a quit or a crash would. With `fresh`, the next start is a new process's core.
    public func stopServer(fresh: Bool = false) {
        server?.stop()
        server = nil
        if fresh { core = Rig.makeCore(home: home, clock: clock, ai: ai, requestTimeoutMs: requestTimeoutMs, batchBytes: remoteDeltaBatchBytes) }
    }

    private static func makeCore(home: URL, clock: TestClock, ai: FakeAI, requestTimeoutMs: Int, batchBytes: Int?) -> CompanionCore {
        var options = RuntimeOptions(supportDirectory: home.appendingPathComponent("support"), icloudDrive: nil, now: { clock.now() }, requestTimeoutMs: requestTimeoutMs)
        if let batchBytes { options.remoteDeltaBatchBytes = batchBytes }
        return CompanionCore(options: options, ai: ai)
    }

    public var supportDirectory: URL { home.appendingPathComponent("support") }

    public func cleanUp() {
        server?.stop()
        try? FileManager.default.removeItem(at: home)
    }

    public var environment: [String: String] {
        var env = ProcessInfo.processInfo.environment
        env["TABLA_SOCKET_PATH"] = socketPath
        env["TABLA_HOME"] = supportDirectory.path
        return env
    }
}

/// Where SwiftPM put the built executables: beside the test bundle.
public func builtProduct(_ name: String, dso: UnsafeRawPointer = #dsohandle) -> URL {
    // The test bundle this code is loaded from sits in the products folder
    // (…/Debug/X.xctest/Contents/MacOS/X): walk up from it to the executable.
    var info = Dl_info()
    guard dladdr(dso, &info) != 0, let image = info.dli_fname else { fatalError("cannot locate the test bundle") }
    var dir = URL(fileURLWithPath: String(cString: image)).resolvingSymlinksInPath().deletingLastPathComponent()
    for _ in 0..<6 {
        let candidate = dir.appendingPathComponent(name)
        if FileManager.default.isExecutableFile(atPath: candidate.path) { return candidate }
        dir = dir.deletingLastPathComponent()
    }
    fatalError("\(name) was not built beside the tests (looked up from \(String(cString: image)))")
}

/// A stand-in for the extension's end of the bridge. It speaks the real frame protocol, either
/// straight to the socket or through a running `tabla-bridge` process (as the browser would), and
/// keeps everything it receives so a test can wait for a particular message.
public final class Peer: @unchecked Sendable {
    private let readFd: Int32
    private let writeFd: Int32
    public let process: Process?
    private let condition = NSCondition()
    private var inbox: [BridgeMessage] = []
    private var closed = false
    private var counter = 0
    /// The largest frame this peer wrote, in bytes.
    public private(set) var largestFrameSent = 0
    /// Chunked transfers received from the other side, as `(messageType, bytes)`.
    public private(set) var chunkedReceived: [(String, Int)] = []
    /// Answers to give automatically to requests from the Mac app, by message type.
    public var autoReplies: [String: @Sendable (JSONValue) -> BridgeMessage?] = [:]
    private let exited = DispatchSemaphore(value: 0)

    /// Connects straight to the Mac app's socket.
    public init(socketPath: String) throws {
        let fd = UnixSocket.connect(path: socketPath)
        guard fd >= 0 else { throw CocoaError(.fileNoSuchFile) }
        readFd = fd
        writeFd = fd
        process = nil
        startReading()
    }

    /// Starts the real `tabla-bridge` and talks to it over its stdio, as the browser does.
    public init(bridge executable: URL, environment: [String: String]) throws {
        let process = Process()
        process.executableURL = executable
        process.environment = environment
        let toBridge = Pipe(), fromBridge = Pipe()
        process.standardInput = toBridge
        process.standardOutput = fromBridge
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [exited] _ in exited.signal() }
        try process.run()
        readFd = fromBridge.fileHandleForReading.fileDescriptor
        writeFd = toBridge.fileHandleForWriting.fileDescriptor
        // The pipe objects own the descriptors: keep them alive as long as the peer.
        pipes = [toBridge, fromBridge]
        self.process = process
        startReading()
    }
    private var pipes: [Pipe] = []

    private func startReading() {
        signal(SIGPIPE, SIG_IGN)
        Thread.detachNewThread { [self] in
            var assembler = ChunkAssembler()
            reading: while true {
                switch FrameIO.read(readFd) {
                case .closed: break reading
                case .tooLarge: continue
                case .frame(let data):
                    guard let message = try? BridgeMessage.parse(data) else { continue }
                    switch message {
                    case .chunkBegin(let id, _, _, _, _), .chunkData(let id, _, _), .chunkCommit(let id):
                        switch assembler.accept(message, nowMs: nowMs()) {
                        case .complete(let type, let whole, _):
                            sendRaw(.chunkAck(transferId: id))
                            condition.withLock { chunkedReceived.append((type, whole.count)) }
                            if let inner = try? BridgeMessage.parse(whole) { deliver(inner) }
                        case .failed(let tid, let code, let text): sendRaw(.chunkError(transferId: tid, code: code, message: text))
                        default: break
                        }
                    default: deliver(message)
                    }
                }
            }
            condition.withLock { closed = true; condition.broadcast() }
        }
    }

    private func deliver(_ message: BridgeMessage) {
        if case .domain(let type, let id, let payload) = message, let reply = condition.withLock({ autoReplies[type] }) {
            if let answer = reply(payload) {
                // The answer carries the id of the request it answers.
                switch answer {
                case .domain(let t, _, let p): send(.domain(type: t, id: id, payload: p))
                case .error(_, let code, let text): send(.error(id: id, code: code, message: text))
                default: send(answer)
                }
            }
        }
        condition.withLock { inbox.append(message); condition.broadcast() }
    }

    @discardableResult
    private func sendRaw(_ message: BridgeMessage) -> Bool {
        guard let data = try? message.data() else { return false }
        return condition.withLock {
            largestFrameSent = max(largestFrameSent, data.count)
            return FrameIO.write(writeFd, data)
        }
    }

    /// Sends a message the way the extension does: whole when small, in chunks when large.
    @discardableResult
    public func send(_ message: BridgeMessage) -> Bool {
        guard let data = try? message.data() else { return false }
        guard Chunker.needsChunking(data.count) else { return sendRaw(message) }
        return Chunker.frames(for: data, messageType: message.type, transferId: UUID().uuidString).allSatisfy { sendRaw($0) }
    }

    /// Sends frames exactly as given (to leave a transfer half done, or send one unchunked).
    @discardableResult
    public func sendFrames(_ frames: [BridgeMessage]) -> Bool { frames.allSatisfy { sendRaw($0) } }

    /// Writes raw bytes as one frame, whatever their size.
    @discardableResult
    public func sendBytes(_ data: Data) -> Bool { condition.withLock { FrameIO.write(writeFd, data) } }

    public func hello(deviceId: String, profileLabel: String) {
        send(.hello(.init(role: .extension, deviceId: deviceId, profileLabel: profileLabel)))
    }

    /// Waits for the first message (not yet taken) that `match` accepts, and takes it.
    public func next(timeout: TimeInterval = 10, where match: (BridgeMessage) -> Bool) -> BridgeMessage? {
        let deadline = Date().addingTimeInterval(timeout)
        condition.lock()
        defer { condition.unlock() }
        while true {
            if let index = inbox.firstIndex(where: match) { return inbox.remove(at: index) }
            if closed || !condition.wait(until: deadline) { return inbox.firstIndex(where: match).map { inbox.remove(at: $0) } }
        }
    }

    /// Sends a request and waits for its reply or error.
    public func request(_ type: String, _ payload: JSONValue, timeout: TimeInterval = 20) -> BridgeMessage? {
        let id = condition.withLock { () -> String in
            counter += 1
            return "p\(counter)"
        }
        guard send(.domain(type: type, id: id, payload: payload)) else { return nil }
        return next(timeout: timeout) { message in
            switch message {
            case .domain("reply", id, _), .error(id, _, _): true
            default: false
            }
        }
    }

    public func received(_ match: (BridgeMessage) -> Bool) -> Int { condition.withLock { inbox.filter(match).count } }

    private var didClose = false

    /// Ends the connection. Safe to call twice: a second close must do nothing, because by then the
    /// descriptor's number may belong to another test's socket, which it would shut.
    public func close() {
        let already = condition.withLock { () -> Bool in defer { didClose = true }; return didClose }
        if already { return }
        if let process {
            pipes.first?.fileHandleForWriting.closeFile() // closing stdin is how the browser ends the host
            // Signalled by the termination handler set before launch. (`waitUntilExit` spins a run loop
            // and was seen to wait forever on a test thread after the bridge had already gone.)
            if exited.wait(timeout: .now() + 10) == .timedOut { process.terminate() }
        } else {
            shutdown(readFd, SHUT_RDWR)
            Darwin.close(readFd)
        }
    }
}

/// Synthetic library content, never real browsing.
public enum Synthetic {
    public static func hlc(_ n: Int, device: String = "dev0000a") -> String { HLC.format(epochMs: 1_766_000_000_000 + Int64(n), counter: 0, deviceId8: device) }

    public static func space(_ id: String, title: String, kind: String = "work", n: Int = 0, temporary: Bool = false) -> JSONValue {
        let clock = JSONValue.string(hlc(n))
        return [
            "id": .string(id), "state": 0, "groupId": .null, "title": .string(title), "color": "blue", "order": .int(Int64(n)), "isTemporary": .bool(temporary), "spaceKind": .string(kind),
            "spaceKindSource": "default", "koshaSyncEnabled": false, "createdAt": 1, "hlc": clock,
            "fieldHlcs": ["state": clock, "groupId": clock, "title": clock, "color": clock, "order": clock, "isTemporary": clock, "spaceKind": clock, "spaceKindSource": clock, "koshaSyncEnabled": clock, "createdAt": clock],
        ]
    }

    public static func tab(_ id: String, space: String, title: String, url: String? = nil, n: Int = 0, filler: Int = 0) -> JSONValue {
        let clock = JSONValue.string(hlc(n))
        let address = url ?? "https://example.com/\(id)"
        return [
            "id": .string(id), "state": 0, "spaceId": .string(space), "url": .string(address), "strictUrlKey": .string(address), "looseUrlKey": .string(address),
            "title": .string(filler > 0 ? title + " " + String(repeating: "x", count: filler) : title), "order": .int(Int64(n)), "pinned": false, "pinnedScope": "window", "keepRunning": false, "hlc": clock,
            "fieldHlcs": ["state": clock, "spaceId": clock, "url": clock, "strictUrlKey": clock, "looseUrlKey": clock, "title": clock, "order": clock, "pinned": clock, "pinnedScope": clock, "keepRunning": clock],
        ]
    }

    public static func backup(spaces: [JSONValue], tabs: [JSONValue]) -> JSONValue {
        ["schemaVersion": 1, "app": "tabla", "exportedAt": 1, "deviceId8": "dev0000a", "profileLabel": "Test", "spaceGroups": [], "spaces": .array(spaces), "tabs": .array(tabs), "tabGroups": []]
    }

    /// A snapshot message whose JSON is at least `bytes` long.
    public static func snapshot(tabs count: Int, atLeast bytes: Int, libraryHlc: String = hlc(9_999)) -> JSONValue {
        let filler = max(0, bytes / count - 420)
        let tabs = (0..<count).map { tab("T\($0)", space: "S1", title: "Tab \($0)", n: $0, filler: filler) }
        return ["libraryHlc": .string(libraryHlc), "backup": backup(spaces: [space("S1", title: "Big space")], tabs: tabs)]
    }
}
