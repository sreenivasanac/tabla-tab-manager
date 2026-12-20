import { z } from 'zod';
import { LAZY_MATERIALIZE_THRESHOLD, SCHEMA_VERSION, VAULT_MAX_LIVE_SPACES, VAULT_MAX_LIVE_TABS, DEFAULT_APPEARANCE, DEFAULT_THEME_ID } from './constants';
import { EntityStateSchema, HlcSchema, SpaceColorSchema, SpaceGroupSchema, SpaceKindSchema, SpaceSchema, TabGroupColorSchema, TabGroupRecordSchema, TabRecordSchema, stripLocalOnly } from './entities';
import type { EntityByStore, EntityStore, Space, SpaceGroup, TabGroupRecord, TabRecord } from './entities';
import { redactShareKey } from './url';
import { ThemeSchemaV1, type ThemeV1 } from './theme';

// ---------------------------------------------------------------------------------------------
// Phase 3: sync server and cloud adapters. DRAFT (v1-draft): these shapes, the bridge, the share
// bundle and the Kosha envelope are typed so Phase 1 data stays compatible, but none is frozen
// until its phase ships. Their fixtures live in tests/fixtures/draft-*.json.
// ---------------------------------------------------------------------------------------------

export const EncryptedPayloadV1 = z.object({
  v: z.literal(1),
  alg: z.literal('AES-256-GCM'),
  kdf: z.literal('PBKDF2-SHA256'),
  saltB64: z.string(),
  ivB64: z.string(),
  /** UTF8("<entityType>:<entityId>:<hlc>:<state>") so routing metadata is authenticated. */
  aad: z.string(),
  ctB64: z.string(),
});
export type EncryptedPayload = z.infer<typeof EncryptedPayloadV1>;

export const SyncEntityTypeSchema = z.enum(['group', 'space', 'tab', 'tabGroup']);
const syncItemBase = { entityType: SyncEntityTypeSchema, entityId: z.string(), hlc: HlcSchema, state: EntityStateSchema };
// The flag decides the payload shape: an item marked encrypted must carry a supported envelope.
export const SyncItemV1 = z.discriminatedUnion('encrypted', [
  z.looseObject({ ...syncItemBase, encrypted: z.literal(true), payload: EncryptedPayloadV1 }),
  z.looseObject({ ...syncItemBase, encrypted: z.literal(false), payload: z.record(z.string(), z.unknown()) }),
]);
export const SyncPushRequestV1 = z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION), deviceId: z.string(), batchId: z.string(), items: z.array(SyncItemV1) });
export const SyncPushResponseV1 = z.object({
  accepted: z.number().int(),
  serverCursor: z.string(),
  rejected: z.array(z.object({ entityType: z.string(), entityId: z.string(), hlc: HlcSchema, code: z.enum(['invalid', 'too_large', 'schema', 'conflict']), message: z.string() })),
  conflicts: z.array(z.object({ entityType: z.string(), entityId: z.string(), serverItem: SyncItemV1 })),
});
export const SyncPullResponseV1 = z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION), serverCursor: z.string(), hasMore: z.boolean(), isEmptyStore: z.boolean(), items: z.array(SyncItemV1) });
export const SyncEnvelopeV1 = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('push'), body: SyncPushRequestV1 }),
  z.object({ kind: z.literal('pushResponse'), body: SyncPushResponseV1 }),
  z.object({ kind: z.literal('pullResponse'), body: SyncPullResponseV1 }),
]);
export type SyncEnvelope = z.infer<typeof SyncEnvelopeV1>;

const SYNC_ENTITY_TYPE: Record<EntityStore, z.infer<typeof SyncEntityTypeSchema>> = { spaceGroups: 'group', spaces: 'space', tabs: 'tab', tabGroups: 'tabGroup' };

/**
 * The plain (not yet encrypted) sync item for an entity. Fields that belong to this browser profile
 * only are left out, with their clocks, and a Tabla share link loses its key once more here, so no
 * later code path can put either on the wire.
 */
