import {
  AI_PROVIDER_LABELS, ANTHROPIC_DEFAULT_MODEL, JEV_ACCEPT_THRESHOLD, McpBridgeRequestSchema, NATIVE_HOST_NAME, originOf, originPattern, toSyncItem,
  type AiAction, type AiClassifyResult, type AiMove, type AiMovesView, type AiNameResult, type AiProviderName, type AnthropicModel, type BridgeDomainType, type CompanionStatus, type KoshaTestResult,
  type RuntimeView, type SecretName, type SecretStatus, type SemanticSearchResult, type Space, type SwRpcRequest, type SwRpcResponse, type TabRecord,
} from '@tabla/shared-schema';
import { AiProviderError, AnthropicClient } from '../ai/anthropic';
import { nextToClassify, tabsKey } from '../ai/classifier';
import { JevClient } from '../ai/jev';
import { promptSpace, type PromptSpace } from '../ai/prompts';
import { capabilityMap, mayRunUnasked, missingFor, providerFor } from '../ai/router';
import { BridgeClient, BridgeError } from '../bridge/client';
import { KoshaMirror } from '../kosha/mirror';
import type { CommitEvent } from '../storage/library';
import { NATIVE_BACKEND_KEY, clockPrint } from '../sync/types';
import { RpcError } from './core';
import type { Engine } from './engine';

interface Secrets { anthropicKey?: string; jevKey?: string; koshaToken?: string; /** The origin the Kosha token was saved for. It is never sent anywhere else. */ koshaTokenOrigin?: string }
/** After a delta the Mac app did not take, the whole library is sent again this much later. */
const RESYNC_MS = 5_000;
const STATUS_REFRESH_MS = 60_000;
/** When Settings is opened, what the Mac app can do is asked again unless it was asked this recently. */
const STATUS_FRESH_MS = 5_000;
/** Exactly what a model is shown of a Space: its name and each tab's id, title and address. */
const inputOf = (space: Pick<Space, 'title'>, tabs: Array<Pick<TabRecord, 'id' | 'title' | 'url'>>): string => JSON.stringify([space.title, tabs.map((t) => [t.id, t.title, t.url]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1))]);
/** The clocks of a Space's type and of who set it: they change whenever anyone, here or on another device, sets the type. */
const kindChoice = (s: Space): string => `${s.fieldHlcs.spaceKind ?? ''}|${s.fieldHlcs.spaceKindSource ?? ''}|${s.fieldHlcs.koshaSyncEnabled ?? ''}`;
const SECRET_FIELD: Record<SecretName, keyof Secrets> = { anthropic: 'anthropicKey', jev: 'jevKey', kosha: 'koshaToken' };
const FIXED_ORIGIN: Partial<Record<SecretName, string>> = { anthropic: 'https://api.anthropic.com/*', jev: 'https://api.typesafe.ai/*' };
/** Edits are gathered for this long before they are sent to the Mac app as one delta. */
const DELTA_DEBOUNCE_MS = 500;
/** The background classifier waits this long between Spaces, and after anything fails. */
const CLASSIFY_PAUSE_MS = 2_000;
const CLASSIFY_BACKOFF_MS = 60_000;

type Phase2Request = Extract<SwRpcRequest, { type: `AI_${string}` | `KOSHA_${string}` | 'SEARCH_SEMANTIC' | 'SAVE_SECRET_CONFIG' | 'GET_SECRET_STATUS' | 'CONFIGURE_FOLDER_SYNC' | 'TRIGGER_FOLDER_SYNC' | 'COMPANION_BACKUP_NOW' }>;

/**
 * Everything Phase 2 adds to the service worker: the bridge to the Mac app, the optional AI keys,
 * the background classifier and the Kosha mirror. The engine owns the library and the browser; this
 * class only reads the library, asks the engine to make changes, and talks to the outside.
 */
export class Integrations {
  readonly bridge: BridgeClient;
  readonly kosha: KoshaMirror;
  private secrets: Secrets = {};
  private status: CompanionStatus | undefined;
  private permissionRemoved: SecretName[] = [];
  private outbox = new Map<string, unknown>();
  private outboxTimer: unknown;
  private resyncTimer: unknown;
  /** Snapshots being built or sent right now (deltas wait for them). */
  private snapshotting = 0;
  /** A delta was not taken and no whole-library send has made up for it yet: the Mac app's copy is behind. */
  private behind = false;
  private statusAt = 0;
  /** Reorganize previews open in Tabla pages: background classification waits while any is. */
  private previewsOpen = 0;
  private classifyTimer: unknown;
  private classifying = false;
  /** Checksums of the last full library sent, as sent and as the Mac app verified it (shown in tests and diagnostics). */
  lastSnapshot: { sent: string; acknowledged: string; bytes: number } | undefined;

