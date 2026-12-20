import Foundation
import TablaAI
import TablaCore

public struct RuntimeOptions: Sendable {
    /// `~/Library/Application Support/Tabla`, or a temporary folder in tests.
    public var supportDirectory: URL
    /// iCloud Drive's folder when this Mac has one.
    public var icloudDrive: URL?
    public var now: @Sendable () -> Int64
    /// How long the Mac app waits for the extension to answer a request.
    public var requestTimeoutMs: Int
    /// About how many encoded bytes of another device's changes go to the browser in one request.
    public var remoteDeltaBatchBytes = Tabla.remoteDeltaBatchBytes

    public init(supportDirectory: URL = Tabla.supportDirectory(), icloudDrive: URL? = RuntimeOptions.defaultICloudDrive(), now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }, requestTimeoutMs: Int = Tabla.bridgeRpcTimeoutMs) {
        self.supportDirectory = supportDirectory
        self.icloudDrive = icloudDrive
        self.now = now
        self.requestTimeoutMs = requestTimeoutMs
    }

    public static func defaultICloudDrive() -> URL? {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Mobile Documents/com~apple~CloudDocs", isDirectory: true)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
}

/// A browser profile as the menu bar and `--status` show it.
public struct ProfileSummary: Sendable, Equatable, Codable {
    public var deviceId: String
    public var deviceId8: String
    public var profileLabel: String
    public var connected: Bool
    public var libraryHlc: String
    public var spaces: Int
    public var tabs: Int
    public var lastActiveAt: Int64
    public var lastSnapshotSha256: String?
    public var folderSync: FolderSyncSetting?
    public var lastFolderSyncAt: Int64?
    public var folderSyncError: String?
    public var lastBackupAt: Int64?
    public var lastBackupPath: String?
    public var indexed: Int
    public var indexTotal: Int

    public init(deviceId: String, deviceId8: String, profileLabel: String, connected: Bool, libraryHlc: String, spaces: Int, tabs: Int, lastActiveAt: Int64, lastSnapshotSha256: String?,
                folderSync: FolderSyncSetting?, lastFolderSyncAt: Int64?, folderSyncError: String?, lastBackupAt: Int64?, lastBackupPath: String?, indexed: Int, indexTotal: Int) {
        self.deviceId = deviceId; self.deviceId8 = deviceId8; self.profileLabel = profileLabel; self.connected = connected; self.libraryHlc = libraryHlc
        self.spaces = spaces; self.tabs = tabs; self.lastActiveAt = lastActiveAt; self.lastSnapshotSha256 = lastSnapshotSha256
        self.folderSync = folderSync; self.lastFolderSyncAt = lastFolderSyncAt; self.folderSyncError = folderSyncError
        self.lastBackupAt = lastBackupAt; self.lastBackupPath = lastBackupPath; self.indexed = indexed; self.indexTotal = indexTotal
    }
}

public struct CompanionSnapshot: Sendable, Equatable, Codable {
    public var version: String
    public var capabilities: BridgeCapabilities
    public var profiles: [ProfileSummary]
    public var mcpClients: Int

    public init(version: String, capabilities: BridgeCapabilities, profiles: [ProfileSummary], mcpClients: Int) {
        self.version = version
        self.capabilities = capabilities
        self.profiles = profiles
        self.mcpClients = mcpClients
    }
}

struct BridgeFailure: Error, Sendable {
    var code: BridgeErrorCode
    var message: String
}

