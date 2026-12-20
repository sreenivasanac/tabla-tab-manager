import { z } from 'zod';
import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_MODELS, BRIDGE_PROTOCOL_VERSION, LAZY_MATERIALIZE_THRESHOLD, MCP_CONFIRM_THRESHOLD_TABS, SCHEMA_VERSION, VAULT_MAX_LIVE_SPACES, VAULT_MAX_LIVE_TABS, DEFAULT_APPEARANCE, DEFAULT_THEME_ID } from './constants';
import { EntityStateSchema, HlcSchema, SpaceColorSchema, SpaceGroupSchema, SpaceKindSchema, SpaceSchema, TabGroupColorSchema, TabGroupRecordSchema, TabRecordSchema, localOnlyDefaults, stripLocalOnly } from './entities';
import type { EntityByStore, EntityStore, Space, SpaceGroup, TabGroupRecord, TabRecord } from './entities';
import { redactShareKey } from './url';
import { ThemeSchemaV1, type ThemeV1 } from './theme';

// ---------------------------------------------------------------------------------------------
// Phase 3: sync server and cloud adapters. These shapes and the share bundle shipped with Phase 3
// and are frozen: tests/fixtures/golden-{sync,share,encrypted}.json, checked by pnpm test, swift
// test and cargo test. The bridge and the Kosha envelope shipped with Phase 2 and are frozen:
// tests/fixtures/golden-bridge.json and golden-kosha.json.
// ---------------------------------------------------------------------------------------------

export const EncryptedPayloadV1 = z.object({
  v: z.literal(1),
  alg: z.literal('AES-256-GCM'),
  /** `none`: the key is random and travels apart from the data (a share link's `#k=`); `saltB64` is then empty. */
  kdf: z.enum(['PBKDF2-SHA256', 'none']),
  saltB64: z.string(),
  ivB64: z.string(),
  /** UTF8("<entityType>:<entityId>:<hlc>:<state>") so routing metadata is authenticated; `tabla-share:v1:<shareId>` for a share. */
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
export type SyncItem = z.infer<typeof SyncItemV1>;
/** `baseServerCursor`: the last server change this device has merged. An item another device changed after it comes back as a conflict instead of being overwritten. */
export const SyncPushRequestV1 = z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION), deviceId: z.string(), batchId: z.string(), baseServerCursor: z.string().optional(), items: z.array(SyncItemV1) });
export type SyncPushRequest = z.infer<typeof SyncPushRequestV1>;
export const SyncPushResponseV1 = z.object({
  accepted: z.number().int(),
  serverCursor: z.string(),
  rejected: z.array(z.object({ entityType: z.string(), entityId: z.string(), hlc: HlcSchema, code: z.enum(['invalid', 'too_large', 'schema', 'conflict']), message: z.string() })),
  conflicts: z.array(z.object({ entityType: z.string(), entityId: z.string(), serverItem: SyncItemV1 })),
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseV1>;
/** `storeId`: which database answered. A server that was reset is another one, even when its sequence is back at the same number. */
export const SyncPullResponseV1 = z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION), serverCursor: z.string(), hasMore: z.boolean(), isEmptyStore: z.boolean(), storeId: z.string().optional(), items: z.array(SyncItemV1) });
export type SyncPullResponse = z.infer<typeof SyncPullResponseV1>;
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
  // Every text in the payload, at any depth: an entity can carry fields a newer build (or a
  // restored backup) added, and a share key in one of those must not travel either. The fields
  // themselves are kept as they are.
  return { entityType: SYNC_ENTITY_TYPE[store], entityId: id, hlc, state, encrypted: false as const, payload: redactDeep(payload) as Record<string, unknown> };
}

function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactShareKey(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}

const STORE_OF_SYNC_TYPE: Record<z.infer<typeof SyncEntityTypeSchema>, EntityStore> = { group: 'spaceGroups', space: 'spaces', tab: 'tabs', tabGroup: 'tabGroups' };
const ENTITY_SCHEMA = { spaceGroups: SpaceGroupSchema, spaces: SpaceSchema, tabs: TabRecordSchema, tabGroups: TabGroupRecordSchema } as const;