  constructor(private readonly e: Engine) {
    this.bridge = new BridgeClient({
      connect: () => e.p.connectNative(NATIVE_HOST_NAME),
      lastError: () => e.p.lastError(),
      clock: e.p.clock,
      identity: () => ({ deviceId: e.lib.deviceId, profileLabel: e.profileLabel }),
      onConnected: () => this.onConnected(),
      onDisconnected: () => { this.status = undefined; e.scheduleEmit(); },
      onRequest: (type, payload) => this.onBridgeRequest(type, payload),
      log: (...args) => e.p.log(...args),
    });
    this.kosha = new KoshaMirror(e.p, e.lib, {
      settings: () => e.settings,
      token: () => this.koshaToken(),
      changed: () => e.scheduleEmit(),
      synced: (count) => { void e.emit({ message: `${count} space${count === 1 ? '' : 's'} synced to Kosha`, action: 'kosha-log' }); },
      random: () => Math.random(),
    });
  }

  /** The Kosha token, only while the saved address is still the server it was saved for. */
  private koshaToken(): string | undefined {
    const origin = originOf(this.e.settings.koshaUrl);
    return origin !== undefined && origin === this.secrets.koshaTokenOrigin ? this.secrets.koshaToken : undefined;
  }

  /** Called once the library is open. Nothing here reads or sends anything the person has not set up. */
  async start(): Promise<void> {
    this.secrets = (await this.e.lib.getMeta<Secrets>('secrets')) ?? {};
    // A token saved before tokens were tied to a server belongs to the address saved with it.
    if (this.secrets.koshaToken && !this.secrets.koshaTokenOrigin) this.secrets.koshaTokenOrigin = originOf(this.e.settings.koshaUrl);
    await this.kosha.load();
    await this.refreshPermissions();
    this.e.lib.commitListeners.push((event) => this.onCommit(event));
    this.bridge.start();
  }

  // ------------------------------------------------------------------------------------------
  // The Mac app
  // ------------------------------------------------------------------------------------------

  private async onConnected(): Promise<void> {
    this.e.scheduleEmit();
    // The whole library first; edits made from here on follow as deltas.
    this.e.spawn(this.initialise());
  }

  /**
   * What every connection starts with: the whole library, then what the Mac app can do. If the Mac
   * app refuses or does not answer while the link stays up, it is tried again until it goes through;
   * a connection is not left "connected" with nothing behind it.
   */
  private async initialise(): Promise<void> {
    try {
      await this.sendSnapshot();
      await this.refreshStatus(); // also wakes the background classifier
    } catch (err) {
      if (!(err instanceof BridgeError)) this.e.p.log('library snapshot failed', err);
      this.scheduleResync();
    }
  }

  /** One whole-library send at a time, in the order asked: a slower, older one can then never arrive last and win. */
  private sendSnapshot(): Promise<void> {
    const run = this.snapshots.then(() => this.sendSnapshotNow());
    this.snapshots = run.catch(() => undefined);
    return run;
  }
  private snapshots: Promise<unknown> = Promise.resolve();

  private async sendSnapshotNow(): Promise<void> {
    // No delta goes out while a snapshot is being built and sent: one that overtook it would be
    // wiped when the (older) snapshot replaces the Mac app's copy. Edits made meanwhile wait in the
    // outbox and follow the snapshot.
    this.snapshotting += 1;
    try {
      this.outbox.clear();
      const libraryHlc = this.e.lib.libraryHlc();
      const backup = await this.e.backup.payload();
      const reply = await this.bridge.request('library.syncSnapshot', { libraryHlc, backup });
      const chunked = this.bridge.lastChunked?.type === 'library.syncSnapshot' ? this.bridge.lastChunked : undefined;
      this.lastSnapshot = { sent: chunked?.sha256 ?? reply.sha256, acknowledged: reply.sha256, bytes: chunked?.bytes ?? 0 };
      this.behind = false;
    } finally {
      this.snapshotting -= 1;
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.outbox.size === 0 || this.outboxTimer) return;
    this.outboxTimer = this.e.p.clock.setTimeout(() => { this.outboxTimer = undefined; this.e.spawn(this.flushOutbox()); }, DELTA_DEBOUNCE_MS);
  }

  private async refreshStatus(): Promise<void> {
    this.status = await this.bridge.request('status.get', {});
    this.statusAt = this.e.p.clock.now();
    // What the Mac app can do changes while connected (a language model finishes downloading, a key is saved there).
    this.bridge.capabilities = this.status.capabilities;
    this.e.scheduleEmit();
    this.scheduleClassify(CLASSIFY_PAUSE_MS);
  }

