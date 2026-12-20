// Tabla Companion: the Mac app beside the Tabla browser extension. Started with no arguments it is
// a menu bar app. The flags below run one job and exit; they exist so the app can be checked and
// photographed without clicking through it.
//
//   --status                 what the running app holds (or, when none runs, what is cached on disk)
//   --dump [--out FILE]      the same as JSON, with every profile's library checksum
//   --shot DIR               PNGs of the popover, the API keys sheet and the approval window, with demo data
//   --smoke-ai [--live-jev]  run the on-device model on synthetic tabs; --live-jev adds one tiny paid Jev call
//   --store-key anthropic|jev   save a key (read from $TABLA_KEY or standard input, never from the arguments)
//   --serve                  the socket server with no menu bar icon (tests)
import AppKit
import SwiftUI
import TablaAI
import TablaCore
import TablaRuntime

let arguments = Array(CommandLine.arguments.dropFirst())
func value(after flag: String) -> String? { arguments.firstIndex(of: flag).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil } }
nonisolated func out(_ line: String) { FileHandle.standardOutput.write(Data((line + "\n").utf8)) }

/// Asks the running app for its snapshot over the socket. Nil when no app is running.
func runningSnapshot() -> CompanionSnapshot? {
    let fd = UnixSocket.connect(path: Tabla.socketPath())
    guard fd >= 0 else { return nil }
    let connection = Connection(fd: fd)
    connection.send(.hello(.init(role: .mcp, deviceId: "cli", profileLabel: "TablaCompanion CLI")))
    connection.send(.domain(type: "status.get", id: "status", payload: [:]))
    let box = SnapshotBox()
    let reader = Thread {
        connection.readLoop { message, _ in
            if case .domain("reply", "status", let payload) = message {
                box.set(try? JSON.decode(CompanionSnapshot.self, from: JSON.encode(payload)))
                connection.close()
            }
        }
        box.finish()
    }
    reader.start()
    return box.wait(seconds: 5)
}

final class SnapshotBox: @unchecked Sendable {
    private let condition = NSCondition()
    private var value: CompanionSnapshot?
    private var done = false
    func set(_ snapshot: CompanionSnapshot?) { condition.withLock { value = snapshot; done = true; condition.broadcast() } }
    func finish() { condition.withLock { done = true; condition.broadcast() } }
    func wait(seconds: TimeInterval) -> CompanionSnapshot? {
        let deadline = Date().addingTimeInterval(seconds)
        condition.lock()
        defer { condition.unlock() }
        while !done { if !condition.wait(until: deadline) { break } }
        return value
    }
}

func makeCore() -> CompanionCore {
    let support = Tabla.supportDirectory()
    // The app's folder holds every profile's library: owner-only.
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return CompanionCore(ai: AIEngine.live(cacheDirectory: ProfileStore(root: support).embeddingsDirectory))
}

/// Draws a view offscreen to a PNG, in the dark appearance the popover has in the menu bar.
func shoot(_ view: some View, to url: URL) throws {
    let host = NSHostingView(rootView: view.background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark))
    host.appearance = NSAppearance(named: .darkAqua)
    host.frame = NSRect(origin: .zero, size: host.fittingSize)
    host.layoutSubtreeIfNeeded()
    guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { throw CocoaError(.fileWriteUnknown) }
    host.cacheDisplay(in: host.bounds, to: bitmap)
    guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    try png.write(to: url)
}