/**
 * The entity a plain sync item describes, with this profile's own defaults for the fields that
 * never travel. Returns null for an encrypted item or one that does not pass the entity's schema,
 * so a damaged line in a sync folder is skipped instead of written.
 */
export function fromSyncItem(raw: unknown): { store: EntityStore; entity: EntityByStore[EntityStore] } | null {
  const item = SyncItemV1.safeParse(raw);
  if (!item.success || item.data.encrypted) return null;
  const store = STORE_OF_SYNC_TYPE[item.data.entityType];
  const payload = item.data.payload as Record<string, unknown>;
  const candidate = { ...localOnlyDefaults(store, payload), ...payload, id: item.data.entityId, hlc: item.data.hlc, state: item.data.state };
  const parsed = ENTITY_SCHEMA[store].safeParse(candidate);
  return parsed.success ? { store, entity: parsed.data as EntityByStore[EntityStore] } : null;
}

// ---------------------------------------------------------------------------------------------
// Phase 2: native messaging bridge to the Mac companion, and local folder sync
// ---------------------------------------------------------------------------------------------

/** Every bridge message that carries a request: `{ type, id, payload }`. */
export const BRIDGE_DOMAIN_TYPES = [
  // extension -> companion
  'library.syncSnapshot', 'library.delta', 'ai.suggestSpaceName', 'ai.suggestMoves', 'ai.classifySpace', 'ai.reorganize', 'search.semantic',
  'backup.write', 'status.get', 'folderSync.configure', 'mcp.response',
  // companion -> extension
  'library.remoteDelta', 'mcp.request', 'theme.get', 'theme.set',
  // the answer to any request, either way: `id` names the request
  'reply',
] as const;
export type BridgeDomainType = (typeof BRIDGE_DOMAIN_TYPES)[number];
export const BRIDGE_ERROR_CODES = ['ERR_FRAME_TOO_LARGE', 'ERR_SCHEMA_VERSION', 'ERR_UNAVAILABLE', 'ERR_TIMEOUT', 'ERR_BAD_REQUEST', 'ERR_AI_UNAVAILABLE', 'ERR_INTERNAL'] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];
export const BridgeCapabilitiesSchema = z.object({ foundationModels: z.boolean(), localEmbeddings: z.boolean(), jevConfigured: z.boolean(), byoLlmConfigured: z.boolean(), icloudAvailable: z.boolean() });
export type BridgeCapabilities = z.infer<typeof BridgeCapabilitiesSchema>;
export const NO_BRIDGE_CAPABILITIES: BridgeCapabilities = { foundationModels: false, localEmbeddings: false, jevConfigured: false, byoLlmConfigured: false, icloudAvailable: false };

/**
 * One frame between the extension, `tabla-bridge` and the Mac companion. A message whose JSON is
 * larger than BRIDGE_CHUNK_THRESHOLD_BYTES travels as chunk.begin, chunk.data (base64 of at most
 * BRIDGE_CHUNK_DATA_BYTES raw bytes each), chunk.commit; the receiver checks the SHA-256 of the
 * joined bytes and answers chunk.ack or chunk.error before it acts on the message.
 */
export const NativeBridgeMessageV1 = z.discriminatedUnion('type', [
  z.object({
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal('hello'),
    /** Who is speaking. Left out by an extension built before roles existed. */
    role: z.enum(['extension', 'companion', 'mcp']).optional(),
    schemaVersion: z.literal(SCHEMA_VERSION).optional(),
    deviceId: z.string(),
    profileLabel: z.string(),
    capabilities: BridgeCapabilitiesSchema,
    version: z.string().optional(),
  }),
  z.object({ type: z.literal('chunk.begin'), transferId: z.string(), messageType: z.string(), totalBytes: z.number().int(), totalChunks: z.number().int(), sha256: z.string() }),
  z.object({ type: z.literal('chunk.data'), transferId: z.string(), index: z.number().int(), dataB64: z.string() }),
  z.object({ type: z.literal('chunk.commit'), transferId: z.string() }),
  z.object({ type: z.literal('chunk.ack'), transferId: z.string() }),
  z.object({ type: z.literal('chunk.error'), transferId: z.string(), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('error'), id: z.string(), code: z.enum(BRIDGE_ERROR_CODES), message: z.string() }),
  /** Sent by `tabla-bridge` itself whenever its link to the Mac app comes up or goes down. */
  z.object({ type: z.literal('bridge.status'), companion: z.enum(['connected', 'absent']) }),
  // A domain payload may carry its own schemaVersion; one from a newer major version is refused.
  ...BRIDGE_DOMAIN_TYPES.map((type) => z.object({ type: z.literal(type), id: z.string(), payload: z.looseObject({ schemaVersion: z.literal(SCHEMA_VERSION).optional() }) })),
]);
export type NativeBridgeMessage = z.infer<typeof NativeBridgeMessageV1>;