  private onCommit(event: CommitEvent): void {
    this.kosha.onCommit(event);
    this.scheduleClassify(CLASSIFY_PAUSE_MS);
    // A change that came through the Mac app is already known to it: it is not sent back. One that
    // came from the server or Google Drive is news to the Mac app and goes on to it, once.
    const fromMac = event.origin === 'sync' && (event.syncBackendKey ?? NATIVE_BACKEND_KEY) === NATIVE_BACKEND_KEY;
    if (fromMac || this.bridge.state !== 'connected') return;
    // A merge (from another destination, or a restored backup) can change a field and leave the
    // entity's own clock where it was, so the field clocks are compared as well.
    for (const { store, pre, post } of event.ops) if (!pre || pre.hlc !== post.hlc || clockPrint(pre) !== clockPrint(post)) this.outbox.set(`${store}/${post.id}`, toSyncItem(store, post as never));
    this.scheduleFlush();
  }

  /** Resolves to false when edits are still owed to the Mac app afterwards. */
  private async flushOutbox(): Promise<boolean> {
    if (this.outbox.size === 0) return true;
    if (this.bridge.state !== 'connected' || this.snapshotting > 0) return false;
    const items = [...this.outbox.values()];
    this.outbox.clear();
    try { await this.bridge.request('library.delta', { libraryHlc: this.e.lib.libraryHlc(), items }); return true; } catch (err) {
      if (!(err instanceof BridgeError)) this.e.p.log('library delta failed', err);
      // Not taken. If the link dropped, the next connection sends everything; if it is still up
      // (the Mac app refused or was slow), the whole library is sent again here until one arrives.
      this.behind = true;
      this.scheduleResync();
      return false;
    }
  }

  /** Asks the Mac app again what it can do, unless it was asked within `freshMs`. */
  private refreshStatusSoon(freshMs: number): void {
    if (this.bridge.state !== 'connected' || this.e.p.clock.now() - this.statusAt <= freshMs) return;
    this.statusAt = this.e.p.clock.now();
    this.e.spawn(this.refreshStatus().catch(() => undefined));
  }

  private scheduleResync(): void {
    if (this.resyncTimer || this.bridge.state !== 'connected') return;
    this.resyncTimer = this.e.p.clock.setTimeout(() => {
      this.resyncTimer = undefined;
      if (this.bridge.state !== 'connected') return;
      this.e.spawn(this.initialise());
    }, RESYNC_MS);
  }

  private async onBridgeRequest(type: BridgeDomainType, payload: Record<string, unknown>): Promise<unknown> {
    await this.e.ready;
    switch (type) {
      case 'library.remoteDelta': return this.e.applyRemoteDelta(Array.isArray(payload.items) ? payload.items : [], { syncBackendKey: NATIVE_BACKEND_KEY });
      case 'theme.get': return this.e.themeConfig;
      case 'theme.set': {
        const res = await this.e.handleMessage({ type: 'UPDATE_THEME', presetId: payload.presetId, customTheme: payload.customTheme });
        if (!res.ok) throw new Error(res.message);
        return this.e.themeConfig;
      }
      case 'mcp.request': {
        // Answered in the service worker's own { ok, data } / { ok, code, message } form, so a refusal keeps its reason.
        const parsed = McpBridgeRequestSchema.safeParse(payload);
        if (!parsed.success) return { ok: false, code: 'BAD_REQUEST', message: 'Unknown or malformed MCP request.' };
        const req = parsed.data;
        // A change answers with the library's revision as the change left it. The Mac app's own copy
        // of that revision arrives later, with the next delta; without this, a second call made
        // straight after the first (an undo of what was just applied) would name the old revision
        // and be refused as stale.
        const withRevision = async (answer: Promise<SwRpcResponse<unknown>>) => {
          const res = await answer;
          return res.ok && res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? { ...res, data: { ...res.data, libraryHlc: this.e.lib.libraryHlc() } } : res;
        };
        if (req.action === 'apply') return withRevision(this.e.guarded(() => this.e.applyOps(req.ops, { origin: 'mcp', expectedLibraryHlc: req.expectedLibraryHlc, source: 'Claude' })));
        if (req.action === 'restore_snapshot') return withRevision(this.e.handleMessage({ type: 'RESTORE_SNAPSHOT', spaceId: req.spaceId, snapshotId: req.snapshotId, tabIds: req.tabIds, expectedLibraryHlc: req.expectedLibraryHlc }));
        // The description carries the revision it was made at: that is the revision the undo is then bound to.
        if (req.action === 'describe_undo') return this.e.guarded(() => this.e.describeUndo(req.batchId));
        // An undo approved in the Mac app was approved for one revision of the library: the undo itself checks it, under the commit lock.
        if (req.action === 'undo') return withRevision(this.e.handleMessage({ type: 'UNDO_BATCH', batchId: req.batchId, expectedLibraryHlc: req.expectedLibraryHlc }));
        return this.e.handleMessage({ type: 'LIST_SNAPSHOTS', spaceId: req.spaceId });
      }
      default: throw new Error(`The extension does not answer ${type}`);
    }
  }

