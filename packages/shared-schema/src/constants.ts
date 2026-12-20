// Every tunable number and brand string for Tabla lives here so the extension, the tests and the
// later phases (Mac companion, sync server) read the same values.

export const SCHEMA_VERSION = 1;

export const BRAND = {
  name: 'Tabla',
  fullName: 'Tabla - Tab Manager',
  repoUrl: 'https://github.com/sreenivasanac/tabla-tab-manager',
  backupRootDir: 'Tabla',
  vaultTitle: 'Tabla — Hidden Tabs (Safe to Close)',
  clientId: 'tabla-extension/0.1.0',
} as const;

export const DEFAULT_APPEARANCE = 'dark' as const;
export const DEFAULT_THEME_ID = 'workona-slate';

// Snapshots (`versions` store)
export const MAX_SNAPSHOTS_PER_SPACE = 500;
/** Library-level snapshots (first run, import, restore) hold whole-library payloads, so few are kept. */
export const MAX_SNAPSHOTS_GLOBAL = 100;
export const GLOBAL_SNAPSHOT_SPACE_ID = 'global';
export const SNAPSHOT_COALESCE_MIN = 5;
export const SNAPSHOT_COALESCE_DELTA_TABS = 3;
export const SEARCH_INDEX_MAX_SNAPSHOTS_PER_SPACE = 20;

export const UNDO_RETENTION_DAYS = 7;
export const UNDO_TOAST_MS = 8000;

// Mass-shrink guard: compared against materialized (loaded) tabs only.
export const MASS_SHRINK_PERCENT = 0.3;
export const MASS_SHRINK_ABS_TABS = 20;

export const SWITCH_FENCE_SETTLE_MS = 400;
export const STARTUP_QUIET_MS = 4000;
export const STARTUP_MAX_MS = 10_000;
export const NEW_WINDOW_CLASSIFY_FIRST_MS = 1000;
export const NEW_WINDOW_CLASSIFY_MS = 4000;
export const SAVE_DEBOUNCE_MS = 1500;
export const SWITCH_QUEUE_WATCHDOG_MS = 30_000;
export const SHUTDOWN_FREEZE_MS = 30_000;
export const SHUTDOWN_EARLY_CHECK_MS = 1500;
/** A closed window's binding is remembered this long, so a slow quit still re-binds it at the next start. */
export const SOFT_CLOSE_MS = 60_000;
export const UI_INTENT_MAX_AGE_MS = 10_000;

export const REBIND_MIN_OVERLAP = 3;
export const REBIND_CONTAINMENT = 0.8;
export const REBIND_COVERAGE = 0.5;
export const REBIND_POST_BOOT_COVERAGE = 0.8;

export const VAULT_MAX_LIVE_SPACES = 5;
export const VAULT_MAX_LIVE_TABS = 150;
export const PARKED_SOUND_GRACE_MIN = 5;
// Zero-width joiner suffix that marks Tabla's parked tab group without showing in its title.
export const PARKED_GROUP_MARKER = '\u200d';
export const LAZY_MATERIALIZE_THRESHOLD = 30;
export const LAZY_MATERIALIZE_NEIGHBORS = 15;
export const DRAG_LOCK_RETRY_MS = [100, 200, 300] as const;
export const HOME_TAB_REPIN_MAX = 2;
export const HOME_TAB_REPIN_WINDOW_MS = 10_000;

export const BACKUP_INTERVAL_MIN = 60;
export const BACKUP_DAILY_RETENTION = 14;
export const UNINSTALL_URL_MAX = 1023;

/** Hosts that serve Tabla share links (`/s/<token>#k=<key>`); the key part is never stored. A self-hosted server's host is added at run time with setShareLinkHosts (url.ts). */
export const SHARE_LINK_HOSTS = ['tabla.pragnyalabs.com'] as const;

export const MAX_URL_LENGTH = 8192;
export const MAX_TITLE_LENGTH = 2048;

export const SPACE_COLORS = ['red', 'purple', 'orange', 'green', 'magenta', 'teal', 'blue', 'neutral'] as const;
export type SpaceColor = (typeof SPACE_COLORS)[number];

/**
 * Fields that describe this browser profile only (what is open, what was active, sync bookkeeping,
 * AI notes). They carry no field clock, never move an entity's clock, and are left out of sync
 * items and backup files, so they cause no sync churn and cannot collide after a restore.
 */
export const LOCAL_ONLY_FIELDS = {
  spaceGroups: ['pushedHlcByBackend'],
  spaces: ['pushedHlcByBackend', 'activeTabId', 'lastOpenedAt', 'spaceKindConfidence', 'spaceKindRationale', 'spaceKindProvider', 'spaceKindSkipReason', 'spaceKindCheckedKey', 'koshaLastSyncedAt'],
  tabs: ['pushedHlcByBackend', 'lastActiveAt'],
  tabGroups: ['pushedHlcByBackend'],
} as const;
/** Every local-only field name; the names are unique across the four entity stores. */
export const LOCAL_ONLY_FIELD_NAMES: ReadonlySet<string> = new Set(Object.values(LOCAL_ONLY_FIELDS).flat());

export const ALARM = {
  backup: 'tabla:backup',
  startupDeadline: 'tabla:startup-deadline',
  shutdownDeadline: 'tabla:shutdown-deadline',
  parkedGrace: 'tabla:parked-grace',
  softClose: 'tabla:soft-close',
  prune: 'tabla:prune',
  /** Recovery sweep for Kosha archives whose 8 s timer died with the service worker. */
  koshaSweep: 'tabla:kosha-sweep',
  /** Periodic sync with the server and Google Drive; edits in between are pushed after a short pause. */
  sync: 'tabla:sync',
} as const;