// Payloads of the bridge requests and their replies. Both sides (TypeScript here, Swift in
// TablaCore/BridgeProtocol.swift) are written against these shapes.
/** One suggested move of a tab into an existing Space. */
export interface AiMove { tabId: string; fromSpaceId: string; toSpaceId: string; rationale: string; confidence: number }
export type AiProviderName = 'apple-intelligence' | 'anthropic' | 'jev';
export interface AiNameResult { title: string; provider: AiProviderName }
/** `skipped` is set, and `spaceKind` absent, when the model would not look at this Space. */
export interface AiClassifyResult { spaceKind?: 'work' | 'knowledge'; confidence?: number; rationale?: string; skipped?: 'guardrail' | 'unsupported-language' | 'empty'; provider: AiProviderName }
export interface AiMovesResult { moves: AiMove[]; provider: AiProviderName }
export interface SemanticHit { tabId: string; spaceId: string; score: number }
export interface SemanticSearchResult { hits: SemanticHit[]; mode: 'hybrid' | 'keyword' }
export type FolderSyncMode = 'off' | 'folder' | 'icloud';
export interface CompanionStatus {
  version: string;
  capabilities: BridgeCapabilities;
  /** Browser profiles connected to the Mac app right now. */
  profiles: number;
  folderSync: { mode: FolderSyncMode; path?: string; lastSyncedAt?: number; error?: string };
  nativeBackup: { lastAt?: number; path?: string };
  embeddings: { indexed: number; total: number };
}
export interface BridgePayloads {
  'library.syncSnapshot': { req: { libraryHlc: string; backup: Backup }; res: { libraryHlc: string; sha256: string } };
  'library.delta': { req: { libraryHlc: string; items: unknown[] }; res: { applied: number } };
  /** `libraryHlc`: the library's revision once the items are merged, which the Mac app adopts. */
  'library.remoteDelta': { req: { items: unknown[] }; res: { applied: number; libraryHlc?: string; acceptedKeys?: string[] } };
  'ai.suggestSpaceName': { req: { spaceId: string }; res: AiNameResult };
  /** `background`: asked by Tabla itself, not a person. The Mac app refuses it while an MCP change is waiting for approval. */
  /**
   * `title` and `tabs`: exactly what the extension fingerprinted. The Mac app classifies these and not
   * its own copy of the Space, which can be an edit behind; the verdict is then about known tabs.
   */
  'ai.classifySpace': { req: { spaceId: string; background?: boolean; title?: string; tabs?: Array<{ id: string; title: string; url: string }> }; res: AiClassifyResult };
  'ai.suggestMoves': { req: { spaceId: string }; res: AiMovesResult };
  'ai.reorganize': { req: { spaceId: string }; res: AiMovesResult };
  'search.semantic': { req: { query: string; limit?: number }; res: SemanticSearchResult };
  'backup.write': { req: Record<string, never>; res: { at: number; path: string; bytes: number } };
  'status.get': { req: Record<string, never>; res: CompanionStatus };
  /** `choose` opens the Mac folder picker; `icloud` uses iCloud Drive/Tabla; `off` stops syncing. */
  'folderSync.configure': { req: { mode: 'off' | 'icloud' | 'choose' | 'path'; path?: string }; res: CompanionStatus };
  'theme.get': { req: Record<string, never>; res: ThemeConfig };
  'theme.set': { req: { presetId?: string; customTheme?: unknown }; res: ThemeConfig };
  'mcp.request': { req: McpBridgeRequest; res: unknown };
}

