import Foundation
import Observation
import TablaCore
import TablaRuntime

/// What the menu bar and the approval window show. Lives on the main actor; the core tells it when to look again.
@Observable
final class AppModel {
    var snapshot = CompanionSnapshot(version: Tabla.companionVersion, capabilities: .init(), profiles: [], mcpClients: 0)
    var proposals: [ApprovalGate.Proposal] = []
    var staleProposals: Set<String> = []
    var anthropicSaved = false
    var jevSaved = false
    var now = Date()

    /// Demo content for `--shot`: synthetic names only.
    static func demo() -> AppModel {
        let model = AppModel()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        func profile(_ label: String, _ id8: String, connected: Bool, backup: Int64?, sync: FolderSyncSetting?) -> ProfileSummary {
            ProfileSummary(deviceId: "DEMO\(id8)", deviceId8: id8, profileLabel: label, connected: connected, libraryHlc: "", spaces: 42, tabs: 7012, lastActiveAt: nowMs, lastSnapshotSha256: nil,
                           folderSync: sync, lastFolderSyncAt: sync == nil ? nil : nowMs - 120_000, folderSyncError: nil, lastBackupAt: backup, lastBackupPath: nil, indexed: 1240, indexTotal: 7012)
        }
        model.snapshot = CompanionSnapshot(version: Tabla.companionVersion, capabilities: .init(foundationModels: true, localEmbeddings: true, icloudAvailable: true), profiles: [
            profile("Chrome · Work", "a1b2c3d4", connected: true, backup: nowMs - 12 * 60_000, sync: FolderSyncSetting(mode: "icloud", path: "~/Library/Mobile Documents/com~apple~CloudDocs/Tabla")),
            profile("Comet · Personal", "9f0e7d6c", connected: true, backup: nowMs - 40 * 60_000, sync: nil),
            profile("Brave", "55aa66bb", connected: false, backup: nil, sync: nil),
        ], mcpClients: 1)
        model.anthropicSaved = true
        return model
    }

    static func demoProposal(expired: Bool = false) -> ApprovalGate.Proposal {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        return ApprovalGate.Proposal(id: "demo", deviceId: "DEMOa1b2c3d4", profileLabel: "Chrome · Work", tool: "tabla_apply_changes", diffHash: "", expectedLibraryHlc: "",
                                     summary: ["Move 5 tabs from Inbox to Rust async research", "Move 3 tabs from Inbox to Trip to Kyoto", "Move 2 tabs from Inbox to Hiring: backend engineer",
                                               "Move 2 tabs from Inbox to Comparative notes on distributed consensus protocols for multi-region databases", "Archive Old sprint notes"],
                                     request: .null, createdAt: nowMs - (expired ? 400_000 : 48_000), expiresAt: nowMs + (expired ? -100_000 : 252_000), state: .awaitingUser)
    }
}

/// "12 min ago", "just now": short, for a status line.
func ago(_ ms: Int64?, now: Date = Date()) -> String {
    guard let ms else { return "never" }
    let seconds = max(0, Int(now.timeIntervalSince1970) - Int(ms / 1000))
    if seconds < 60 { return "just now" }
    if seconds < 3600 { return "\(seconds / 60) min ago" }
    if seconds < 86_400 { return "\(seconds / 3600) hr ago" }
    return "\(seconds / 86_400) d ago"
}
