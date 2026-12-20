import Foundation

/// Every tunable number and brand string, mirrored from `packages/shared-schema/src/constants.ts`.
/// A value changed here must change there too; `ConstantsTests` reads the TypeScript file to check.
public enum Tabla {
    public static let schemaVersion = 1
    public static let appName = "Tabla Companion"
    public static let companionVersion = "0.2.0"
    /// Native Messaging host name, bundle id and Keychain service.
    public static let nativeHostName = "com.pragnyalabs.tabla"
    public static let pinnedExtensionId = "lpddibbbijjicelbhnfbhaakkpncedjj"

    public static let bridgeProtocolVersion = 1
    /// No frame on the bridge is larger than this (256 KiB).
    public static let bridgeChunkBytes = 262_144
    /// Raw bytes carried by one chunk.data frame.
    public static let bridgeChunkDataBytes = 189_000
    /// A message whose JSON is larger than this (200 KiB) is sent in chunks.
    public static let bridgeChunkThresholdBytes = 204_800
    public static let bridgeMaxTransferBytes = 33_554_432
    /// Changes from the sync folder go to the browser in batches of about this many encoded bytes, far under the transfer limit.
    public static let remoteDeltaBatchBytes = 4_194_304
    public static let bridgeTransferTimeoutMs = 30_000
    public static let bridgeChunkRetries = 2
    public static let bridgeRpcTimeoutMs = 60_000

    public static let rrfK = 60
    public static let rrfCandidateLimit = 200

    public static let mcpConfirmThresholdTabs = 5
    public static let mcpProposalTtlMs = 300_000
    public static let undoRetentionDays = 7

    public static let jevEndpoint = "https://api.typesafe.ai/v1/systemone"
    public static let jevModel = "jev-latest"
    public static let jevAcceptThreshold = 0.8
    public static let jevSmokeBudgetUsd = 0.1
    public static let aiShortlist = 8
    public static let aiMaxTabsPerPrompt = 60

    public static let anthropicEndpoint = "https://api.anthropic.com/v1/messages"
    public static let anthropicModels = ["claude-haiku-5-5", "claude-sonnet-5-5"]
    public static let anthropicDefaultModel = "claude-haiku-5-5"

    public static let backupIntervalMin = 60
    public static let backupDailyRetention = 14
    public static let shareLinkHosts = ["tabla.pragnyalabs.com"]

    /// Fields that describe one browser profile only: never merged, never sent, never clocked.
    public static let localOnlyFields: [EntityStore: [String]] = [
        .spaceGroups: ["pushedHlcByBackend"],
        .spaces: ["pushedHlcByBackend", "activeTabId", "lastOpenedAt", "spaceKindConfidence", "spaceKindRationale", "spaceKindProvider", "spaceKindSkipReason", "spaceKindCheckedKey", "koshaLastSyncedAt"],
        .tabs: ["pushedHlcByBackend", "lastActiveAt"],
        .tabGroups: ["pushedHlcByBackend"],
    ]
    public static let localOnlyFieldNames: Set<String> = Set(localOnlyFields.values.joined())

    /// `~/Library/Application Support/Tabla`, or `$TABLA_HOME` so tests never touch the installed app's data.
    public static func supportDirectory(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL {
        if let home = environment["TABLA_HOME"], !home.isEmpty { return URL(fileURLWithPath: home, isDirectory: true) }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Tabla", isDirectory: true)
    }

    /// The Unix socket the three programs meet on. `$TABLA_SOCKET_PATH` overrides it for tests.
    public static func socketPath(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let path = environment["TABLA_SOCKET_PATH"], !path.isEmpty { return path }
        return supportDirectory(environment: environment).appendingPathComponent("bridge.sock").path
    }
}

public enum EntityStore: String, CaseIterable, Sendable, Codable {
    case spaceGroups, spaces, tabs, tabGroups

    /// The name used in a sync item.
    public var syncType: String {
        switch self {
        case .spaceGroups: "group"
        case .spaces: "space"
        case .tabs: "tab"
        case .tabGroups: "tabGroup"
        }
    }

    public init?(syncType: String) {
        guard let match = EntityStore.allCases.first(where: { $0.syncType == syncType }) else { return nil }
        self = match
    }
}

extension Tabla {
    public static let syncDefaultServerUrl = "https://tabla.pragnyalabs.com"
    public static let syncPullLimit = 500
    public static let syncPushMaxBytes = 1048576
    public static let syncInvalidStrikes = 3
    public static let syncRetryBaseMs = 2000
    public static let syncRetryMaxMs = 60000
    public static let syncSlowProbeAfter = 5
    public static let syncSlowProbeMs = 300000
    public static let e2ePbkdf2Iterations = 600000
    public static let e2ePassphraseMin = 12
    public static let shareMaxPayloadBytes = 5242880
    public static let shareDefaultTtlDays = 30
    public static let shareMaxTtlDays = 365
    public static let sharePasscodeMin = 6
    public static let shareAadPrefix = "tabla-share:v1:"
    public static let maxUrlLength = 8192
    public static let maxTitleLength = 2048
    public static let undoToastMs = 8000
    public static let shareImportMaxTabs = 5000
    public static let syncMaxRounds = 5
    public static let drainedIntakeRetention = 500
    public static let appGroupId = "group.com.pragnyalabs.tabla"
}