export const FolderSyncV1 = z.object({
  manifest: z.object({ schemaVersion: z.literal(SCHEMA_VERSION), devices: z.record(z.string(), z.object({ label: z.string(), lastSeenAt: z.number() })) }),
  /** One line of ops/<deviceId>.jsonl: each device appends only to its own file. */
  op: z.object({ deviceId: z.string(), hlc: HlcSchema, item: SyncItemV1 }),
  /** snapshots/<deviceId>-latest.json: everything that device holds, replaced atomically (written beside it, then renamed). */
  snapshot: z.object({ schemaVersion: z.literal(SCHEMA_VERSION), deviceId: z.string(), libraryHlc: z.string(), writtenAt: z.number(), items: z.array(SyncItemV1) }),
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

// The share API of the sync server. The server only ever holds `ciphertext`; the key stays in the link.
export const ShareCreateRequestV1 = z.object({ shareId: z.string().min(1).max(64), ciphertext: EncryptedPayloadV1, passcode: z.string().min(1).max(256).optional(), /** null: the link does not expire. */ expiresInDays: z.number().int().min(1).max(365).nullable().optional() });
export const ShareMetaV1 = z.looseObject({ token: z.string(), shareId: z.string(), createdAt: z.number(), expiresAt: z.number().nullable(), hasPasscode: z.boolean(), revokedAt: z.number().nullable().optional() });
export const ShareCreateResponseV1 = ShareMetaV1.extend({ url: z.string() });
export const ShareListResponseV1 = z.looseObject({ shares: z.array(ShareMetaV1) });
/** What anyone with the link's token gets: the ciphertext, or `locked` while a passcode is owed. */
export const SharePublicResponseV1 = z.discriminatedUnion('locked', [
  z.looseObject({ locked: z.literal(true), expiresAt: z.number().nullable() }),
  z.looseObject({ locked: z.literal(false), shareId: z.string(), ciphertext: EncryptedPayloadV1, createdAt: z.number(), expiresAt: z.number().nullable() }),
]);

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
  /** Let the free on-Mac AI sort Spaces nobody has typed yet into Work or Knowledge. Never uses a paid key. */
  autoClassifySpaces: z.boolean(),
  /** Kosha server address. With a saved token, this is the consent to mirror Knowledge Spaces. Secrets are stored apart. */
  koshaUrl: z.string().max(2048),
  /** Mirror a Space to Kosha as soon as it becomes Knowledge. */
  koshaAutoSync: z.boolean(),
  anthropicModel: z.enum(ANTHROPIC_MODELS),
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
  autoClassifySpaces: settingsFields.autoClassifySpaces.default(true),
  koshaUrl: settingsFields.koshaUrl.default(''),
  koshaAutoSync: settingsFields.koshaAutoSync.default(true),
  anthropicModel: settingsFields.anthropicModel.default(ANTHROPIC_DEFAULT_MODEL),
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
/** What is stored under a secret name: shown as saved or not, never the value. */
export type SecretName = 'anthropic' | 'jev' | 'kosha';
export type AiAction = 'suggestName' | 'classify' | 'moves' | 'reorganize';
export interface CompanionView {
  state: 'disconnected' | 'connecting' | 'connected';
  /** Present while connected. */
  status?: CompanionStatus;
  /** The last full library sent to the Mac app: its size, its checksum, and whether the Mac app verified the same checksum. */
  snapshot?: { bytes: number; sha256: string; verified: boolean };
}
export interface AiView {
  providers: { appleIntelligence: boolean; anthropic: boolean; jev: boolean; localEmbeddings: boolean };
  /** Which provider would run each action right now; absent when none can. */
  can: Partial<Record<AiAction, AiProviderName>>;
  anthropicModel: string;
  /** Keys that only the Mac app holds (in its Keychain): used through it, with its own model, and removed there. */
  keysInMacApp: { anthropic: boolean; jev: boolean };
  /** Saved keys whose site permission the person took away in the browser's settings. */
  permissionRemoved: SecretName[];
}
export interface KoshaLogEntry { at: number; spaceId: string; spaceTitle: string; kind: 'space_upsert' | 'space_archive_items' | 'space_archive' | 'probe'; count: number; status: 'ok' | 'error' | 'retry'; error?: string }
export interface KoshaView {
  url: string;
  tokenSaved: boolean;
  /** `unset`: no address or token yet. `unsupported`: the server answered that it does not take Tabla captures. */
  state: 'unset' | 'connected' | 'unsupported' | 'unauthorized' | 'network' | 'permissionRemoved';
  message?: string;
  autoSync: boolean;
  lastSyncAt?: number;
  pending: number;
  log: KoshaLogEntry[];
}
/** One sync destination as Settings shows it. `locked`: end-to-end encryption needs its key on this device. */
export type SyncBackendState = 'unset' | 'testing' | 'connected' | 'syncing' | 'offline' | 'unauthorized' | 'tooLarge' | 'locked' | 'permissionRemoved';
export interface ServerSyncView { url: string; tokenSaved: boolean; state: SyncBackendState; lastSyncedAt?: number; /** Items set aside because the server refused them. */ blocked: number; message?: string }
export type DriveSyncState = 'unset' | 'connecting' | 'connected' | 'syncing' | 'signInAgain' | 'offline' | 'locked' | 'permissionRemoved';
export interface DriveSyncView { clientId: string; redirectUri: string; state: DriveSyncState; lastSyncedAt?: number; blocked: number; message?: string }
export type E2eState = 'off' | 'on' | 'migrating' | 'locked';
export interface E2eView { state: E2eState; migration?: { done: number; total: number }; /** While migrating: true when the library is being encrypted, false when it is being sent again readable. */ encrypting?: boolean; error?: string }
export interface SyncView { server: ServerSyncView; drive: DriveSyncView; e2e: E2eView }
/** A share link this profile made. The title and colour are remembered here only: the server never has them. */
export interface ShareSummary { token: string; shareId: string; title: string; color: string; /** null: made in another profile, so not known here. */ tabCount: number | null; createdAt: number; expiresAt: number | null; hasPasscode: boolean }
export interface ShareCreated extends ShareSummary { /** The whole link, key included. Handed to the page once and never stored. */ link: string }

export interface RuntimeView {
  /** Absent until the sync engine has started. */
  sync?: SyncView;
  companion: CompanionView;
  ai: AiView;
  kosha: KoshaView;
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
export interface UndoToast { message: string; batchId?: string; /** Opens the Kosha sync log in Settings. */ action?: 'kosha-log' }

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
  z.object({ type: z.literal('UNDO_BATCH'), batchId: id, expectedLibraryHlc: z.string().optional() }),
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
  // Phase 2: AI, search by meaning, the Mac companion and the Kosha mirror.
  z.object({ type: z.literal('AI_SUGGEST_NAME'), spaceId: id }),
  z.object({ type: z.literal('AI_CLASSIFY_SPACE'), spaceId: id }),
  z.object({ type: z.literal('AI_SUGGEST_MOVES'), spaceId: id }),
  z.object({ type: z.literal('AI_REORGANIZE'), spaceId: id }),
  z.object({ type: z.literal('AI_APPLY_MOVES'), moves: z.array(z.object({ tabId: id, fromSpaceId: id, toSpaceId: id })).min(1), expectedLibraryHlc: hlcRequired }),
  /** The reorganize preview is open (or closed): background classification waits while it is. */
  z.object({ type: z.literal('AI_PREVIEW_OPEN'), open: z.boolean() }),
  z.object({ type: z.literal('SEARCH_SEMANTIC'), query: z.string().max(500), limit: z.number().int().min(1).max(200).optional() }),
  z.object({ type: z.literal('KOSHA_SYNC_SPACE'), spaceId: id }),
  z.object({ type: z.literal('KOSHA_TEST_CONNECTION') }),
  /** Saves a key or token in this browser profile only. The page asks for the site permission first, inside the click. */
  z.object({ type: z.literal('SAVE_SECRET_CONFIG'), name: z.enum(['anthropic', 'jev', 'kosha']), value: z.string().min(1).max(4096).nullable(), koshaUrl: z.string().max(2048).optional() }),
  z.object({ type: z.literal('GET_SECRET_STATUS') }),
  z.object({ type: z.literal('CONFIGURE_FOLDER_SYNC'), mode: z.enum(['off', 'icloud', 'choose']) }),
  z.object({ type: z.literal('TRIGGER_FOLDER_SYNC') }),
  z.object({ type: z.literal('COMPANION_BACKUP_NOW') }),
  // Phase 3: the sync server, Google Drive, end-to-end encryption and share links.
  z.object({ type: z.literal('SYNC_NOW'), backend: z.enum(['server', 'gdrive']).optional() }),
  /** Saves the server address and token (null removes the token and stops syncing) and tests them. The page asks for the site permission first, inside the click. */
  z.object({ type: z.literal('SYNC_CONFIGURE_SERVER'), url: z.string().max(2048), token: z.string().min(1).max(4096).nullable().optional() }),
  z.object({ type: z.literal('SYNC_CONFIGURE_GDRIVE'), action: z.enum(['connect', 'disconnect']), clientId: z.string().max(512).optional() }),
  /** Derives the key for a passphrase and answers with its recovery key; nothing is switched on yet. */
  z.object({ type: z.literal('SYNC_PREPARE_E2E'), passphrase: z.string().min(1).max(1024) }),
  z.object({ type: z.literal('SYNC_SET_E2E'), enabled: z.boolean(), recoveryKey: z.string().max(128).optional(), saltB64: z.string().max(128).optional() }),
  z.object({ type: z.literal('SYNC_UNLOCK_E2E'), secret: z.string().min(1).max(1024) }),
  z.object({ type: z.literal('SYNC_CLEAR_BLOCKED'), backend: z.enum(['server', 'gdrive']).optional() }),
  z.object({ type: z.literal('CREATE_SHARE'), spaceId: id, expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90)]).nullable(), passcode: z.string().min(1).max(256).optional() }),
  z.object({ type: z.literal('LIST_SHARES') }),
  z.object({ type: z.literal('REVOKE_SHARE'), token: id }),
  /** A decrypted share, from a share page (through the content script) or a downloaded file. Always becomes a new Space. */
  z.object({ type: z.literal('IMPORT_SHARE'), bundle: z.unknown() }),
]);
export type SwRpcRequest = z.infer<typeof SwRpcRequestSchema>;
export type SwRpcType = SwRpcRequest['type'];