  // ------------------------------------------------------------------------------------------
  // What the UI is told
  // ------------------------------------------------------------------------------------------

  /** A key of this browser's own that can be used now (saved, and its site still allowed). */
  private ownKey(name: 'anthropic' | 'jev'): string | undefined {
    return this.permissionRemoved.includes(name) ? undefined : this.secrets[SECRET_FIELD[name]];
  }

  private providers() {
    const mac = this.bridge.state === 'connected' ? this.bridge.capabilities : undefined;
    return {
      appleIntelligence: !!mac?.foundationModels,
      // A key may be saved here or in the Mac app's Keychain: either makes the provider usable.
      anthropic: !!this.ownKey('anthropic') || !!mac?.byoLlmConfigured,
      jev: !!this.ownKey('jev') || !!mac?.jevConfigured,
      localEmbeddings: !!mac?.localEmbeddings,
    };
  }

  /** True when the Mac app runs this provider: always for Apple Intelligence, and for a cloud provider whose key only the Mac app holds. */
  private viaMac(provider: AiProviderName): boolean {
    return provider === 'apple-intelligence' || !this.ownKey(provider);
  }

  /** Keys this browser does not hold but the Mac app does. */
  private keysInMacApp() {
    const mac = this.bridge.state === 'connected' ? this.bridge.capabilities : undefined;
    return { anthropic: !this.ownKey('anthropic') && !!mac?.byoLlmConfigured, jev: !this.ownKey('jev') && !!mac?.jevConfigured };
  }

  view(): Pick<RuntimeView, 'companion' | 'ai' | 'kosha'> {
    const providers = this.providers();
    const keysInMacApp = this.keysInMacApp();
    const connected = this.bridge.state === 'connected';
    const status: CompanionStatus | undefined = connected ? this.status ?? { version: this.bridge.version ?? '', capabilities: this.bridge.capabilities, profiles: 1, folderSync: { mode: 'off' }, nativeBackup: {}, embeddings: { indexed: 0, total: 0 } } : undefined;
    return {
      companion: { state: this.bridge.state, ...(status ? { status } : {}), ...(connected && this.lastSnapshot ? { snapshot: { bytes: this.lastSnapshot.bytes, sha256: this.lastSnapshot.sent, verified: this.lastSnapshot.sent === this.lastSnapshot.acknowledged } } : {}) },
      // The Mac app runs its own key with its own model: what is shown is what will be used.
      ai: { providers, can: capabilityMap(providers), anthropicModel: keysInMacApp.anthropic ? ANTHROPIC_DEFAULT_MODEL : this.e.settings.anthropicModel, keysInMacApp, permissionRemoved: this.permissionRemoved },
      kosha: this.kosha.view(),
    };
  }

  /** Which saved keys have lost their site permission (the person removed it in the browser's settings). */
  async refreshPermissions(): Promise<void> {
    const removed: SecretName[] = [];
    for (const name of ['anthropic', 'jev'] as const) if (this.secrets[SECRET_FIELD[name]] && !(await this.e.p.hasOriginPermission(FIXED_ORIGIN[name]!))) removed.push(name);
    await this.kosha.refreshPermission();
    if (this.kosha.view().state === 'permissionRemoved') removed.push('kosha');
    this.permissionRemoved = removed;
  }

  async onPermissionsRemoved(): Promise<void> {
    await this.refreshPermissions();
    await this.e.emit();
  }

  // ------------------------------------------------------------------------------------------
  // AI
  // ------------------------------------------------------------------------------------------