export function toSyncItem<S extends EntityStore>(store: S, entity: EntityByStore[S]) {
  const { id, hlc, state, ...payload } = stripLocalOnly(store, entity) as Record<string, unknown> & { id: string; hlc: string; state: 0 | 1 | 2 };
  for (const key of ['url', 'title', 'strictUrlKey', 'looseUrlKey', 'favIconUrl']) if (typeof payload[key] === 'string') payload[key] = redactShareKey(payload[key] as string);
  return { entityType: SYNC_ENTITY_TYPE[store], entityId: id, hlc, state, encrypted: false as const, payload };
}

// ---------------------------------------------------------------------------------------------
// Phase 2: native messaging bridge to the Mac companion, and local folder sync
// ---------------------------------------------------------------------------------------------

const bridgeDomain = ['library.syncSnapshot', 'library.delta', 'library.remoteDelta', 'ai.suggestSpaceName', 'ai.suggestMoves', 'ai.classifySpace', 'ai.reorganize', 'search.semantic', 'mcp.request', 'mcp.response'] as const;
export const NativeBridgeMessageV1 = z.discriminatedUnion('type', [
  z.object({
    protocolVersion: z.literal(1),
    type: z.literal('hello'),
    deviceId: z.string(),
    profileLabel: z.string(),
    capabilities: z.object({ foundationModels: z.boolean(), localEmbeddings: z.boolean(), jevConfigured: z.boolean(), byoLlmConfigured: z.boolean(), icloudAvailable: z.boolean() }),
  }),
  z.object({ type: z.literal('chunk.begin'), transferId: z.string(), messageType: z.string(), totalBytes: z.number().int(), totalChunks: z.number().int(), sha256: z.string() }),
  z.object({ type: z.literal('chunk.data'), transferId: z.string(), index: z.number().int(), dataB64: z.string() }),
  z.object({ type: z.literal('chunk.commit'), transferId: z.string() }),
  z.object({ type: z.literal('chunk.ack'), transferId: z.string() }),
  z.object({ type: z.literal('chunk.error'), transferId: z.string(), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('error'), id: z.string(), code: z.enum(['ERR_FRAME_TOO_LARGE', 'ERR_SCHEMA_VERSION', 'ERR_UNAVAILABLE', 'ERR_TIMEOUT']), message: z.string() }),
  // A domain payload may carry its own schemaVersion; one from a newer major version is refused.
  ...bridgeDomain.map((type) => z.object({ type: z.literal(type), id: z.string(), payload: z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION).optional() }) })),
]);
export type NativeBridgeMessage = z.infer<typeof NativeBridgeMessageV1>;

export const FolderSyncV1 = z.object({
  manifest: z.object({ schemaVersion: z.literal(SCHEMA_VERSION), devices: z.record(z.string(), z.object({ label: z.string(), lastSeenAt: z.number() })) }),
  /** One line of ops/<deviceId>.jsonl: each device appends only to its own file. */
  op: z.object({ deviceId: z.string(), hlc: HlcSchema, item: SyncItemV1 }),
});

// Loose at every level: fields a newer build adds survive a round trip through this one.
export const ShareBundleV1 = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  shareId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  createdAt: z.number(),
  expiresAt: z.number().optional(),
  spaces: z.array(z.looseObject({ title: z.string(), color: SpaceColorSchema, tabs: z.array(z.looseObject({ title: z.string(), url: z.string() })) })),
});
export type ShareBundle = z.infer<typeof ShareBundleV1>;

// ---------------------------------------------------------------------------------------------
// Local settings and shortcuts (stored in IDB `meta`, never synced)
// ---------------------------------------------------------------------------------------------

/** In-app shortcut matched on event.code so macOS Option keys work (⌥W reports key "∑"). */
export const ShortcutBindingSchema = z.object({ code: z.string(), alt: z.boolean(), ctrl: z.boolean(), meta: z.boolean(), shift: z.boolean() });
export type ShortcutBinding = z.infer<typeof ShortcutBindingSchema>;