export type ErrorCode = 'BAD_REQUEST' | 'NOT_FOUND' | 'STALE' | 'BUSY' | 'RECOVERING' | 'SCHEMA_VERSION' | 'INVALID_FILE' | 'PARTIAL' | 'INTERNAL' | 'PERMISSION_MISSING' | 'UNAVAILABLE' | 'TOO_LARGE';
export type SwRpcResponse<T = unknown> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };

/** One move as the reorganize preview shows it. */
export interface AiMoveView extends AiMove { title: string; url: string; toSpaceTitle: string; toSpaceColor: string }
export interface AiMovesView { moves: AiMoveView[]; provider: AiProviderName; libraryHlc: string }
export interface SecretStatus { anthropic: boolean; jev: boolean; kosha: boolean }
export interface KoshaTestResult { state: KoshaView['state']; message?: string }

/** `https://host:port` of an address, or undefined when it is not one. */
export function originOf(url: string): string | undefined {
  try { return new URL(url).origin; } catch { return undefined; }
}

/** The origin pattern to ask the browser for before a key for this address is saved (`https://host/*`). */
export function originPattern(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:') return `https://${u.hostname}/*`;
    // Plain http only for a server on this machine.
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return `http://${u.hostname}/*`;
    return null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------
// Phase 2: MCP tool contracts (`tabla-mcp`)
// ---------------------------------------------------------------------------------------------

const tabIds = z.array(z.string().min(1)).min(1);
/** A change an MCP caller may ask for. Closing tabs, archiving and deleting are destructive. */
export const McpWriteOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('move_tabs'), tabIds, fromSpaceId: id, toSpaceId: id }),
  z.object({ op: z.literal('rename_space'), spaceId: id, title: z.string().min(1).max(200) }),
  z.object({ op: z.literal('set_space_kind'), spaceId: id, spaceKind: SpaceKindSchema }),
  z.object({ op: z.literal('close_tabs'), spaceId: id, tabIds }),
  z.object({ op: z.literal('archive_space'), spaceId: id, archived: z.boolean() }),
  z.object({ op: z.literal('delete_space'), spaceId: id }),
]);
export type McpWriteOp = z.infer<typeof McpWriteOpSchema>;

