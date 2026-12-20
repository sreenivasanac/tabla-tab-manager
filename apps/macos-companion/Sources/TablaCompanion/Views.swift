import SwiftUI
import TablaCore
import TablaRuntime

/// The menu bar popover: which browsers are connected, what this Mac can do, backups, folder sync.
struct MenuBarPopoverView: View {
    let model: AppModel
    var onBackUp: () -> Void = {}
    var onKeys: () -> Void = {}
    var onOpenBackups: () -> Void = {}
    var onShowApproval: () -> Void = {}
    var onQuit: () -> Void = {}

    private var indexing: ProfileSummary? { model.snapshot.profiles.first { $0.connected && $0.indexTotal > 0 && $0.indexed < $0.indexTotal } }
    private var lastBackup: ProfileSummary? { model.snapshot.profiles.filter { $0.lastBackupAt != nil }.max { ($0.lastBackupAt ?? 0) < ($1.lastBackupAt ?? 0) } }
    private var synced: [ProfileSummary] { model.snapshot.profiles.filter { $0.folderSync != nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Tabla Companion").font(.headline)
                Spacer()
                Text(model.snapshot.version).foregroundStyle(.secondary).monospacedDigit()
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            Divider()

            section("Browsers") {
                if model.snapshot.profiles.isEmpty {
                    Text("No browser has connected yet. Open a browser with the Tabla extension.").foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                ForEach(model.snapshot.profiles, id: \.deviceId) { profile in
                    HStack(spacing: 8) {
                        Circle().fill(profile.connected ? Color.green : Color.secondary.opacity(0.5)).frame(width: 8, height: 8)
                        Text(profile.connected ? profile.profileLabel : "\(profile.profileLabel) · not running").foregroundStyle(profile.connected ? .primary : .secondary).lineLimit(1).truncationMode(.tail)
                        Spacer(minLength: 8)
                        Text(profile.deviceId8).font(.callout.monospaced()).foregroundStyle(.secondary)
                    }
                    .help("\(profile.spaces) spaces, \(profile.tabs) tabs")
                }
            }
            Divider()

            section("On this Mac") {
                capability(model.snapshot.capabilities.foundationModels, "Apple Intelligence", off: "Apple Intelligence is off or not supported on this Mac")
                if let indexing {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(.secondary).frame(width: 14)
                            Text("Indexing for search by meaning")
                            Spacer(minLength: 8)
                            Text("\(indexing.indexed.formatted()) of \(indexing.indexTotal.formatted())").foregroundStyle(.secondary).monospacedDigit()
                        }
                        ProgressView(value: Double(indexing.indexed), total: Double(max(indexing.indexTotal, 1))).padding(.leading, 22)
                    }
                } else {
                    capability(model.snapshot.capabilities.localEmbeddings, "Search by meaning", off: "Search by meaning is waiting for a language model download; keyword search works meanwhile")
                }
            }
            Divider()

            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Last backup")
                        Text(lastBackup.map { "\(ago($0.lastBackupAt, now: model.now)) · \($0.profileLabel)" } ?? "None yet").foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    Button("Back up now", action: onBackUp).disabled(model.snapshot.profiles.isEmpty)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text("Folder sync")
                    if synced.isEmpty {
                        Text("Off. Choose a folder in Tabla's Settings.").foregroundStyle(.secondary)
                    }
                    ForEach(synced, id: \.deviceId) { profile in
                        Text(profile.folderSyncError ?? "\(profile.folderSync?.mode == "icloud" ? "iCloud Drive" : (profile.folderSync?.path as NSString?)?.lastPathComponent ?? "Folder") · synced \(ago(profile.lastFolderSyncAt, now: model.now))")
                            .foregroundStyle(profile.folderSyncError == nil ? Color.secondary : Color.orange).lineLimit(1).truncationMode(.middle)
                    }
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            Divider()

            VStack(alignment: .leading, spacing: 0) {
                if !model.proposals.isEmpty {
                    row("\(model.proposals.count) change\(model.proposals.count == 1 ? "" : "s") waiting for approval…", action: onShowApproval)
                }
                row("API keys…", action: onKeys)
                row("Open backups folder", action: onOpenBackups)
                Divider().padding(.vertical, 4).padding(.horizontal, 14)
                row("Quit Tabla Companion", shortcut: "⌘Q", action: onQuit)
            }
            .padding(.vertical, 6)
        }
        .frame(width: 320)
    }

    private func section(_ title: String, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            content()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private func capability(_ on: Bool, _ label: String, off: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: on ? "checkmark" : "minus").foregroundStyle(on ? Color.green : Color.secondary).frame(width: 14)
            Text(on ? label : off).foregroundStyle(on ? .primary : .secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func row(_ title: String, shortcut: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title)
                Spacer()
                if let shortcut { Text(shortcut).foregroundStyle(.secondary) }
            }
            .contentShape(Rectangle())
            .padding(.horizontal, 14).padding(.vertical, 5)
        }
        .buttonStyle(.plain)
    }
}