  private async promptSpaces(spaceId: string): Promise<{ space: Space; mine: PromptSpace; others: PromptSpace[] }> {
    const space = await this.e.lib.get('spaces', spaceId);
    if (!space || space.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
    const mine = promptSpace(space, await this.e.lib.tabsOf(space.id));
    const others: PromptSpace[] = [];
    // Destinations are existing, active, named Spaces. The AI is never offered a way to make a new one.
    for (const s of await this.e.lib.all('spaces')) if (s.id !== space.id && s.state === 0 && !s.isTemporary) others.push(promptSpace(s, (await this.e.lib.tabsOf(s.id)).slice(0, 12)));
    return { space, mine, others };
  }

  private pick(action: AiAction): AiProviderName {
    const provider = providerFor(action, this.providers());
    if (!provider) throw new RpcError('UNAVAILABLE', missingFor(action, this.providers()));
    return provider;
  }

  private anthropic() { return new AnthropicClient((u, i) => this.e.p.fetch(u, i), this.ownKey('anthropic')!, this.e.settings.anthropicModel as AnthropicModel); }
  private jev() { return new JevClient((u, i) => this.e.p.fetch(u, i), this.ownKey('jev')!); }

  /** Turns a provider's failure into an answer the UI can show as it is. */
  private async run<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (err) {
      if (err instanceof AiProviderError) throw new RpcError(err.kind === 'auth' ? 'PERMISSION_MISSING' : 'UNAVAILABLE', err.message);
      if (err instanceof BridgeError) throw new RpcError('UNAVAILABLE', err.code === 'ERR_DISCONNECTED' ? 'The Tabla Mac app is not connected.' : err.message);
      throw err;
    }
  }

  private async suggestName(spaceId: string): Promise<AiNameResult> {
    const provider = this.pick('suggestName');
    const { mine } = await this.promptSpaces(spaceId);
    if (mine.tabs.length === 0) throw new RpcError('BAD_REQUEST', 'This space has no tabs to name it from.');
    return this.run(async () => (this.viaMac(provider) ? this.bridge.request('ai.suggestSpaceName', { spaceId }) : { title: await this.anthropic().suggestName(mine), provider }));
  }