export function isDestructiveOp(op: McpWriteOp): boolean {
  return op.op === 'close_tabs' || op.op === 'delete_space' || (op.op === 'archive_space' && op.archived);
}
/** Tabs named by the ops (a Space-level op counts the tabs it names, which is none). */
export function tabsTouched(ops: McpWriteOp[]): number {
  return ops.reduce((n, op) => n + (op.op === 'move_tabs' || op.op === 'close_tabs' ? op.tabIds.length : 0), 0);
}
/** The one approval rule for every MCP write: more than 5 tabs, anything destructive, or a restore. */
export function requiresApproval(ops: McpWriteOp[], restore = false): boolean {
  return restore || tabsTouched(ops) > MCP_CONFIRM_THRESHOLD_TABS || ops.some(isDestructiveOp);
}

/** What the Mac app asks the extension to do for an MCP caller, after any approval it needed. */
export const McpBridgeRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('apply'), ops: z.array(McpWriteOpSchema).min(1), expectedLibraryHlc: z.string().optional() }),
  z.object({ action: z.literal('restore_snapshot'), spaceId: id, snapshotId: id, tabIds: z.array(id).optional(), expectedLibraryHlc: z.string().optional() }),
  z.object({ action: z.literal('undo'), batchId: id, expectedLibraryHlc: z.string().optional() }),
  /** What undoing a batch would do, so the Mac app can apply the same approval rule to an undo as to any change. */
  z.object({ action: z.literal('describe_undo'), batchId: id }),
  z.object({ action: z.literal('list_snapshots'), spaceId: id }),
]);
export type McpBridgeRequest = z.infer<typeof McpBridgeRequestSchema>;