// Field schemas without defaults: a patch built from these never invents a value for a field the
// caller did not send. Defaults are applied only when the complete settings object is read.
const settingsFields = {
  hostMode: z.enum(['homeTab', 'sidePanel']),
  switchMode: z.enum(['vault', 'close']),
  appearance: z.enum(['dark', 'light', 'system']),
  vaultMaxLiveSpaces: z.number().int().min(0).max(50),
  vaultMaxLiveTabs: z.number().int().min(0).max(2000),
  showTabCounts: z.boolean(),
  pinScope: z.enum(['window', 'space']),
  lazyThreshold: z.number().int().min(1).max(500),
  backupEnabled: z.boolean(),
  shortcuts: z.record(z.string(), ShortcutBindingSchema),
};
const SettingsShape = z.object({
  hostMode: settingsFields.hostMode.default('homeTab'),
  switchMode: settingsFields.switchMode.default('vault'),
  appearance: settingsFields.appearance.default(DEFAULT_APPEARANCE),
  vaultMaxLiveSpaces: settingsFields.vaultMaxLiveSpaces.default(VAULT_MAX_LIVE_SPACES),
  vaultMaxLiveTabs: settingsFields.vaultMaxLiveTabs.default(VAULT_MAX_LIVE_TABS),
  showTabCounts: settingsFields.showTabCounts.default(true),
  pinScope: settingsFields.pinScope.default('window'),
  lazyThreshold: settingsFields.lazyThreshold.default(LAZY_MATERIALIZE_THRESHOLD),
  backupEnabled: settingsFields.backupEnabled.default(true),
  shortcuts: settingsFields.shortcuts.default({}),
});
export const SettingsPatchSchema = z.object(settingsFields).partial();
export const SettingsSchema = SettingsShape.loose();
export type Settings = z.infer<typeof SettingsShape>;
export const DEFAULT_SETTINGS: Settings = SettingsShape.parse({});

export const ThemeConfigSchema = z.object({ presetId: z.string().default(DEFAULT_THEME_ID), customTheme: ThemeSchemaV1.optional() });
export type ThemeConfig = { presetId: string; customTheme?: ThemeV1 };

// ---------------------------------------------------------------------------------------------
// UI <-> service worker state
// ---------------------------------------------------------------------------------------------

export interface LiveTabFlags { audible?: true; discarded?: true; muted?: true; active?: true; chromeTabId: number }
export interface BindingView {
  windowId: number;
  spaceId: string;
  /** Records of this Space that are saved but not loaded in the window yet. */
  deferredTabIds: string[];
  /** A change in this window is waiting to be written. */
  saving?: true;
  /** The last write for this window failed; it is being retried. */
  saveFailed?: true;
  /** Flags for the tabs that are loaded, keyed by TabRecord id. */
  live: Record<string, LiveTabFlags>;
  /** Set when the window lost many tabs at once and Tabla refused to overwrite the Space. */
  shrinkPending?: { from: number; to: number };
}
export interface VaultSpaceView { tabCount: number; audible: boolean; muted: boolean }
export interface BackupStatus { state: 'idle' | 'running' | 'ok' | 'interrupted'; lastAt?: number; path?: string; bytes?: number; error?: string; priorFolders: string[] }
export interface FirstRunOffer { at: number; dismissed: boolean; windows: Array<{ windowId: number; title: string; tabCount: number; adoptedSpaceId?: string }> }
export interface UiIntent { windowId: number; intent: 'search' | 'switcher' | 'new-space' | 'quick-move' | 'palette' | 'close-space'; subjectTabId?: number; at: number }
export interface RuntimeView {
  bindings: Record<string, BindingView>;
  vault: { windowId: number | null; spaces: Record<string, VaultSpaceView> };
  settings: Settings;
  themeConfig: ThemeConfig;
  recoveryPending: boolean;
  restoring: boolean;
  backup: BackupStatus;
  firstRunOffer: FirstRunOffer | null;
  lastActiveContentTabByWindow: Record<string, { chromeTabId: number; title: string; tabId?: string }>;
  /**
   * The content tab that was active before the current one (local, never synced). `spaceId` and
   * `tabId` name the Space and saved tab it belongs to now, wherever the browser tab sits (its own
   * window, the Vault, a parked group); they are absent for a tab Tabla does not track.
   */
  previousTab?: { chromeTabId: number; windowId: number; title: string; spaceId?: string; tabId?: string };
  profileLabel: string;
  deviceId8: string;
  libraryHlc: string;
  storage?: { usageBytes: number; persisted: boolean };
}
export interface LibraryView { spaceGroups: SpaceGroup[]; spaces: Space[]; tabs: TabRecord[]; tabGroups: TabGroupRecord[] }
export interface FullState extends LibraryView { stateRev: number; runtime: RuntimeView; intent?: UiIntent }
/** Committed change set. Entities are replaced by id; anything with state 2 is dropped by the UI. */
export interface StatePatch { type: 'STATE_PATCH'; stateRev: number; changed: Partial<LibraryView>; runtime: RuntimeView; toast?: UndoToast }
export interface UndoToast { message: string; batchId?: string }