export const LOCK = {
  commit: 'tabla:commit',
  win: (windowId: number) => `tabla:win:${windowId}`,
  /** Reserves a Space while a window is switching to it, so it cannot be opened twice at once. */
  space: (spaceId: string) => `tabla:space:${spaceId}`,
} as const;

// ---------------------------------------------------------------------------------------------
// Phase 2: Mac companion bridge, AI, hybrid search, MCP, Kosha mirror
// ---------------------------------------------------------------------------------------------

/** Native Messaging host name; also the companion's bundle id and Keychain service. */
export const NATIVE_HOST_NAME = 'com.pragnyalabs.tabla';
/** The extension id that follows from MANIFEST_KEY in apps/extension/wxt.config.ts. */
export const PINNED_EXTENSION_ID = 'lpddibbbijjicelbhnfbhaakkpncedjj';
export const BRIDGE_PROTOCOL_VERSION = 1;
/** No frame on the bridge is larger than this (256 KiB), in either direction. */
export const BRIDGE_CHUNK_BYTES = 262_144;
/** Raw bytes carried by one chunk.data frame: base64 of this, plus the envelope, stays under BRIDGE_CHUNK_BYTES. */
export const BRIDGE_CHUNK_DATA_BYTES = 189_000;
/** A message whose JSON is larger than this (200 KiB) is sent in chunks. */
export const BRIDGE_CHUNK_THRESHOLD_BYTES = 204_800;
/** A transfer larger than this (32 MiB) is refused with ERR_FRAME_TOO_LARGE. */
export const BRIDGE_MAX_TRANSFER_BYTES = 33_554_432;
export const BRIDGE_TRANSFER_TIMEOUT_MS = 30_000;
export const BRIDGE_CHUNK_RETRIES = 2;
export const BRIDGE_RPC_TIMEOUT_MS = 60_000;
export const BRIDGE_BACKOFF_MIN_MS = 1_000;
export const BRIDGE_BACKOFF_MAX_MS = 30_000;

/** Reciprocal rank fusion of keyword and meaning results. */
export const RRF_K = 60;
export const RRF_CANDIDATE_LIMIT = 200;

/** An MCP change touching more tabs than this, or any destructive one, needs approval in the Mac app. */
export const MCP_CONFIRM_THRESHOLD_TABS = 5;
export const MCP_PROPOSAL_TTL_MS = 300_000;

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-latest';
/** Confidence at or above which an AI classification is acted on (Kosha auto-sync, a suggested move). */
export const JEV_ACCEPT_THRESHOLD = 0.8;
export const JEV_SMOKE_BUDGET_USD = 0.1;
/** How many candidate Spaces an AI prompt may list. */
export const AI_SHORTLIST = 8;
/** The most tabs of one Space an AI prompt describes. */
export const AI_MAX_TABS_PER_PROMPT = 60;

export const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5'] as const;
export type AnthropicModel = (typeof ANTHROPIC_MODELS)[number];
export const ANTHROPIC_DEFAULT_MODEL: AnthropicModel = 'claude-haiku-5-5';
/** How each AI provider is named to the person. */
export const AI_PROVIDER_LABELS: Record<string, string> = { 'apple-intelligence': 'Apple Intelligence', anthropic: 'Claude', jev: 'Jev' };

export const SYNC_RETRY_BASE_MS = 2_000;
export const SYNC_RETRY_MAX_MS = 60_000;
export const KOSHA_LOG_MAX = 50;
/** Chrome alarms cannot fire sooner than 30 s: the upper bound for an archive after a worker restart. */
export const KOSHA_SWEEP_MIN = 0.5;

// ---------------------------------------------------------------------------------------------
// Phase 3: sync server, Google Drive, end-to-end encryption, share links
// ---------------------------------------------------------------------------------------------

export const SYNC_DEFAULT_SERVER_URL = 'https://tabla.pragnyalabs.com';
/** Encoded JSON of one push request stays under this (1 MiB). */
export const SYNC_PUSH_MAX_BYTES = 1_048_576;
/** Items asked for in one pull. */
export const SYNC_PULL_LIMIT = 500;
/** Encoded JSON body of a share upload stays under this (5 MiB), checked before anything is sent. */
export const SHARE_MAX_PAYLOAD_BYTES = 5_242_880;
/** The server and nginx refuse a larger request body (6 MiB). */
export const HTTP_BODY_LIMIT = 6_291_456;
export const SHARE_DEFAULT_TTL_DAYS = 30;
export const SHARE_MAX_TTL_DAYS = 365;
export const SHARE_PASSCODE_MIN = 6;
/** Passcode tries on one share link from one address. */
export const SHARE_UNLOCK_RATE_MAX = 5;
export const SHARE_UNLOCK_RATE_WINDOW_MS = 600_000;
/** What a share's ciphertext is bound to: `tabla-share:v1:<shareId>`. */
export const SHARE_AAD_PREFIX = 'tabla-share:v1:';
export const SHARE_FILE_SUFFIX = '.tabla-share.json';
export const E2E_PBKDF2_ITERATIONS = 600_000;
export const E2E_PASSPHRASE_MIN = 12;
export const SYNC_ALARM_MIN = 5;
export const SYNC_PUSH_DEBOUNCE_MS = 2_000;
/** After this many server errors in a row, sync only probes every SYNC_SLOW_PROBE_MS. */
export const SYNC_SLOW_PROBE_AFTER = 5;
export const SYNC_SLOW_PROBE_MS = 300_000;
/** An item the server calls invalid this many times is set aside instead of retried for ever. */
export const SYNC_INVALID_STRIKES = 3;

export const GDRIVE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GDRIVE_API_BASE = 'https://www.googleapis.com';
export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
/** A device's own ops file is folded into its snapshot once it holds this many lines. */
export const GDRIVE_COMPACT_LINES = 2_000;