/// The Mac app without its window: every browser profile's library, the connections to the
/// extension and to `tabla-mcp`, folder sync, backups and the approval gate. One actor, so two
/// profiles and two callers can never interleave inside a change.
public actor CompanionCore {
    struct Profile {
        var library: Library
        var connection: Connection?
        var lastActiveAt: Int64
        var state: ProfileState
        var lastSnapshotSha256: String?
        /// The library revision the browser last reported in an MCP answer. It can be ahead of `library`,
        /// whose records arrive with the next delta; it is never written into `library`, so a revision
        /// read from there always belongs to the records beside it.
        var browserRevision: String?
        /// Incremented on every snapshot replacement or applied/accepted record change so stale approvals are refused even when libraryHlc does not move.
        var mutationEpoch: UInt64 = 0
        var reindex: Task<Void, Never>?
        var save: Task<Void, Never>?
    }

    let options: RuntimeOptions
    let ai: any AIProviding
    let store: ProfileStore
    var config: CompanionConfig
    var profiles: [String: Profile] = [:]
    var deviceOf: [Connection: String] = [:]
    var mcpClients: Set<Connection> = []
    var pending: [String: CheckedContinuation<JSONValue, any Error>] = [:]
    var gate = ApprovalGate()
    var proposalHandler: (@Sendable (ApprovalGate.Proposal) -> Void)?
    var changeHandler: (@Sendable () -> Void)?
    var folderPicker: (@Sendable () async -> URL?)?
    var requestCounter = 0
    /// Profiles with a folder pull in flight, and those asked to pull again once it ends.
    var pulling: Set<String> = []
    var pullAgain: Set<String> = []
    /// Profiles whose search index is being rebuilt.
    var indexing: Set<String> = []

    public init(options: RuntimeOptions = RuntimeOptions(), ai: any AIProviding) {
        self.options = options
        self.ai = ai
        store = ProfileStore(root: options.supportDirectory)
        config = store.loadConfig()
        // Cached libraries let read-only MCP tools and search answer while the browser is closed.
        for (library, lastActiveAt) in store.loadLibraries() {
            profiles[library.deviceId] = Profile(library: library, lastActiveAt: lastActiveAt, state: store.loadState(library.deviceId))
        }
    }

    // MARK: Hooks the app sets

    /// Called when a change needs a person's approval: the app shows its approval window.
    public func onProposal(_ handler: @escaping @Sendable (ApprovalGate.Proposal) -> Void) { proposalHandler = handler }
    /// Called whenever something the menu bar shows has changed.
    public func onChange(_ handler: @escaping @Sendable () -> Void) { changeHandler = handler }
    /// Opens the Mac folder picker for "Choose folder…".
    public func setFolderPicker(_ picker: @escaping @Sendable () async -> URL?) { folderPicker = picker }

    /// Builds the search index of every cached profile (call once after start).
    public func warmUp() async {
        for id in profiles.keys { await reindexNow(id) }
    }

    // MARK: Connections

    func receive(_ message: BridgeMessage, sha256: String?, from connection: Connection) async {
        switch message {
        case .hello(let hello):
            await handleHello(hello, from: connection)
        case .error(let id, let code, let text):
            pending.removeValue(forKey: id)?.resume(throwing: BridgeFailure(code: code, message: text))
        case .domain(let type, let id, let payload):
            if type == "reply" || type == "mcp.response" {
                pending.removeValue(forKey: id)?.resume(returning: payload)
                return
            }
            if mcpClients.contains(connection) {
                // `TablaCompanion --status` and `--dump` ask the running app what it holds.
                if type == "status.get" {
                    let snapshot = await self.snapshot()
                    connection.send(.reply(id: id, (try? JSON.value(from: JSON.encode(snapshot))) ?? .null))
                    return
                }
                guard type == "mcp.call" else { connection.send(.error(id: id, code: .badRequest, message: "tabla-mcp may only send mcp.call")); return }
                // A tool call may wait on the extension: it runs beside the connection's queue, not in it.
                Task { await self.answerMcp(id: id, payload: payload, on: connection) }
                return
            }
            guard let deviceId = deviceOf[connection] else {
                connection.send(.error(id: id, code: .badRequest, message: "Say hello first"))
                return
            }
            profiles[deviceId]?.lastActiveAt = options.now()
            switch type {
            case "library.syncSnapshot", "library.delta", "status.get", "backup.write":
                // Changes to the library are applied in arrival order.
                await answer(id: id, on: connection) { try await self.handleQuick(type: type, payload: payload, sha256: sha256 ?? JSON.sha256Hex((try? message.data()) ?? Data()), deviceId: deviceId) }
            default:
                // AI, search and folder set-up can take seconds: they must not hold up the library.
                Task { await self.answer(id: id, on: connection) { try await self.handleSlow(type: type, payload: payload, deviceId: deviceId) } }
            }
        default:
            break
        }
    }

    private func handleHello(_ hello: BridgeMessage.Hello, from connection: Connection) async {
        var capabilities = await ai.capabilities()
        capabilities.icloudAvailable = options.icloudDrive != nil
        let mine = BridgeMessage.hello(.init(role: .companion, deviceId: "companion", profileLabel: Tabla.appName, capabilities: capabilities, version: Tabla.companionVersion))
        if hello.role == .mcp {
            mcpClients.insert(connection)
            connection.send(mine)
            changeHandler?()
            return
        }
        guard ProfileStore.isSafeDeviceId(hello.deviceId) else {
            connection.send(.error(id: "", code: .badRequest, message: "This device id cannot be used"))
            return
        }
        // A profile that reconnects replaces its old connection; another profile's connection is untouched.
        if let old = profiles[hello.deviceId]?.connection, old != connection { deviceOf[old] = nil; old.close() }
        var profile = profiles[hello.deviceId] ?? Profile(library: Library(deviceId: hello.deviceId, profileLabel: hello.profileLabel), lastActiveAt: options.now(), state: store.loadState(hello.deviceId))
        profile.connection = connection
        profile.library.profileLabel = hello.profileLabel
        profile.lastActiveAt = options.now()
        profiles[hello.deviceId] = profile
        deviceOf[connection] = hello.deviceId
        connection.send(mine)
        changeHandler?()
    }

    func disconnected(_ connection: Connection) {
        mcpClients.remove(connection)
        if let deviceId = deviceOf.removeValue(forKey: connection), profiles[deviceId]?.connection == connection {
            profiles[deviceId]?.connection = nil
        }
        changeHandler?()
    }

    private func answer(id: String, on connection: Connection, _ work: () async throws -> JSONValue) async {
        do {
            connection.send(.reply(id: id, try await work()))
        } catch let failure as BridgeFailure {
            connection.send(.error(id: id, code: failure.code, message: failure.message))
        } catch let error as AIError {
            switch error {
            case .unavailable(let why): connection.send(.error(id: id, code: .aiUnavailable, message: why))
            case .rateLimited: connection.send(.error(id: id, code: .unavailable, message: error.description))
            case .failed(let why): connection.send(.error(id: id, code: .internal, message: why))
            }
        } catch {
            connection.send(.error(id: id, code: .internal, message: String(describing: error)))
        }
    }

    /// Sends a request to a browser profile's extension and waits for its answer.
    func request(_ deviceId: String, type: String, payload: JSONValue) async throws -> JSONValue {
        guard let connection = profiles[deviceId]?.connection, !connection.isClosed else {
            throw BridgeFailure(code: .unavailable, message: "Open your browser to apply changes")
        }
        requestCounter += 1
        let id = "c\(requestCounter)-\(UUID().uuidString.prefix(8))"
        let timeout = options.requestTimeoutMs
        return try await withCheckedThrowingContinuation { continuation in
            pending[id] = continuation
            guard connection.send(.domain(type: type, id: id, payload: payload)) else {
                pending.removeValue(forKey: id)?.resume(throwing: BridgeFailure(code: .unavailable, message: "Open your browser to apply changes"))
                return
            }
            Task {
                try? await Task.sleep(for: .milliseconds(timeout))
                self.timeOut(id)
            }
        }
    }

    private func timeOut(_ id: String) {
        pending.removeValue(forKey: id)?.resume(throwing: BridgeFailure(code: .timeout, message: "The browser did not answer in time"))
    }

    // MARK: Requests from the extension

    private func handleQuick(type: String, payload: JSONValue, sha256: String, deviceId: String) async throws -> JSONValue {
        switch type {
        case "library.syncSnapshot":
            guard let backup = payload["backup"], backup.objectValue != nil else { throw BridgeFailure(code: .badRequest, message: "library.syncSnapshot needs backup") }
            let hlc = payload["libraryHlc"]?.stringValue ?? ""
            let before = profiles[deviceId]!.library
            profiles[deviceId]!.library.replace(withBackup: backup, libraryHlc: hlc)
            profiles[deviceId]!.mutationEpoch &+= 1
            profiles[deviceId]!.lastSnapshotSha256 = sha256
            profiles[deviceId]!.state.lastSnapshotSha256 = sha256
            // What this snapshot changed goes out to the sync folder, as the extension's own edits.
            let known = Dictionary(uniqueKeysWithValues: before.syncItems().map { ("\($0.entityType)/\($0.entityId)", $0.hlc) })
            let changed = profiles[deviceId]!.library.syncItems().filter { known["\($0.entityType)/\($0.entityId)"] != $0.hlc }
            publishToFolder(deviceId, changed: changed, snapshot: true)
            libraryChanged(deviceId)
            backupIfDue(deviceId)
            // Anything other devices wrote while this browser was closed is sent to it now.
            Task { await self.pullFromFolder(deviceId) }
            return ["libraryHlc": .string(hlc), "sha256": .string(sha256)]
        case "library.delta":
            let items = try (payload["items"]?.arrayValue ?? []).map { try JSON.decode(SyncItem.self, from: JSON.encode($0)) }
            let changed = profiles[deviceId]!.library.apply(items)
            if !changed.isEmpty { profiles[deviceId]!.mutationEpoch &+= 1 }
            if let hlc = payload["libraryHlc"]?.stringValue, !hlc.isEmpty,
               HLC.compare(hlc, profiles[deviceId]!.library.libraryHlc.isEmpty ? nil : profiles[deviceId]!.library.libraryHlc) > 0 {
                profiles[deviceId]!.library.libraryHlc = hlc
            }
            publishToFolder(deviceId, changed: changed, snapshot: false)
            libraryChanged(deviceId)
            backupIfDue(deviceId)
            return ["applied": .int(Int64(changed.count))]
        case "backup.write":
            guard let written = writeBackup(deviceId) else { throw BridgeFailure(code: .internal, message: "The backup could not be written") }
            return ["at": .int(written.at), "path": .string(written.path), "bytes": .int(Int64(written.bytes))]
        default:
            return try await statusPayload(deviceId)
        }
    }

    private func handleSlow(type: String, payload: JSONValue, deviceId: String) async throws -> JSONValue {
        func spaceId() throws -> String {
            guard let id = payload["spaceId"]?.stringValue else { throw BridgeFailure(code: .badRequest, message: "\(type) needs spaceId") }
            return id
        }
        switch type {
        case "ai.suggestSpaceName":
            let result = try await ai.suggestSpaceName(try aiSpace(try spaceId(), deviceId))
            return ["title": .string(result.title), "provider": .string(result.provider.rawValue)]
        case "ai.classifySpace":
            // Tabla sorting Spaces on its own would move the library's revision under a change that is
            // waiting for approval, and the approval would then be refused as stale. It waits instead:
            // not started while one is waiting, and not answered if one arrived while the model ran.
            let background = payload["background"]?.boolValue == true
            let busy = BridgeFailure(code: .unavailable, message: "Waiting: a change is being approved in the Tabla Mac app")
            if background, !awaitingProposals().isEmpty { throw busy }
            // The extension names the tabs it wants judged. They are used as given: this app's own
            // copy of the Space can be one edit behind, and the answer is recorded against those tabs.
            let space: AISpace
            if let given = payload["tabs"]?.arrayValue {
                let tabs = given.compactMap { tab -> AITab? in
                    guard let id = tab["id"]?.stringValue, let url = tab["url"]?.stringValue else { return nil }
                    return AITab(id: id, title: tab["title"]?.stringValue ?? "", url: url)
                }
                guard tabs.count == given.count else { throw BridgeFailure(code: .badRequest, message: "ai.classifySpace tabs need id and url") }
                space = AISpace(id: try spaceId(), title: payload["title"]?.stringValue ?? "", tabs: tabs)
            } else {
                space = try aiSpace(try spaceId(), deviceId)
            }
            let verdict = try await ai.classify(space)
            if background, !awaitingProposals().isEmpty { throw busy }
            return classificationPayload(verdict)
        case "ai.suggestMoves", "ai.reorganize":
            let space = try aiSpace(try spaceId(), deviceId)
            let result = try await ai.suggestMoves(in: space, candidates: candidateSpaces(deviceId, excluding: space.id), mode: type == "ai.reorganize" ? .reorganize : .misplaced)
            return ["moves": try JSON.value(from: JSON.encode(result.moves)), "provider": .string(result.provider.rawValue)]
        case "search.semantic":
            guard let query = payload["query"]?.stringValue else { throw BridgeFailure(code: .badRequest, message: "search.semantic needs query") }
            let outcome = await ai.search(profile: deviceId, query: query, limit: min(max(payload["limit"]?.intValue ?? 30, 1), Tabla.rrfCandidateLimit))
            return ["hits": .array(outcome.hits.map { ["tabId": .string($0.id), "spaceId": .string($0.spaceId), "score": .double($0.score)] }), "mode": .string(outcome.mode)]
        case "folderSync.configure":
            try await configureFolderSync(deviceId, mode: payload["mode"]?.stringValue ?? "", path: payload["path"]?.stringValue)
            return try await statusPayload(deviceId)
        default:
            throw BridgeFailure(code: .badRequest, message: "The Mac app does not answer \(type)")
        }
    }

    func classificationPayload(_ result: AIClassification) -> JSONValue {
        switch result {
        case .classified(let kind, let confidence, let rationale, let provider):
            ["spaceKind": .string(kind), "confidence": .double(confidence), "rationale": .string(rationale), "provider": .string(provider.rawValue)]
        case .skipped(let reason, let provider):
            ["skipped": .string(reason), "provider": .string(provider.rawValue)]
        }
    }

    func aiSpace(_ spaceId: String, _ deviceId: String) throws -> AISpace {
        guard let library = profiles[deviceId]?.library, let space = library.spaces().first(where: { $0.id == spaceId }) else {
            throw BridgeFailure(code: .badRequest, message: "The Mac app does not know that space yet")
        }
        return AISpace(id: space.id, title: space.title, tabs: library.tabs(of: space.id).map { AITab(id: $0.id, title: $0.title, url: $0.url) })
    }

    /// Existing, active, named Spaces a tab could move to. Unsaved windows are never a destination.
    func candidateSpaces(_ deviceId: String, excluding: String) -> [AISpace] {
        guard let library = profiles[deviceId]?.library else { return [] }
        return library.spaces(includeArchived: false).filter { $0.id != excluding && !$0.isTemporary }
            .map { space in AISpace(id: space.id, title: space.title, tabs: library.tabs(of: space.id).map { AITab(id: $0.id, title: $0.title, url: $0.url) }) }
    }

    // MARK: Keeping derived things current

    private func libraryChanged(_ deviceId: String) {
        // Saving the cache and rebuilding the index are batched: a burst of edits does each once.
        profiles[deviceId]?.save?.cancel()
        profiles[deviceId]?.save = Task {
            try? await Task.sleep(for: .milliseconds(400))
            if Task.isCancelled { return }
            self.saveNow(deviceId)
        }
        profiles[deviceId]?.reindex?.cancel()
        profiles[deviceId]?.reindex = Task {
            try? await Task.sleep(for: .milliseconds(400))
            if Task.isCancelled { return }
            await self.reindexNow(deviceId)
        }
        changeHandler?()
    }

    func saveNow(_ deviceId: String) {
        guard let profile = profiles[deviceId] else { return }
        try? store.saveLibrary(profile.library, lastActiveAt: profile.lastActiveAt)
        try? store.saveState(profile.state, for: deviceId)
    }

    func reindexNow(_ deviceId: String) async {
        guard let library = profiles[deviceId]?.library else { return }
        indexing.insert(deviceId)
        defer { indexing.remove(deviceId) }
        let titles = Dictionary(uniqueKeysWithValues: library.spaces().map { ($0.id, $0.title) })
        let docs = library.liveTabs(includeArchived: true).map { SearchDoc(id: $0.id, spaceId: $0.spaceId, title: $0.title, url: $0.url, spaceTitle: titles[$0.spaceId] ?? "") }
        await ai.index(profile: deviceId, docs: docs)
        changeHandler?()
    }

    /// Writes every profile's library and bookkeeping to disk now. Quick: what quitting waits for.
    public func saveAll() {
        for id in Array(profiles.keys) {
            profiles[id]?.save?.cancel()
            saveNow(id)
        }
    }

    /// Writes everything pending to disk and brings the search index up to date (tests).
    public func flush() async {
        for id in Array(profiles.keys) {
            profiles[id]?.save?.cancel()
            profiles[id]?.reindex?.cancel()
            saveNow(id)
            await reindexNow(id)
        }
    }

    // MARK: Native backups

    private func writeBackup(_ deviceId: String) -> (at: Int64, path: String, bytes: Int)? {
        guard let profile = profiles[deviceId] else { return nil }
        let now = options.now()
        guard let written = try? NativeBackupWriter(root: store.backupsDirectory).write(profile.library, nowMs: now) else { return nil }
        profiles[deviceId]!.state.lastBackupAt = now
        profiles[deviceId]!.state.lastBackupPath = written.path
        try? store.saveState(profiles[deviceId]!.state, for: deviceId)
        changeHandler?()
        return (now, written.path, written.bytes)
    }

    /// Backs a profile up when none was written in the last hour. An empty library is never backed up over a full one.
    private func backupIfDue(_ deviceId: String) {
        guard let profile = profiles[deviceId], !profile.library.all(.spaces).isEmpty else { return }
        if let last = profile.state.lastBackupAt, options.now() - last < Int64(Tabla.backupIntervalMin) * 60_000 { return }
        _ = writeBackup(deviceId)
    }

    /// "Back up now" in the menu bar.
    public func backUpNow() {
        for id in Array(profiles.keys) where !(profiles[id]?.library.all(.spaces).isEmpty ?? true) { _ = writeBackup(id) }
    }

    /// The app calls this once a minute: hourly backups, and a look at the sync folders.
    public func tick() async {
        let semantic = await ai.capabilities().localEmbeddings
        for id in Array(profiles.keys) {
            backupIfDue(id)
            // Changes the sync folder would not take earlier are offered again.
            if !(profiles[id]?.state.pendingFolderOps ?? []).isEmpty { publishToFolder(id, changed: [], snapshot: false) }
            await pullFromFolder(id)
            // The language model for search by meaning may have arrived since this profile was indexed by keyword only.
            let status = await ai.indexStatus(profile: id)
            if semantic, status.indexed < status.total, !indexing.contains(id) { Task { await self.reindexNow(id) } }
        }
    }

    // MARK: Folder sync (FolderSyncV1)

    private func folderStore(_ deviceId: String) -> FolderSyncStore? {
        guard let setting = config.folderSync[deviceId] else { return nil }
        return FolderSyncStore(root: URL(fileURLWithPath: setting.path, isDirectory: true), deviceId: deviceId)
    }

    /// Folders being synced, for the app's file watcher.
    public func watchedFolders() -> [URL] { Set(config.folderSync.values.map(\.path)).sorted().map { URL(fileURLWithPath: $0, isDirectory: true) } }

    /// Each entity once, as its last item has it, in the order entities first appear.
    private static func latestPerEntity(_ items: [SyncItem]) -> [SyncItem] {
        var last: [String: SyncItem] = [:]
        var order: [String] = []
        for item in items {
            let key = "\(item.entityType)/\(item.entityId)"
            if last[key] == nil { order.append(key) }
            last[key] = item
        }
        return order.compactMap { last[$0] }
    }

    private func publishToFolder(_ deviceId: String, changed: [SyncItem], snapshot: Bool) {
        guard let folder = folderStore(deviceId), let profile = profiles[deviceId] else { return }
        // What an earlier, failed write still owes goes first; a newer change to the same entity replaces the older one.
        let all = Self.latestPerEntity((profile.state.pendingFolderOps ?? []) + changed)
        do {
            try folder.append(all)
            profiles[deviceId]!.state.pendingFolderOps = nil
            if snapshot || !all.isEmpty { try folder.writeSnapshot(items: profile.library.syncItems(), libraryHlc: profile.library.libraryHlc, nowMs: options.now()) }
            try folder.touchManifest(label: profile.library.profileLabel, nowMs: options.now())
            profiles[deviceId]!.state.folderSyncError = nil
            if !all.isEmpty || snapshot { profiles[deviceId]!.state.lastFolderSyncAt = options.now() }
        } catch {
            // Kept until a write succeeds: the cached library already holds these changes, so a later
            // comparison would never find them again, and other devices read a snapshot only once.
            if profiles[deviceId]!.state.pendingFolderOps != nil || !all.isEmpty { profiles[deviceId]!.state.pendingFolderOps = all }
            profiles[deviceId]!.state.folderSyncError = "Tabla could not write to the sync folder."
        }
        try? store.saveState(profiles[deviceId]!.state, for: deviceId)
    }

    /// Reads what other devices wrote and hands it to the extension. Nothing is marked as read until
    /// the extension has taken it, so a browser that is closed (or does not answer) gets it next time.
    public func pullFromFolder(_ deviceId: String) async {
        // One pull at a time per profile: this function waits on the browser, and a second pass
        // started meanwhile would read the same lines and send them twice. It runs once more afterwards instead.
        guard !pulling.contains(deviceId) else { pullAgain.insert(deviceId); return }
        pulling.insert(deviceId)
        await pullOnce(deviceId)
        pulling.remove(deviceId)
        if pullAgain.remove(deviceId) != nil { await pullFromFolder(deviceId) }
    }

    /// Sends one batch of another device's changes to the browser and merges only the items the browser accepted.
    private func deliverRemote(_ items: [SyncItem], to deviceId: String) async -> Bool {
        guard let payload = try? JSON.value(from: JSON.encode(items)), let reply = try? await request(deviceId, type: "library.remoteDelta", payload: ["items": payload]) else { return false }
        guard let acceptedArray = reply["acceptedKeys"]?.arrayValue else { return false }
        var acceptedKeys = Set<String>()
        for value in acceptedArray {
            guard let key = value.stringValue else { return false }
            acceptedKeys.insert(key)
        }
        let accepted = items.filter { acceptedKeys.contains("\($0.entityType)/\($0.entityId)") }
        // The library may have moved while the extension answered: merge into what it is now.
        if !accepted.isEmpty {
            profiles[deviceId]?.library.apply(accepted)
            profiles[deviceId]?.mutationEpoch &+= 1
        }
        // The browser's revision after the merge. It moves on every accepted change, also one older
        // than its newest clock, so an approval given before this merge no longer matches. It only
        // ever moves forward here: a newer one may have arrived from the browser while this answer was on its way.
        if let hlc = reply["libraryHlc"]?.stringValue, let current = profiles[deviceId]?.library.libraryHlc, HLC.compare(hlc, current.isEmpty ? nil : current) > 0 {
            profiles[deviceId]?.library.libraryHlc = hlc
        }
        if !accepted.isEmpty { libraryChanged(deviceId) }
        return true
    }

    private func pullOnce(_ deviceId: String) async {
        guard let folder = folderStore(deviceId), let profile = profiles[deviceId], profile.connection != nil else { return }
        let setting = config.folderSync[deviceId]
        var offsets = profile.state.folderOffsets
        var seen = Set(profile.state.seenSnapshots)
        var incoming: [SyncItem] = []
        // A device seen for the first time: start from its snapshot, then follow its changes.
        for snapshot in folder.otherSnapshots() where !seen.contains(snapshot.deviceId) {
            incoming.append(contentsOf: snapshot.items)
            seen.insert(snapshot.deviceId)
        }
        incoming.append(contentsOf: folder.readNew(offsets: &offsets))
        var merged = profile.library
        // `apply` reports every step, so an entity edited five times is in there five times. Only where
        // it ended up is sent.
        let changed = Self.latestPerEntity(merged.apply(incoming))
        // A device back after a long time away can have more to hear than fits one transfer, and a
        // transfer that is refused for its size would be refused again on every retry. So it goes in
        // batches; each one the browser takes is merged here at once, and is not sent again if a later one fails.
        var batches: [[SyncItem]] = [[]]
        var bytes = 0
        for item in changed {
            let size = (try? JSON.encode(item).count) ?? 0
            if bytes + size > options.remoteDeltaBatchBytes, !batches[batches.count - 1].isEmpty { batches.append([]); bytes = 0 }
            batches[batches.count - 1].append(item)
            bytes += size
        }
        for batch in batches where !batch.isEmpty {
            // The folder may have been changed or turned off while the last batch was being answered: nothing more of the old one is sent.
            guard config.folderSync[deviceId] == setting else { return }
            guard await deliverRemote(batch, to: deviceId) else { return } // offsets stay: the rest is read again on the next pass
        }
        // While the browser was answering, the person may have picked another folder or turned sync
        // off. What was read belongs to the old folder: its positions must not be written over the new one's.
        guard profiles[deviceId] != nil, config.folderSync[deviceId] == setting else { return }
        if offsets != profile.state.folderOffsets || seen != Set(profile.state.seenSnapshots) || !changed.isEmpty {
            profiles[deviceId]!.state.folderOffsets = offsets
            profiles[deviceId]!.state.seenSnapshots = seen.sorted()
            profiles[deviceId]!.state.lastFolderSyncAt = options.now()
            try? store.saveState(profiles[deviceId]!.state, for: deviceId)
            changeHandler?()
        }
    }

    /// Turns folder sync on (a chosen folder, or iCloud Drive) or off for one browser profile.
    public func configureFolderSync(_ deviceId: String, mode: String, path: String?) async throws {
        let setting: FolderSyncSetting?
        switch mode {
        case "off":
            setting = nil
        case "icloud":
            guard let drive = options.icloudDrive else { throw BridgeFailure(code: .unavailable, message: "iCloud Drive is not set up on this Mac") }
            setting = FolderSyncSetting(mode: "icloud", path: drive.appendingPathComponent("Tabla", isDirectory: true).path)
        case "choose":
            guard let folderPicker else { throw BridgeFailure(code: .unavailable, message: "Open the Tabla Mac app to choose a folder") }
            guard let url = await folderPicker() else { return } // the person cancelled: nothing changes
            setting = FolderSyncSetting(mode: "folder", path: url.path)
        case "path":
            guard let path, path.hasPrefix("/") else { throw BridgeFailure(code: .badRequest, message: "A folder path must be absolute") }
            setting = FolderSyncSetting(mode: "folder", path: path)
        default:
            throw BridgeFailure(code: .badRequest, message: "Folder sync mode is off, icloud, choose or path")
        }
        // Rebuild from the latest config after any picker await so other profiles' changes survive.
        var next = config
        next.folderSync[deviceId] = setting
        // Persist before mutating in-memory config so a failed write never acknowledges an unsaved setting (e.g. "off").
        try store.saveConfig(next)
        config = next
        if profiles[deviceId] != nil {
            // A new folder is read from the start, and gets this profile's whole library as its snapshot.
            profiles[deviceId]!.state.folderOffsets = [:]
            profiles[deviceId]!.state.seenSnapshots = []
            profiles[deviceId]!.state.folderSyncError = nil
            try? store.saveState(profiles[deviceId]!.state, for: deviceId)
            // Back in a folder this profile has written to before (sync was off for a while, or another
            // folder was used): the other devices read a snapshot only on first sight and follow the
            // change log after that, so whatever changed since this device's last snapshot here goes into the log.
            var missed: [SyncItem] = []
            if let folder = folderStore(deviceId), let mine = folder.ownSnapshot() {
                let known = Dictionary(mine.items.map { ("\($0.entityType)/\($0.entityId)", $0.hlc) }, uniquingKeysWith: { a, _ in a })
                missed = profiles[deviceId]!.library.syncItems().filter { known["\($0.entityType)/\($0.entityId)"] != $0.hlc }
            }
            publishToFolder(deviceId, changed: missed, snapshot: true)
            await pullFromFolder(deviceId)
        }
        changeHandler?()
    }

    // MARK: Status

    private func summary(_ deviceId: String) async -> ProfileSummary? {
        guard let p = profiles[deviceId] else { return nil }
        let index = await ai.indexStatus(profile: deviceId)
        return ProfileSummary(deviceId: deviceId, deviceId8: p.library.deviceId8, profileLabel: p.library.profileLabel, connected: p.connection != nil, libraryHlc: p.library.libraryHlc,
                              spaces: p.library.spaces().count, tabs: p.library.liveTabs(includeArchived: true).count, lastActiveAt: p.lastActiveAt, lastSnapshotSha256: p.lastSnapshotSha256 ?? p.state.lastSnapshotSha256,
                              folderSync: config.folderSync[deviceId], lastFolderSyncAt: p.state.lastFolderSyncAt, folderSyncError: p.state.folderSyncError,
                              lastBackupAt: p.state.lastBackupAt, lastBackupPath: p.state.lastBackupPath, indexed: index.indexed, indexTotal: index.total)
    }

    /// Everything the menu bar, `--status` and `--dump` show. Reads no secret.
    public func snapshot() async -> CompanionSnapshot {
        var capabilities = await ai.capabilities()
        capabilities.icloudAvailable = options.icloudDrive != nil
        var list: [ProfileSummary] = []
        for id in profiles.keys.sorted() { if let s = await summary(id) { list.append(s) } }
        return CompanionSnapshot(version: Tabla.companionVersion, capabilities: capabilities, profiles: list, mcpClients: mcpClients.count)
    }

    private func statusPayload(_ deviceId: String) async throws -> JSONValue {
        let all = await snapshot()
        guard let mine = all.profiles.first(where: { $0.deviceId == deviceId }) else { throw BridgeFailure(code: .badRequest, message: "Unknown profile") }
        var folder: [String: JSONValue] = ["mode": .string(mine.folderSync?.mode ?? "off")]
        if let path = mine.folderSync?.path { folder["path"] = .string(path) }
        if let at = mine.lastFolderSyncAt, mine.folderSync != nil { folder["lastSyncedAt"] = .int(at) }
        if let error = mine.folderSyncError { folder["error"] = .string(error) }
        var backup: [String: JSONValue] = [:]
        if let at = mine.lastBackupAt { backup["lastAt"] = .int(at) }
        if let path = mine.lastBackupPath { backup["path"] = .string(path) }
        return [
            "version": .string(all.version), "capabilities": try JSON.value(from: JSON.encode(all.capabilities)), "profiles": .int(Int64(all.profiles.filter(\.connected).count)),
            "folderSync": .object(folder), "nativeBackup": .object(backup), "embeddings": ["indexed": .int(Int64(mine.indexed)), "total": .int(Int64(mine.indexTotal))],
        ]
    }

    /// The library of one profile (for `--dump`).
    public func libraryBackup(_ deviceId: String) -> JSONValue? { profiles[deviceId].map { $0.library.backup(exportedAt: options.now()) } }

    // MARK: Approvals (the app's side)

    public func awaitingProposals() -> [ApprovalGate.Proposal] { gate.awaiting(now: options.now()) }

    /// The person's answer in the approval window. Returns false when the proposal had expired or was already answered.
    @discardableResult
    public func resolveProposal(_ id: String, _ decision: ApprovalGate.Decision) -> Bool {
        let done = gate.resolve(id, decision, now: options.now())
        changeHandler?()
        return done
    }

    /// True when the library a waiting proposal was made against has changed (the window shows a banner).
    public func proposalIsStale(_ id: String) -> Bool {
        guard let p = gate.proposal(id), let profile = profiles[p.deviceId] else { return false }
        return profile.library.libraryHlc != p.expectedLibraryHlc || profile.mutationEpoch != p.expectedMutationEpoch
    }
}