if arguments.contains("--status") || arguments.contains("--dump") {
    let live = runningSnapshot()
    let snapshot: CompanionSnapshot
    if let live { snapshot = live } else {
        // No app running: report what is on disk. Nothing is started, nothing is written.
        snapshot = await CompanionCore(options: RuntimeOptions(), ai: AIEngine(local: nil, embedder: nil, keys: .keychain)).snapshot()
    }
    if arguments.contains("--dump") {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        var body = (try? JSON.value(from: encoder.encode(snapshot)).objectValue) ?? [:]
        body["running"] = .bool(live != nil)
        body["socket"] = .string(Tabla.socketPath())
        let data = (try? encoder.encode(JSONValue.object(body))) ?? Data()
        if let path = value(after: "--out") { try data.write(to: URL(fileURLWithPath: path)) } else { out(String(decoding: data, as: UTF8.self)) }
    } else {
        out("Tabla Companion \(snapshot.version) — \(live != nil ? "running" : "not running (showing what is cached on disk)")")
        out("Apple Intelligence: \(snapshot.capabilities.foundationModels ? "yes" : "no")   Search by meaning: \(snapshot.capabilities.localEmbeddings ? "yes" : "no")   iCloud Drive: \(snapshot.capabilities.icloudAvailable ? "yes" : "no")")
        out("Keys saved: Claude \(snapshot.capabilities.byoLlmConfigured ? "yes" : "no"), Jev \(snapshot.capabilities.jevConfigured ? "yes" : "no")   MCP clients: \(snapshot.mcpClients)")
        if snapshot.profiles.isEmpty { out("No browser profile has connected yet.") }
        for p in snapshot.profiles {
            out("- \(p.profileLabel) [\(p.deviceId8)] \(p.connected ? "connected" : "not running"): \(p.spaces) spaces, \(p.tabs) tabs; backup \(ago(p.lastBackupAt)); folder sync \(p.folderSync.map { "\($0.mode) \(ago(p.lastFolderSyncAt))" } ?? "off"); indexed \(p.indexed)/\(p.indexTotal)")
        }
    }
    exit(0)
}

if let dir = value(after: "--shot") {
    let folder = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    _ = NSApplication.shared
    let demo = AppModel.demo()
    try shoot(MenuBarPopoverView(model: demo), to: folder.appendingPathComponent("companion-popover.png"))
    try shoot(ApiKeysSheetView(model: demo), to: folder.appendingPathComponent("companion-api-keys.png"))
    try shoot(ApprovalSheetView(proposal: AppModel.demoProposal()), to: folder.appendingPathComponent("companion-approval.png"))
    try shoot(ApprovalSheetView(proposal: AppModel.demoProposal(), stale: true), to: folder.appendingPathComponent("companion-approval-stale.png"))
    try shoot(ApprovalSheetView(proposal: AppModel.demoProposal(expired: true)), to: folder.appendingPathComponent("companion-approval-expired.png"))
    let empty = AppModel()
    try shoot(MenuBarPopoverView(model: empty), to: folder.appendingPathComponent("companion-popover-empty.png"))
    out("Wrote 6 PNGs to \(folder.path)")
    exit(0)
}

if arguments.contains("--smoke-ai") {
    exit(await SmokeAI.run(liveJev: arguments.contains("--live-jev")) { out($0) })
}

if let provider = value(after: "--store-key") {
    guard let account = ["anthropic": KeychainStore.anthropicAccount, "jev": KeychainStore.jevAccount][provider] else { out("Use --store-key anthropic or --store-key jev."); exit(2) }
    // From the environment or standard input, so the key is never in the process list or shell history.
    let key = ProcessInfo.processInfo.environment["TABLA_KEY"] ?? readLine(strippingNewline: true) ?? ""
    guard !key.trimmingCharacters(in: .whitespaces).isEmpty else { out("No key given. Set TABLA_KEY or pipe the key in."); exit(2) }
    try KeychainStore.save(account, key)
    out("Saved the \(provider) key to your Keychain.")
    exit(0)
}

if arguments.contains("--serve") {
    let core = makeCore()
    let server = try SocketServer(path: Tabla.socketPath(), core: core)
    server.start()
    await core.warmUp()
    out("serving \(Tabla.socketPath())")
    signal(SIGTERM, SIG_IGN)
    let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    stop.setEventHandler { Task { await core.flush(); server.stop(); exit(0) } }
    stop.resume()
    while true { try await Task.sleep(for: .seconds(60)); await core.tick() }
}

let app = NSApplication.shared
let delegate = AppDelegate(core: makeCore())
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
