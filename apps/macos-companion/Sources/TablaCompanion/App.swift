import AppKit
import SwiftUI
import TablaAI
import TablaCore
import TablaRuntime

/// The running menu bar app: owns the core and the socket, and shows the popover and approval window.
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let model = AppModel()
    let core: CompanionCore
    var server: SocketServer?
    var statusItem: NSStatusItem?
    let popover = NSPopover()
    var approvalWindow: NSWindow?
    var keysWindow: NSWindow?
    var timers: [Timer] = []
    var watchers: [DispatchSourceFileSystemObject] = []
    var shownProposal: String?

    init(core: CompanionCore) { self.core = core }

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            let server = try SocketServer(path: Tabla.socketPath(), core: core)
            server.start()
            self.server = server
        } catch {
            // Another copy is already serving this socket: two would fight over every browser.
            FileHandle.standardError.write(Data("Tabla Companion is already running.\n".utf8))
            NSApp.terminate(nil)
            return
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: "Tabla Companion")
        item.button?.action = #selector(togglePopover)
        item.button?.target = self
        statusItem = item
        popover.behavior = .transient
        popover.contentViewController = NSHostingController(rootView: MenuBarPopoverView(
            model: model, onBackUp: { [core] in Task { await core.backUpNow() } }, onKeys: { [weak self] in self?.showKeys() },
            onOpenBackups: { NSWorkspace.shared.open(ProfileStore(root: Tabla.supportDirectory()).backupsDirectory) },
            onShowApproval: { [weak self] in self?.showNextProposal(force: true) }, onQuit: { NSApp.terminate(nil) }))

        Task { [weak self, core] in
            await core.onChange { [weak self] in Task { @MainActor in await self?.refresh() } }
            await core.onProposal { [weak self] _ in Task { @MainActor in await self?.refresh(); self?.showNextProposal(force: true) } }
            await core.setFolderPicker { await MainActor.run { AppDelegate.chooseFolder() } }
            await core.warmUp()
            await self?.refresh()
        }
        // Once a minute: hourly backups when due, and a look at the sync folders (iCloud changes arrive without a file event here).
        timers.append(Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [core] _ in Task { await core.tick() } })
        // Once a second while an approval is on screen, for its countdown.
        timers.append(Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in Task { @MainActor in self?.model.now = Date() } })
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // What browsers sent in the last moments is written before the app goes.
        Task { await core.saveAll(); sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        server?.stop()
    }

    /// Reads what the core holds. Key presence is an attributes-only Keychain query: it never prompts.
    func refresh() async {
        model.snapshot = await core.snapshot()
        model.proposals = await core.awaitingProposals()
        var stale: Set<String> = []
        for p in model.proposals where await core.proposalIsStale(p.id) { stale.insert(p.id) }
        model.staleProposals = stale
        model.anthropicSaved = KeychainStore.has(KeychainStore.anthropicAccount)
        model.jevSaved = KeychainStore.has(KeychainStore.jevAccount)
        model.now = Date()
        watchFolders(await core.watchedFolders())
        if let shown = shownProposal, !model.proposals.contains(where: { $0.id == shown }) { closeApproval() }
    }

    /// A change in a sync folder's `ops` directory is looked at straight away.
    private func watchFolders(_ folders: [URL]) {
        watchers.forEach { $0.cancel() }
        watchers = folders.compactMap { folder in
            let fd = open(folder.appendingPathComponent("ops").path, O_EVTONLY)
            guard fd >= 0 else { return nil }
            let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .extend], queue: .main)
            source.setEventHandler { [core] in Task { await core.tick() } }
            source.setCancelHandler { close(fd) }
            source.resume()
            return source
        }
    }

    @objc func togglePopover() {
        guard let button = statusItem?.button else { return }
        if popover.isShown { popover.performClose(nil); return }
        Task { await refresh() }
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
    }

    static func chooseFolder() -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.prompt = "Sync here"
        panel.message = "Choose a folder for Tabla to keep in step with your other devices."
        NSApp.activate()
        return panel.runModal() == .OK ? panel.url : nil
    }

    private func floatingWindow(_ title: String, _ view: some View) -> NSWindow {
        let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.level = .floating
        window.contentViewController = NSHostingController(rootView: view)
        window.center()
        return window
    }

    func showKeys() {
        popover.performClose(nil)
        keysWindow?.close()
        let window = floatingWindow("API Keys", ApiKeysSheetView(
            model: model,
            onSave: { [weak self] account, value in try? KeychainStore.save(account, value); Task { await self?.refresh() } },
            onRemove: { [weak self] account in KeychainStore.delete(account); Task { await self?.refresh() } },
            onDone: { [weak self] in self?.keysWindow?.close() }))
        keysWindow = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// Shows the oldest proposal still waiting. A proposal already on screen stays until it is answered.
    func showNextProposal(force: Bool) {
        if approvalWindow?.isVisible == true { NSApp.activate(); approvalWindow?.makeKeyAndOrderFront(nil); return }
        guard let proposal = model.proposals.first else { return }
        popover.performClose(nil)
        let window = floatingWindow("Tabla Companion", ApprovalHost(model: model, proposalId: proposal.id, fallback: proposal,
            onApprove: { [weak self] in self?.answer(proposal.id, .approve) }, onDecline: { [weak self] in self?.answer(proposal.id, .decline) }))
        window.delegate = self
        approvalWindow = window
        shownProposal = proposal.id
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    private func answer(_ id: String, _ decision: ApprovalGate.Decision) {
        shownProposal = nil
        Task {
            await core.resolveProposal(id, decision)
            await refresh()
            closeApproval()
            showNextProposal(force: false)
        }
    }

    private func closeApproval() {
        shownProposal = nil
        approvalWindow?.delegate = nil
        approvalWindow?.close()
        approvalWindow = nil
    }

    /// Closing the approval window without answering is its own answer: the caller is told it was dismissed.
    func windowWillClose(_ notification: Notification) {
        guard (notification.object as? NSWindow) === approvalWindow, let id = shownProposal else { return }
        shownProposal = nil
        approvalWindow = nil
        Task { await core.resolveProposal(id, .dismiss); await refresh() }
    }
}

/// Keeps the approval window in step with the model (countdown, staleness) while it is open.
struct ApprovalHost: View {
    let model: AppModel
    let proposalId: String
    let fallback: ApprovalGate.Proposal
    let onApprove: () -> Void
    let onDecline: () -> Void
    var body: some View {
        ApprovalSheetView(proposal: model.proposals.first { $0.id == proposalId } ?? fallback, stale: model.staleProposals.contains(proposalId), now: model.now, onApprove: onApprove, onDecline: onDecline)
    }
}