export interface SnapshotTab { id: string; url: string; title: string; pinned: boolean; tabGroupId?: string; splitViewPairId?: string; importedFrom?: 'workona-resource' }
export interface SnapshotTabGroup { id: string; title: string; color: TabGroupRecord['color']; collapsed: boolean }
/** One self-contained snapshot: everything needed to show or restore it is in the record itself. */
export interface SnapshotView { id: string; spaceId: string; at: number; reason: string; activeTabId: string | null; tabGroups: SnapshotTabGroup[]; tabs: SnapshotTab[] }
export interface UndoEntryView { batchId: string; at: number; label: string; undoneAt?: number; expiresAt: number }
export interface ImportSummary {
  groups: number; spaces: number; archivedSpaces: number; skippedEmptyArchived: number; tabs: number; archivedTabs: number;
  resourcesSkipped: number; resourcesImported: number; droppedWorkonaUrls: number; rejectedUrls: number;
  warnings: { file: number; chrome: number }; duplicates: { strict: number; loose: number }; batchId?: string;
}
export interface DuplicateGroup { key: string; match: 'strict' | 'loose'; spaceId: string; tabs: Array<{ id: string; title: string; url: string }>; /** Tab ids suggested for removal (all but the oldest). */ remove: string[] }

// ---------------------------------------------------------------------------------------------
// SwRpc: every UI -> service worker request
// ---------------------------------------------------------------------------------------------

const id = z.string().min(1);
const win = z.number().int();
const hlcGuard = z.string().optional();
/** Bulk destructive actions must say which library revision their preview was made from. */
const hlcRequired = z.string();
const SpacePatch = SpaceSchema.strip().pick({ title: true, description: true, color: true, groupId: true, order: true, spaceKind: true, koshaSyncEnabled: true }).partial();