/// Where the optional cloud keys are saved. A saved key is never shown again: only that it is saved.
struct ApiKeysSheetView: View {
    let model: AppModel
    /// Saves a key. Returns what went wrong, or nil when it was saved.
    var onSave: (_ account: String, _ value: String) -> String? = { _, _ in nil }
    var onRemove: (_ account: String) -> Void = { _ in }
    var onDone: () -> Void = {}
    @State private var anthropic = ""
    @State private var jev = ""
    @State private var failure: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("API keys").font(.title3.weight(.semibold))
                Text("Optional. Apple Intelligence on this Mac is free and is always used first. A key is used only when it is not available, and only when you or an MCP client ask for something. Keys are kept in your Keychain.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            keyRow("Anthropic (Claude)", "Names, Work or Knowledge, move suggestions. Sent to api.anthropic.com.", saved: model.anthropicSaved, text: $anthropic, account: "anthropic_api_key", placeholder: "sk-ant-…")
            keyRow("TypeSafe Jev", "Work or Knowledge, and move suggestions. Cannot write names. Sent to api.typesafe.ai.", saved: model.jevSaved, text: $jev, account: "jev_api_key", placeholder: "Jev API key")
            HStack {
                Spacer()
                Button("Done", action: onDone).keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 460)
    }

    private func keyRow(_ title: String, _ note: String, saved: Bool, text: Binding<String>, account: String, placeholder: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(title).fontWeight(.medium)
                if saved { Text("Saved").font(.caption).padding(.horizontal, 6).padding(.vertical, 2).background(Color.green.opacity(0.18), in: Capsule()).foregroundStyle(.green) }
            }
            Text(note).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                SecureField(saved ? "Replace the saved key" : placeholder, text: text).textFieldStyle(.roundedBorder)
                Button("Save") {
                    failure[account] = onSave(account, text.wrappedValue)
                    if failure[account] == nil { text.wrappedValue = "" }
                }.disabled(text.wrappedValue.trimmingCharacters(in: .whitespaces).isEmpty)
                if saved { Button("Remove", role: .destructive) { onRemove(account) } }
            }
            if let problem = failure[account] { Text(problem).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// The approval window for a change an MCP client asked for. The only place a change is approved.
struct ApprovalSheetView: View {
    let proposal: ApprovalGate.Proposal
    /// The library changed after the proposal was made: it can no longer be applied.
    var stale = false
    var now = Date()
    var onApprove: () -> Void = {}
    var onDecline: () -> Void = {}

    private var remaining: Int { max(0, Int(proposal.expiresAt / 1000) - Int(now.timeIntervalSince1970)) }
    private var expired: Bool { remaining == 0 }
    private var destructive: Bool { proposal.summary.contains { $0.hasPrefix("Delete") || $0.hasPrefix("Archive") || $0.hasPrefix("Close") || $0.hasPrefix("Restore") } }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: 9).fill(Color.indigo).frame(width: 40, height: 40).overlay(Text("T").font(.title2.weight(.bold)).foregroundStyle(.white))
                VStack(alignment: .leading, spacing: 2) {
                    Text("An MCP client wants to change your tabs").font(.headline).fixedSize(horizontal: false, vertical: true)
                    Text("\(proposal.tool) · \(proposal.profileLabel)").foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                Text(expired ? "Expired" : String(format: "%d:%02d", remaining / 60, remaining % 60))
                    .font(.callout.monospacedDigit()).padding(.horizontal, 8).padding(.vertical, 3)
                    .overlay(Capsule().strokeBorder(Color.secondary.opacity(0.4), lineWidth: 1)).foregroundStyle(.secondary)
                    .accessibilityLabel(expired ? "Expired" : "Time left to answer")
            }
            if stale || expired {
                Text(stale ? "Your tabs changed after this was proposed. Ask again so it is reviewed against your spaces as they are now; this one can no longer be applied."
                           : "This request was not answered within 5 minutes. Ask again to see it here.")
                    .fixedSize(horizontal: false, vertical: true).padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 8)).overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.orange.opacity(0.5), lineWidth: 1))
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(proposal.summary.enumerated()), id: \.offset) { index, line in
                    if index > 0 { Divider() }
                    let harsh = line.hasPrefix("Delete") || line.hasPrefix("Archive") || line.hasPrefix("Close")
                    Text(line).foregroundStyle(harsh ? Color.red : Color.primary).lineLimit(2).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 8).help(line)
                }
            }
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.secondary.opacity(0.3), lineWidth: 1))
            Text(destructive ? "Nothing is lost for good: you can undo this for 7 days from Tabla's History." : "You can undo this for 7 days from Tabla's History.").font(.callout).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("Decline", action: onDecline).keyboardShortcut(.cancelAction)
                Button("Approve", action: onApprove).buttonStyle(.borderedProminent).disabled(stale || expired)
            }
        }
        .padding(20)
        .frame(width: 500)
    }
}