  /** Asks for a verdict, and says which tabs it was asked about (`key`): the verdict is for those and no others. */
  private async classifyWith(provider: AiProviderName, spaceId: string, background = false): Promise<{ result: AiClassifyResult; key: string; choice: string; input: string }> {
    const space = await this.e.lib.get('spaces', spaceId);
    if (!space || space.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
    // One read of the tabs gives both the fingerprint and what the model is shown, wherever it runs.
    const tabs = await this.e.lib.tabsOf(spaceId);
    const [key, choice, mine, input] = [tabsKey(tabs), kindChoice(space), promptSpace(space, tabs), inputOf(space, tabs)];
    if (mine.tabs.length === 0) return { result: { skipped: 'empty', provider }, key, choice, input };
    // The Mac app is given these tabs, not asked to use its own copy: that copy can be an edit behind
    // (a page opened a moment ago), and its verdict would then be about tabs it never saw.
    if (this.viaMac(provider)) return { result: await this.bridge.request('ai.classifySpace', { spaceId, title: space.title, tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })), ...(background ? { background: true } : {}) }), key, choice, input };
    return { result: provider === 'anthropic' ? await this.anthropic().classify(mine) : await this.jev().classify(mine), key, choice, input };
  }

  /**
   * Writes an AI verdict onto the Space, and mirrors a confident Knowledge verdict to Kosha.
   * `key` is the fingerprint of the tabs the model was shown. `manual`: the person asked for this
   * verdict on this Space, so it replaces their earlier choice; unasked, it never does.
   * Resolves to true when the verdict was written.
   */
  private async applyClassification(spaceId: string, result: AiClassifyResult, key: string, choice: string, input: string, manual = false): Promise<boolean> {
    const autoSync = result.spaceKind === 'knowledge' && (result.confidence ?? 0) >= JEV_ACCEPT_THRESHOLD && this.kosha.automatic();
    const { result: written } = await this.e.lib.commit(async (w) => {
      const cur = await w.get('spaces', spaceId);
      // A person's choice made in the meantime stands: unasked, the AI only fills in a Space nobody has typed.
      if (!cur || cur.state !== 0 || cur.isTemporary || (!manual && cur.spaceKindSource === 'user')) return false;
      // Asked for by the person, the verdict replaces the choice that stood when they asked, and
      // only that one: a type set while the model was thinking is newer than the question.
      if (kindChoice(cur) !== choice) return false;
      // Unasked, it also waits for whatever paused the classifier meanwhile: an open reorganize
      // preview, the setting switched off, or the browser shutting down. The Space is looked at again later.
      if (!manual && (this.previewsOpen > 0 || !this.e.settings.autoClassifySpaces || this.e.frozen())) return false;
      // Checked under the commit lock, against exactly what the model was shown (names, titles and
      // whole addresses; `key` is only the coarse fingerprint that decides when to look again): if
      // anything of it differs now, the answer is about a different Space. It is dropped, and the
      // Space is looked at again as it is.
      if (inputOf(cur, await this.e.lib.tabsOf(spaceId)) !== input) return false;
      if (!result.spaceKind) { w.patch('spaces', cur, { spaceKindCheckedKey: key, spaceKindSkipReason: result.skipped === 'guardrail' ? 'the model declined these tabs' : result.skipped === 'unsupported-language' ? 'this language is not supported on-device yet' : 'no tabs' }); return true; }
      w.patch('spaces', cur, {
        spaceKind: result.spaceKind, spaceKindSource: 'ai', spaceKindConfidence: result.confidence, spaceKindRationale: result.rationale, spaceKindProvider: result.provider, spaceKindCheckedKey: key, spaceKindSkipReason: undefined,
        ...(result.spaceKind === 'knowledge' ? (autoSync ? { koshaSyncEnabled: true } : {}) : { koshaSyncEnabled: false }),
      });
      return true;
    }, { origin: 'ai' });
    return written;
  }

  /**
   * Knowledge Spaces that have never been mirrored start mirroring: called when Kosha first answers
   * and when automatic syncing is switched on. A Space that was mirrored before and then taken out
   * (it has a last-synced time but syncing off) is someone's choice and is left alone.
   */
  async enrollKnowledgeSpaces(): Promise<void> {
    if (!this.kosha.automatic()) return;
    await this.e.lib.commit(async (w) => {
      for (const s of await this.e.lib.all('spaces')) {
        if (s.state !== 0 || s.isTemporary || s.spaceKind !== 'knowledge' || s.koshaSyncEnabled || s.koshaLastSyncedAt !== undefined) continue;
        if (s.spaceKindSource === 'ai' && (s.spaceKindConfidence ?? 0) < JEV_ACCEPT_THRESHOLD) continue;
        w.patch('spaces', s, { koshaSyncEnabled: true });
      }
    }, { origin: 'user' });
    await this.kosha.catchUp();
  }

  private async moves(spaceId: string, action: 'moves' | 'reorganize'): Promise<AiMovesView> {
    const provider = this.pick(action);
    const libraryHlc = this.e.lib.libraryHlc();
    const { space, mine, others } = await this.promptSpaces(spaceId);
    const raw: AiMove[] = await this.run(async () => {
      if (mine.tabs.length === 0 || others.length === 0) return [];
      if (this.viaMac(provider)) return (await this.bridge.request(action === 'reorganize' ? 'ai.reorganize' : 'ai.suggestMoves', { spaceId })).moves;
      return provider === 'anthropic' ? this.anthropic().suggestMoves(mine, others, action === 'reorganize') : this.jev().suggestMoves(mine, others);
    });
    // Whatever a provider says, only a live tab of this Space may move, and only to an existing, active, named Space.
    const tabs = new Map((await this.e.lib.tabsOf(space.id)).map((t) => [t.id, t]));
    const targets = new Map((await this.e.lib.all('spaces')).filter((s) => s.state === 0 && !s.isTemporary && s.id !== space.id).map((s) => [s.id, s]));
    const seen = new Set<string>();
    const moves = raw.flatMap((m) => {
      const [tab, to] = [tabs.get(m.tabId), targets.get(m.toSpaceId)];
      if (!tab || !to || seen.has(tab.id)) return [];
      seen.add(tab.id);
      return [{ tabId: tab.id, fromSpaceId: space.id, toSpaceId: to.id, rationale: String(m.rationale ?? '').slice(0, 200), confidence: Number(m.confidence) || 0, title: tab.title, url: tab.url, toSpaceTitle: to.title, toSpaceColor: to.color }];
    });
    return { moves, provider, libraryHlc };
  }

  // ------------------------------------------------------------------------------------------
  // Background classification: free, on the Mac, one Space at a time
  // ------------------------------------------------------------------------------------------

  private scheduleClassify(delay: number): void {
    if (this.classifyTimer || this.classifying) return;
    this.classifyTimer = this.e.p.clock.setTimeout(() => { this.classifyTimer = undefined; this.e.spawn(this.classifyNext()); }, delay);
  }

  /** Classifies one waiting Space, if the free on-Mac model is there and nothing asks it to wait. */
  async classifyNext(): Promise<void> {
    if (this.classifying || this.previewsOpen > 0 || !this.e.settings.autoClassifySpaces || this.e.frozen()) return;
    // Only the on-device model may run unasked. A paid key is never spent in the background.
    if (!mayRunUnasked(providerFor('classify', { ...this.providers(), anthropic: false, jev: false }))) return;
    const tabs = new Map<string, TabRecord[]>();
    for (const t of await this.e.lib.all('tabs')) if (t.state === 0) tabs.set(t.spaceId, [...(tabs.get(t.spaceId) ?? []), t]);
    const space = nextToClassify(await this.e.lib.all('spaces'), (id) => tabs.get(id) ?? []);
    if (!space) return;
    this.classifying = true;
    let again = CLASSIFY_PAUSE_MS;
    try {
      const { result, key, choice, input } = await this.classifyWith('apple-intelligence', space.id, true);
      await this.applyClassification(space.id, result, key, choice, input);
      await this.e.emit();
    } catch (err) {
      // Busy, offline or failing: leave the Space as it is and come back later.
      again = CLASSIFY_BACKOFF_MS;
      if (!(err instanceof BridgeError)) this.e.p.log('background classification failed', err);
    } finally { this.classifying = false; }
    this.scheduleClassify(again);
  }

  // ------------------------------------------------------------------------------------------
  // RPC
  // ------------------------------------------------------------------------------------------

  handles(req: SwRpcRequest): req is Phase2Request {
    return req.type.startsWith('AI_') || req.type.startsWith('KOSHA_') || ['SEARCH_SEMANTIC', 'SAVE_SECRET_CONFIG', 'GET_SECRET_STATUS', 'CONFIGURE_FOLDER_SYNC', 'TRIGGER_FOLDER_SYNC', 'COMPANION_BACKUP_NOW'].includes(req.type);
  }

  secretStatus(): SecretStatus { return { anthropic: !!this.secrets.anthropicKey, jev: !!this.secrets.jevKey, kosha: !!this.koshaToken() }; }

  async rpc(req: Phase2Request): Promise<unknown> {
    switch (req.type) {
      case 'AI_SUGGEST_NAME': return this.suggestName(req.spaceId);
      case 'AI_CLASSIFY_SPACE': {
        const provider = this.pick('classify');
        const { result, key, choice, input } = await this.run(() => this.classifyWith(provider, req.spaceId));
        const written = await this.applyClassification(req.spaceId, result, key, choice, input, true);
        // The note says what happened, and who answered: a cloud answer is never passed off as on-device.
        const who = AI_PROVIDER_LABELS[result.provider] ?? 'AI';
        await this.e.emit({ message: !written ? 'Not classified: this space changed while it was being looked at. Try again.' : result.spaceKind ? `Classified as ${result.spaceKind === 'knowledge' ? 'Knowledge' : 'Work'} by ${who}` : `Not classified: ${who} would not look at these tabs` });
        return result;
      }
      case 'AI_SUGGEST_MOVES': return this.moves(req.spaceId, 'moves');
      case 'AI_REORGANIZE': return this.moves(req.spaceId, 'reorganize');
      case 'AI_APPLY_MOVES': {
        // The person ticked these in the preview: one change, one undo, checked against the revision they saw.
        const byRoute = new Map<string, { fromSpaceId: string; toSpaceId: string; tabIds: string[] }>();
        for (const m of req.moves) { const k = `${m.fromSpaceId}>${m.toSpaceId}`; byRoute.set(k, { fromSpaceId: m.fromSpaceId, toSpaceId: m.toSpaceId, tabIds: [...(byRoute.get(k)?.tabIds ?? []), m.tabId] }); }
        return this.e.applyOps([...byRoute.values()].map((r) => ({ op: 'move_tabs' as const, ...r })), { origin: 'user', expectedLibraryHlc: req.expectedLibraryHlc });
      }
      case 'AI_PREVIEW_OPEN':
        this.previewsOpen = Math.max(0, this.previewsOpen + (req.open ? 1 : -1));
        if (this.previewsOpen === 0) this.scheduleClassify(CLASSIFY_PAUSE_MS);
        return { ok: true };
      case 'SEARCH_SEMANTIC': {
        // What the Mac app can do changes while it runs (its language model arrives, a key is saved
        // in it or removed): it is asked again now and then, whatever it said last time.
        this.refreshStatusSoon(STATUS_REFRESH_MS);
        // No Mac app, or no on-device embeddings: the page keeps its keyword results. Nothing is sent to a cloud.
        if (!this.providers().localEmbeddings || !req.query.trim()) {
          return { hits: [], mode: 'keyword' } satisfies SemanticSearchResult;
        }
        try { return await this.bridge.request('search.semantic', { query: req.query, limit: req.limit }, 5_000); } catch { return { hits: [], mode: 'keyword' } satisfies SemanticSearchResult; }
      }
      case 'KOSHA_SYNC_SPACE': {
        const space = await this.e.lib.get('spaces', req.spaceId);
        if (!space || space.state !== 0) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
        if (space.isTemporary || space.spaceKind !== 'knowledge') throw new RpcError('BAD_REQUEST', 'Only a Knowledge space is mirrored to Kosha.');
        if (!this.kosha.ready()) throw new RpcError('UNAVAILABLE', this.kosha.view().message ?? 'Add your Kosha address and token in Settings first.');
        if (!space.koshaSyncEnabled) await this.e.lib.commit(async (w) => { const cur = await w.get('spaces', space.id); if (cur) w.patch('spaces', cur, { koshaSyncEnabled: true }); }, { origin: 'user' });
        await this.kosha.syncSpace(space.id);
        await this.e.emit();
        return { ok: true };
      }
      case 'KOSHA_TEST_CONNECTION': {
        const r: KoshaTestResult = await this.kosha.test();
        await this.refreshPermissions();
        if (r.state === 'connected') await this.enrollKnowledgeSpaces();
        await this.e.emit();
        return r;
      }
      case 'SAVE_SECRET_CONFIG': {
        // Everything is checked before anything is kept: a refused save leaves the address and the token as they were.
        const koshaUrl = req.name === 'kosha' && req.koshaUrl !== undefined ? req.koshaUrl.trim() : this.e.settings.koshaUrl;
        if (req.name === 'kosha' && koshaUrl && !originPattern(koshaUrl)) throw new RpcError('BAD_REQUEST', 'A Kosha address starts with https:// (http:// only for a server on this Mac).');
        if (req.value !== null) {
          // The page asked the browser for the site inside the click. Without it, the key is not kept: it could never be used.
          const pattern = req.name === 'kosha' ? originPattern(koshaUrl) : FIXED_ORIGIN[req.name]!;
          if (!pattern) throw new RpcError('BAD_REQUEST', 'Enter the Kosha address first.');
          if (!(await this.e.p.hasOriginPermission(pattern))) throw new RpcError('PERMISSION_MISSING', `Tabla needs your permission to reach ${pattern.replace(/^https?:\/\/|\/\*$/g, '')}.`);
        }
        if (koshaUrl !== this.e.settings.koshaUrl) {
          this.e.settings = { ...this.e.settings, koshaUrl };
          await this.e.lib.setMeta('settings', this.e.settings);
        }
        const next = { ...this.secrets };
        if (req.value === null) { delete next[SECRET_FIELD[req.name]]; if (req.name === 'kosha') delete next.koshaTokenOrigin; }
        else {
          next[SECRET_FIELD[req.name]] = req.value.trim();
          // The token is for this server and no other: a later change of address leaves it unusable until a new one is saved.
          if (req.name === 'kosha') next.koshaTokenOrigin = originOf(koshaUrl);
        }
        this.secrets = next;
        // Kept in this browser profile's own storage only: never in a backup, a sync item or a log.
        await this.e.lib.setMeta('secrets', this.secrets);
        if (req.name === 'kosha') await this.kosha.reset();
        await this.refreshPermissions();
        await this.e.emit();
        return this.secretStatus();
      }
      // Settings asks this when it opens: the keys the Mac app holds are part of what it shows.
      case 'GET_SECRET_STATUS': this.refreshStatusSoon(STATUS_FRESH_MS); return this.secretStatus();
      case 'CONFIGURE_FOLDER_SYNC':
        this.status = await this.run(() => this.bridge.request('folderSync.configure', { mode: req.mode }, 300_000)); // a folder picker may stay open a while
        await this.e.emit();
        return this.status.folderSync;
      case 'TRIGGER_FOLDER_SYNC':
        await this.run(() => this.sendSnapshot());
        await this.run(() => this.refreshStatus());
        return this.status?.folderSync;
      case 'COMPANION_BACKUP_NOW': {
        // The Mac app backs up its own copy of the library: that copy must hold the latest edits first.
        if (this.outboxTimer) { this.e.p.clock.clearTimeout(this.outboxTimer); this.outboxTimer = undefined; }
        await this.snapshots;
        let current = await this.flushOutbox();
        // An earlier delta the Mac app did not take is made up for by a whole-library send, tried here and now.
        // An edit made while that send was being put together waits in the outbox: it goes out too.
        if (current && this.behind) current = (await this.sendSnapshot().then(() => true, () => false)) && (await this.flushOutbox());
        if (!current) throw new RpcError('UNAVAILABLE', 'The Mac app has not received your latest changes yet. Try again in a moment.');
        const written = await this.run(() => this.bridge.request('backup.write', {}));
        await this.run(() => this.refreshStatus());
        return written;
      }
    }
  }

  async onAlarm(): Promise<void> { await this.kosha.sweep(); }
}