/** Every tool takes `profile`: a device id or profile label. Left out, the most recently active connected profile answers. */
const profile = z.string().optional();
// There is no caller-held approval token: approval is given in the Mac app and recorded there
// against `proposalId`. The caller repeats the call with `proposalId` alone.
export const McpTools = {
  tabla_list_spaces: z.object({ includeArchived: z.boolean().optional(), groupId: z.string().optional(), profile }),
  tabla_search: z.object({ query: z.string(), scope: z.array(z.enum(['tabs', 'snapshots', 'archived'])).optional(), limit: z.number().int().optional(), profile }),
  tabla_get_space: z.object({ spaceId: z.string(), profile }),
  tabla_propose_organization: z.object({ spaceIds: z.array(z.string()).optional(), mode: z.enum(['auto-name', 'move-misplaced', 'reorganize', 'classify-kind']), profile }),
  tabla_apply_changes: z.object({ ops: z.array(McpWriteOpSchema).optional(), proposalId: z.string().optional(), profile }),
  tabla_restore_snapshot: z.object({ spaceId: z.string().optional(), snapshotId: z.string().optional(), tabIds: z.array(z.string()).optional(), proposalId: z.string().optional(), profile }),
  tabla_undo_batch: z.object({ batchId: z.string().optional(), proposalId: z.string().optional(), profile }),
  tabla_get_theme: z.object({ profile }),
  tabla_set_theme: z.object({ presetId: z.string().optional(), customTheme: ThemeSchemaV1.optional(), profile }),
} as const;
export const MCP_TOOL_NAMES = Object.keys(McpTools) as Array<keyof typeof McpTools>;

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