export const SwRpcRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('GET_STATE'), sinceRev: z.number().optional(), windowId: win.optional() }),
  z.object({ type: z.literal('SWITCH_SPACE'), windowId: win, targetSpaceId: id, openInNewWindow: z.boolean().optional() }),
  z.object({ type: z.literal('ADOPT_WINDOW'), windowId: win, title: z.string().optional(), groupId: id.optional(), color: SpaceColorSchema.optional() }),
  z.object({ type: z.literal('DISMISS_FIRST_RUN') }),
  z.object({ type: z.literal('CLOSE_SPACE'), spaceId: id, windowId: win.optional() }),
  z.object({ type: z.literal('CLOSE_ALL_SPACES'), exceptWindowId: win.optional() }),
  z.object({ type: z.literal('CLOSE_ALL_UNSAVED_SPACES'), exceptWindowId: win.optional() }),
  z.object({ type: z.literal('CLEAR_UNSAVED_CLOSED'), spaceIds: z.array(id), expectedLibraryHlc: hlcRequired }),
  z.object({ type: z.literal('CREATE_SPACE'), title: z.string(), groupId: id.nullable().optional(), color: SpaceColorSchema.optional(), isTemporary: z.boolean().optional(), spaceKind: SpaceKindSchema.optional(), openInWindowId: win.optional(), fromTabIds: z.array(id).optional(), fromSpaceId: id.optional() }),
  z.object({ type: z.literal('UPDATE_SPACE'), spaceId: id, patch: SpacePatch, expectedLibraryHlc: hlcGuard }),
  z.object({ type: z.literal('DUPLICATE_SPACE'), spaceId: id }),
  z.object({ type: z.literal('ARCHIVE_SPACE'), spaceId: id, archived: z.boolean(), expectedLibraryHlc: hlcGuard }),
  z.object({ type: z.literal('DELETE_SPACE'), spaceId: id, expectedLibraryHlc: hlcGuard }),
  z.object({ type: z.literal('CREATE_GROUP'), title: z.string() }),
  z.object({ type: z.literal('UPDATE_GROUP'), groupId: id, patch: SpaceGroupSchema.strip().pick({ title: true, order: true, collapsed: true }).partial() }),
  z.object({ type: z.literal('DELETE_GROUP'), groupId: id }),
  z.object({ type: z.literal('MOVE_TABS'), tabIds: z.array(id), fromSpaceId: id, toSpaceId: id, toIndex: z.number().int().min(0).optional(), copy: z.boolean().optional(), openInWindowId: win.optional() }),
  z.object({ type: z.literal('REORDER_TABS'), spaceId: id, orderedIds: z.array(id) }),
  z.object({ type: z.literal('MOVE_CHROME_TAB'), chromeTabId: z.number().int(), toSpaceId: id, copy: z.boolean().optional() }),
  z.object({ type: z.literal('CLOSE_TABS'), tabIds: z.array(id), spaceId: id }),
  z.object({ type: z.literal('SORT_TABS'), spaceId: id, by: z.enum(['title', 'domain']) }),
  z.object({ type: z.literal('RELOAD_TABS'), spaceId: id }),
  z.object({ type: z.literal('FOCUS_TAB'), spaceId: id, tabId: id, windowId: win, newCopy: z.boolean().optional(), background: z.boolean().optional() }),
  z.object({ type: z.literal('OPEN_URL'), url: z.string(), windowId: win, background: z.boolean().optional() }),
  z.object({ type: z.literal('MUTE_SPACE_TABS'), spaceId: id, muted: z.boolean() }),
  z.object({ type: z.literal('LOAD_DEFERRED_TAB'), spaceId: id, tabId: id }),
  z.object({ type: z.literal('RESOLVE_SHRINK'), windowId: win, action: z.enum(['keep', 'restore']) }),
  z.object({ type: z.literal('LIST_SNAPSHOTS'), spaceId: id }),
  z.object({ type: z.literal('RESTORE_SNAPSHOT'), spaceId: id, snapshotId: id, tabIds: z.array(id).optional(), expectedLibraryHlc: hlcGuard }),
  z.object({ type: z.literal('LIST_UNDO_JOURNAL') }),
  z.object({ type: z.literal('UNDO_BATCH'), batchId: id }),
  z.object({ type: z.literal('PREVIEW_WORKONA'), rawJson: z.string() }),
  z.object({ type: z.literal('IMPORT_WORKONA'), rawJson: z.string(), options: z.object({ includeEmptyArchived: z.boolean(), importLegacyResourcesAsTabs: z.boolean() }) }),
  z.object({ type: z.literal('LIST_DUPLICATES'), spaceId: id.optional() }),
  z.object({ type: z.literal('APPLY_DUPLICATE_CLEANUP'), removals: z.array(id), match: z.enum(['strict', 'loose']).optional(), expectedLibraryHlc: hlcRequired }),
  z.object({ type: z.literal('FOCUS_CHROME_TAB'), chromeTabId: z.number().int(), windowId: win.optional() }),
  z.object({ type: z.literal('EXPORT_BACKUP'), download: z.boolean().optional(), includeHistory: z.boolean().optional() }),
  z.object({ type: z.literal('RESTORE_BACKUP'), rawJson: z.string(), expectedLibraryHlc: hlcGuard }),
  z.object({ type: z.literal('RECORD_FRECENCY'), looseUrlKey: z.string() }),
  z.object({ type: z.literal('LIST_FRECENCY') }),
  z.object({ type: z.literal('LIST_SEARCH_SNAPSHOT_TABS') }),
  z.object({ type: z.literal('UPDATE_SETTINGS'), patch: SettingsPatchSchema.extend({ profileLabel: z.string().min(1).max(40).optional() }) }),
  z.object({ type: z.literal('UPDATE_THEME'), presetId: z.string().optional(), customTheme: z.unknown().optional() }),
  z.object({ type: z.literal('UI_READY'), windowId: win, persisted: z.boolean().optional(), usageBytes: z.number().optional() }),
]);
export type SwRpcRequest = z.infer<typeof SwRpcRequestSchema>;
export type SwRpcType = SwRpcRequest['type'];

export type ErrorCode = 'BAD_REQUEST' | 'NOT_FOUND' | 'STALE' | 'BUSY' | 'RECOVERING' | 'SCHEMA_VERSION' | 'INVALID_FILE' | 'PARTIAL' | 'INTERNAL';
export type SwRpcResponse<T = unknown> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };

/** Typed for Phases 2–3; the Phase 1 service worker answers these with BAD_REQUEST. */
export const FutureSwRpcTypes = ['SYNC_NOW', 'CREATE_SHARE', 'LIST_SHARES', 'REVOKE_SHARE', 'KOSHA_SYNC_SPACE'] as const;

// ---------------------------------------------------------------------------------------------
// Phase 2: MCP tool contracts (`tabla-mcp`)
// ---------------------------------------------------------------------------------------------

export const McpTools = {
  tabla_list_spaces: z.object({ includeArchived: z.boolean().optional(), groupId: z.string().optional() }),
  tabla_search: z.object({ query: z.string(), scope: z.array(z.enum(['tabs', 'snapshots', 'archived'])).optional(), limit: z.number().int().optional() }),
  tabla_get_space: z.object({ spaceId: z.string() }),
  tabla_propose_organization: z.object({ spaceIds: z.array(z.string()).optional(), mode: z.enum(['auto-name', 'move-misplaced', 'reorganize', 'classify-kind']) }),
  tabla_apply_changes: z.object({ ops: z.array(z.record(z.string(), z.unknown())), proposalId: z.string().optional(), confirmToken: z.string().optional() }),
  tabla_restore_snapshot: z.object({ spaceId: z.string(), snapshotId: z.string(), tabIds: z.array(z.string()).optional(), proposalId: z.string().optional(), confirmToken: z.string().optional() }),
  tabla_undo_batch: z.object({ batchId: z.string() }),
  tabla_get_theme: z.object({}),
  tabla_set_theme: z.object({ presetId: z.string().optional(), customTheme: ThemeSchemaV1.optional() }),
} as const;

// ---------------------------------------------------------------------------------------------
// Backup file
// ---------------------------------------------------------------------------------------------

// A backup is the library and nothing else: the four entity lists with their ids, order, groups,
// flags and unnamed (temporary) Spaces, and snapshot history only when the person asked for it.
// It never holds what belongs to one browser profile: no device id to adopt (deviceId8 only names
// where the file came from; a restore keeps the destination's own), no window bindings, no Vault
// window id, no switch log, no sync cursors, and none of LOCAL_ONLY_FIELDS.
const BackupSnapshotV1 = z.looseObject({
  id: id,
  spaceId: id,
  createdAt: z.number(),
  reason: z.string(),
  activeTabId: z.string().nullable(),
  tabGroups: z.array(z.looseObject({ id: id, title: z.string(), color: TabGroupColorSchema, collapsed: z.boolean() })),
  tabs: z.array(z.looseObject({ id: id, url: z.string().max(8192), title: z.string(), pinned: z.boolean() })),
});
export type BackupSnapshot = z.infer<typeof BackupSnapshotV1>;

const BackupShape = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  app: z.literal('tabla'),
  exportedAt: z.number(),
  deviceId8: z.string(),
  profileLabel: z.string(),
  spaceGroups: z.array(SpaceGroupSchema),
  // Local-only fields are absent from a file written by this build and ignored in any other.
  spaces: z.array(SpaceSchema.partial({ activeTabId: true, lastOpenedAt: true })),
  tabs: z.array(TabRecordSchema.partial({ lastActiveAt: true })),
  tabGroups: z.array(TabGroupRecordSchema),
  /** Per-Space snapshot history, present only in an export that asked for it. */
  snapshots: z.array(BackupSnapshotV1).optional(),
});
export const BackupV1 = BackupShape.loose();
export type Backup = z.infer<typeof BackupShape>;
/** Keys that must never appear at the top level of a backup file. */
export const BACKUP_EXCLUDED_KEYS = ['deviceId', 'windowBindings', 'vaultWindowId', 'vaultTabs', 'wal', 'syncCursors', 'pushedHlcByBackend'] as const;
