import { ulid } from 'ulid';
import {
  ALARM, BRAND, DEFAULT_SETTINGS, DEFAULT_THEME_ID, HOME_TAB_REPIN_MAX, HOME_TAB_REPIN_WINDOW_MS, LOCK, NEW_WINDOW_CLASSIFY_FIRST_MS, NEW_WINDOW_CLASSIFY_MS,
  REBIND_COVERAGE, REBIND_POST_BOOT_COVERAGE, SAVE_DEBOUNCE_MS, SCHEMA_VERSION, SHUTDOWN_EARLY_CHECK_MS, SHUTDOWN_FREEZE_MS, SOFT_CLOSE_MS, STARTUP_MAX_MS, STARTUP_QUIET_MS,
  SWITCH_QUEUE_WATCHDOG_MS, MAX_URL_LENGTH, PARKED_GROUP_MARKER, SettingsSchema, fromSyncItem, mergeEntity, stripLocalOnly, isNewTabUrl, isRealWebsite, looseUrlKey, redactShareKey, smartSessionTitle, strictUrlKey,
  type BackupStatus, type BindingView, type FirstRunOffer, type FullState, type RuntimeView, type Settings, type SnapshotTab, type SnapshotTabGroup, type Space, type StatePatch,
  type TabGroupRecord, type TabRecord, type ThemeConfig, type UiIntent, type UndoToast, type VaultSpaceView,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import { openTablaDb, type WalRow } from '../storage/db';
import { Library, type Writer } from '../storage/library';
import { Snapshots } from '../storage/snapshots';
import { NATIVE_BACKEND_KEY, canonicalJson } from '../sync/types';
import { GONE_ERROR, SHUTDOWN_ERROR, assignWindows, isMassShrink, mergeOrder, planReconcile, sameMultiset, tabKey, type LiveTab } from './pure';

/** `splitViewId` is reported from Chrome 140; older browsers leave it out. */
export type Tab = chrome.tabs.Tab & { splitViewId?: number };
type Win = chrome.windows.Window;

export interface Binding {
  windowId: number;
  spaceId: string;
  /** chrome tab id -> TabRecord id, for the tabs loaded in the window. */
  tabMap: Record<string, string>;
  /** Saved tabs of the Space that are not loaded in the window. */
  deferredTabIds: string[];
  /**
   * Not-loaded tabs whose address another device set. Until one is loaded from its saved address, no
   * page already open is taken to be it, however alike the two addresses are (they may differ in the
   * fragment only): that page would be saved over the address that was just accepted.
   */
  remoteAddressed?: string[];
  /** Saved tabs the shrink guard refused to drop; kept until the person chooses. */
  heldRemovals?: string[];
  shrink?: { from: number; to: number };
  /** The window's pinned Home Tab, as last seen. After a restart it is proof that an empty window is still this one. */
  homeTabId?: number;
  updatedAt: number;
}
export interface VaultEntry { spaceId: string; tabId: string; /** Let go of by a change from another device: about to be moved into a window of its own. Until then it stays listed, so no Space takes it in. */ detached?: true }
/** Where a browser tab belongs right now: in its Space's own window, in the Vault, or parked in another window. */
export interface TabOwner { spaceId: string; tabId: string; where: 'window' | 'vault' | 'parked' }
/** A binding kept for a short while after its window closed (see SOFT_CLOSE_MS). */
interface SoftClosed { spaceId: string; deferredTabIds: string[]; closedAt: number }
interface StartupState { restoreStartedAt: number; lastTabEventAt: number }
interface ShutdownState { startedAt: number; windows: number[] }

export class RpcError extends Error {
  constructor(public readonly code: import('@tabla/shared-schema').ErrorCode, message: string) { super(message); }
}

/** Runs a chrome call and treats "that tab/window is already gone" and "browser is quitting" as done. */
export async function soft<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn(); } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    if (GONE_ERROR.test(msg) || SHUTDOWN_ERROR.test(msg)) return undefined;
    throw err;
  }
}

/**
 * State, boot, recovery, autosave and the Home Tab guard. The service worker is the only writer:
 * every mutation runs here, per-window work under `tabla:win:<id>` and each database commit under
 * the short `tabla:commit` lock.
 */
export class EngineCore {
  lib!: Library;
  snaps!: Snapshots;
  settings: Settings = DEFAULT_SETTINGS;
  themeConfig: ThemeConfig = { presetId: DEFAULT_THEME_ID };
  profileLabel = 'Chromium';
  firstRunOffer: FirstRunOffer | null = null;
  backupStatus: BackupStatus = { state: 'idle', priorFolders: [] };
  storageInfo: { usageBytes: number; persisted: boolean } | undefined;

  bindings = new Map<number, Binding>();
  vaultWindowId: number | null = null;
  vaultTabs = new Map<number, VaultEntry>();
  /** Spaces with tabs in the Vault, least recently used first. */
  vaultLru: string[] = [];
  /**
   * Tabs of a Space that is not shown but that stay in a window: tabs kept running in a collapsed
   * group (Close-on-switch), and window-scoped pins (`pin`), which stay put when the window switches.
   */
  parked = new Map<number, VaultEntry & { quietSince?: number; pin?: boolean }>();
  /** Windows that existed at first run and were not adopted: Tabla leaves them alone. */
  unmanaged = new Set<number>();

  fences = new Set<number>();
  epochs = new Map<number, number>();
  expectedWindowCreates = 0;
  engineWindows = new Set<number>();
  expectedWindowCloses = new Set<number>();
  pendingClass = new Map<number, number>();
  /** Chrome tab group id -> stable TabGroupRecord id. Kept in storage.session so it survives worker restarts. */
  groupMap = new Map<number, string>();
  /** Chrome Split View id -> the stable pair id saved on both of its tabs. Kept in storage.session too. */
  splitMap = new Map<number, string>();
  /**
   * Spaces a switch is opening right now, by the id of its log entry. Taken under the commit lock
   * before the switch touches the browser, so no other window (a second switch, or a reopened
   * window being classified) can bring the same Space up at the same time.
   */
  reserved = new Map<string, string>();
  /** Bindings of windows that closed within the last minute, by Space. */
  private softClosed: SoftClosed[] = [];
  /** A hint for activating the Home Tab; the guard itself always looks at the live tabs. */
  homeTabIds = new Map<number, number>();
  /**
   * The last tab list seen in each tracked or not-yet-classified window. When a window closes its
   * tabs can no longer be read, so this is what gets saved: nothing waits on a debounce timer.
   */
  mirror = new Map<number, Tab[]>();
  /** During a restart: tabs left over from a parked group, not part of any window's Space. */
  private restartFixtures = new Set<number>();
  /**
   * Tabs Tabla saw leave a window through a close or drag event since its last save. Their saved
   * tabs are removed without question; only tabs that vanish unseen can trip the tab-loss guard.
   */
  private explained = new Map<number, Set<number>>();
  /** Windows whose last save failed, with the number of tries. */
  private saveErrors = new Map<number, number>();
  /**
   * Most recently active content tabs across windows, newest first (session only, never synced).
   * `spaceId` and `tabId` are the saved tab it was when last active, so it can still be found after
   * its browser tab was closed by a Close-on-switch.
   */
  recent: Array<{ chromeTabId: number; windowId: number; title: string; spaceId?: string; tabId?: string }> = [];
  private homeRepins: number[] = [];
  private saveTimers = new Map<number, unknown>();
  private emitTimer: unknown;
  private shutdownTimer: unknown;
  ports = new Set<{ postMessage(msg: unknown): void }>();
  stateRev = 0;
  restoring = false;
  recoveryPending = false;
  lastActive: Record<string, { chromeTabId: number; title: string }> = {};
  pendingToast: UndoToast | undefined;
  startupSeen = false;
  private freshSession = false;
  /** 'mac', 'win', 'linux', ... On a Mac the browser keeps running with no window open; elsewhere it exits. */
  private os = 'mac';
  /** Soft-closed bindings found at the start of a new browser session: windows that closed within a minute of the quit. */
  private quitSoftClosed: SoftClosed[] = [];
  booted!: Promise<void>;
  ready!: Promise<void>;
  /** Fatal boot problem (for example data from a newer Tabla): every RPC answers with it. */
  bootError: Error | undefined;

  readonly homeUrl: string;
  readonly vaultUrl: string;
  readonly origin: string;

  constructor(readonly p: Platform) {
    this.homeUrl = p.chrome.runtime.getURL('/home.html');
    this.vaultUrl = p.chrome.runtime.getURL('/vault.html');
    this.origin = this.homeUrl.replace(/\/home\.html$/, '');
  }

  get c() { return this.p.chrome; }

  private background = new Set<Promise<unknown>>();
  /** Runs work nobody awaits (timers) while keeping track of it, so tests and shutdown can wait for it. */
  spawn(work: Promise<unknown>): void {
    const tracked = work.catch((err) => this.p.log('background work failed', err)).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }
  /** Resolves when no background work is in flight. */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.all([...this.background]);
  }
  now() { return this.p.clock.now(); }

  // ------------------------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------------------------

  start(): Promise<void> {
    this.booted = this.boot().catch((err) => { this.bootError = err as Error; this.p.log('boot failed', err); });
    this.ready = this.booted.then(async () => {
      if (this.bootError) return;
      // Same session: the worker only slept, ids are valid, finish any interrupted switch.
      if (!this.freshSession) return this.recoverWal();
      // New session. onStartup (if it is coming) may already have started the restart path; if not,
      // check what is still alive. No timing guess is involved: a restart is recognised by the
      // windows and tabs themselves, and a late onStartup still runs the full restart path.
      if (!this.startupSeen) await this.recoverAfterReload();
    }).catch((err) => this.p.log('recovery failed', err));
    return this.ready;
  }

  private async boot(): Promise<void> {
    await soft(() => this.c.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }));
    const db = await openTablaDb(this.p.dbName);
    this.lib = new Library(db, this.p);
    this.snaps = new Snapshots(db);
    // First run is keyed only on the missing device id: unpacked extensions can get a spurious
    // onInstalled{install} on later launches.
    const deviceId = await this.lib.getMeta<string>('deviceId');
    if (!deviceId) await this.firstRun();
    else await this.lib.init(deviceId);

    const m = <T>(k: string) => this.lib.getMeta<T>(k);
    this.settings = SettingsSchema.parse((await m('settings')) ?? {});
    this.themeConfig = (await m<ThemeConfig>('themeConfig')) ?? { presetId: DEFAULT_THEME_ID };
    this.profileLabel = (await m<string>('profileLabel')) ?? this.p.browserBrand();
    this.firstRunOffer = (await m<FirstRunOffer>('firstRunOffer')) ?? null;
    this.backupStatus = (await m<BackupStatus>('backupStatus')) ?? { state: 'idle', priorFolders: [] };
    this.stateRev = (await m<number>('stateRev')) ?? 0;
    for (const b of Object.values((await m<Record<string, Binding>>('windowBindings')) ?? {})) this.bindings.set(b.windowId, b);
    this.vaultWindowId = (await m<number | null>('vaultWindowId')) ?? null;
    for (const [k, v] of Object.entries((await m<Record<string, VaultEntry>>('vaultTabs')) ?? {})) this.vaultTabs.set(Number(k), v);
    this.vaultLru = (await m<string[]>('vaultLruSpaceIds')) ?? [];
    for (const [k, v] of Object.entries((await m<Record<string, VaultEntry>>('parkedTabs')) ?? {})) this.parked.set(Number(k), v);
    this.unmanaged = new Set((await m<number[]>('unmanagedWindowIds')) ?? []);
    this.softClosed = (await m<SoftClosed[]>('softClosedBindings')) ?? [];
    await this.migrate();

    const s = await this.c.storage.session.get(['bootId', 'startup', 'lastActive', 'pendingClass', 'groupMap', 'splitMap', 'recent']);
    this.recent = (s.recent as typeof this.recent) ?? [];
    this.lastActive = (s.lastActive as typeof this.lastActive) ?? {};
    if (s.bootId) {
      // The worker was only asleep: tab and window ids are still valid.
      this.restoring = !!s.startup;
      for (const [k, v] of Object.entries((s.pendingClass as Record<string, number>) ?? {})) {
        const windowId = Number(k);
        this.pendingClass.set(windowId, v);
        // The timers that would have classified this window died with the previous worker: arm them again.
        this.p.clock.setTimeout(() => this.spawn(this.classifyWindow(windowId, true)), Math.max(0, NEW_WINDOW_CLASSIFY_MS - (this.now() - v)));
      }
      for (const [k, v] of Object.entries((s.groupMap as Record<string, string>) ?? {})) this.groupMap.set(Number(k), v);
      for (const [k, v] of Object.entries((s.splitMap as Record<string, string>) ?? {})) this.splitMap.set(Number(k), v);
    } else {
      this.freshSession = true;
      // Whatever is still soft-closed closed less than a minute before the browser went away: the
      // restart path treats those windows as having been open. They are used once.
      this.quitSoftClosed = this.softClosed;
      this.softClosed = [];
      await this.c.storage.session.set({ bootId: ulid(this.now()) });
    }
    this.os = (await soft(() => this.c.runtime.getPlatformInfo()))?.os ?? 'mac';
    await this.applyHostMode();
    if (this.firstRunOffer && !this.firstRunOffer.dismissed) await this.ensureFirstRunTab();
  }

  /**
   * Brings data written by an earlier build of this version up to date. Spaces once had a third
   * kind, "unclassified"; every Space is Work or Knowledge now, Work by default. Backups no longer
   * keep a copy of the last file or a folder handle in the database.
   */
  private async migrate(): Promise<void> {
    const stale = (await this.lib.all('spaces')).filter((sp) => (sp.spaceKind as string) === 'unclassified');
    if (stale.length) await this.lib.commit((w) => { for (const sp of stale) w.patch('spaces', sp, { spaceKind: 'work', spaceKindSource: 'default' }); });
    for (const key of ['lastGoodBackupBlob', 'customBackupDirHandle', 'customBackupDirLabel']) if ((await this.lib.getMeta(key)) !== undefined) await this.lib.db.delete('meta', key);
  }

  /** Mint the device id, the offer to adopt and a read-only snapshot of what was open, atomically. */
  private async firstRun(): Promise<void> {
    const now = this.now();
    const deviceId = ulid(now);
    const wins = await this.normalWindows(true);
    const offer: FirstRunOffer = { at: now, dismissed: false, windows: [] };
    const label = this.p.browserBrand();
    const tx = this.lib.db.transaction(['meta', 'versions'], 'readwrite');
    const meta = tx.objectStore('meta');
    void meta.put(deviceId, 'deviceId');
    void meta.put(SCHEMA_VERSION, 'schemaVersion');
    void meta.put(label, 'profileLabel');
    void meta.put(offer, 'firstRunOffer');
    void meta.put(wins.map((w) => w.id!), 'unmanagedWindowIds');
    void meta.put(DEFAULT_SETTINGS, 'settings');
    void tx.objectStore('versions').put({
      id: ulid(now), spaceId: 'global', seq: 1, createdAt: now, reason: 'first-run', activeTabId: null, tabGroups: [], tabs: [],
      payload: { windows: wins.map((w) => ({ windowId: w.id, tabs: (w.tabs ?? []).map((t) => ({ url: this.tabUrl(t), title: redactShareKey(t.title ?? ''), pinned: t.pinned })) })) },
    });
    await tx.done;
    await this.lib.init(deviceId);
  }

  /** The first-run banner lives in one ordinary (unpinned) Tabla tab; open it if none exists. */
  private async ensureFirstRunTab(): Promise<void> {
    const tabs = await this.c.tabs.query({});
    if (tabs.some((t) => this.isHome(t))) return;
    const win = await soft(() => this.c.windows.getLastFocused());
    if (!win?.id || win.type !== 'normal' || win.incognito) return;
    await soft(() => this.c.tabs.create({ windowId: win.id, url: this.homeUrl, active: true }));
  }

  // ------------------------------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------------------------------

  isHome(t: { url?: string; pendingUrl?: string }): boolean { return (t.pendingUrl || t.url || '').startsWith(this.homeUrl); }
  isVaultSentinel(t: { url?: string; pendingUrl?: string }): boolean { return (t.pendingUrl || t.url || '').startsWith(this.vaultUrl); }
  /** The address to save for a tab. A Tabla share link loses its decryption key here, before anything is stored. */
  tabUrl(t: Tab): string { return redactShareKey(t.pendingUrl || t.url || ''); }

  /** Tabs that belong to the window itself, not to the Space shown in it. */
  isFixture(t: Tab, spaceId?: string): boolean {
    // Any page of this extension (Home Tab, Vault sentinel, the side panel opened as a tab) is not a saved tab.
    if (this.tabUrl(t).startsWith(`${this.origin}/`)) return true;
    if (t.id !== undefined && this.restartFixtures.has(t.id)) return true;
    const parked = t.id !== undefined ? this.parked.get(t.id) : undefined;
    return !!parked && parked.spaceId !== spaceId;
  }

  isManageable(w: Win | undefined): w is Win { return !!w && w.type === 'normal' && !w.incognito && w.id !== this.vaultWindowId; }

  async normalWindows(populate = false): Promise<Win[]> {
    const all = (await soft(() => this.c.windows.getAll({ populate }))) ?? [];
    return all.filter((w) => this.isManageable(w) && !(w.tabs ?? []).some((t) => this.isVaultSentinel(t)));
  }

  getWindow(id: number): Promise<Win | undefined> { return soft(() => this.c.windows.get(id, { populate: true })); }
  windowOfSpace(spaceId: string): number | undefined { for (const b of this.bindings.values()) if (b.spaceId === spaceId) return b.windowId; return undefined; }

  /** The Space and saved tab a browser tab belongs to now, from the registries (not from the window it sits in). */
  ownerOf(chromeTabId: number): TabOwner | undefined {
    for (const b of this.bindings.values()) { const tabId = b.tabMap[chromeTabId]; if (tabId) return { spaceId: b.spaceId, tabId, where: 'window' }; }
    const inVault = this.vaultTabs.get(chromeTabId);
    if (inVault) return { ...inVault, where: 'vault' };
    const kept = this.parked.get(chromeTabId);
    if (kept) return { spaceId: kept.spaceId, tabId: kept.tabId, where: 'parked' };
    return undefined;
  }

  /** Serializes all work on one window; a stuck holder is reported after the watchdog time. */
  withWindow<T>(windowId: number, fn: () => Promise<T>): Promise<T> {
    return this.p.locks.request(LOCK.win(windowId), async () => {
      const watchdog = this.p.clock.setTimeout(() => this.p.log(`window ${windowId} work exceeded ${SWITCH_QUEUE_WATCHDOG_MS} ms`), SWITCH_QUEUE_WATCHDOG_MS);
      try { return await fn(); } finally { this.p.clock.clearTimeout(watchdog); }
    });
  }

  /** Locks several windows in ascending id order so two cross-window moves can never deadlock. */
  withWindows<T>(ids: number[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    const step = (i: number): Promise<T> => (i >= sorted.length ? fn() : this.withWindow(sorted[i]!, () => step(i + 1)));
    return step(0);
  }

  /**
   * Reserves a Space for the switch whose log entry is `row`, and writes that entry, in one step
   * under the commit lock and before the switch changes anything in the browser. False when the
   * Space is already open or already reserved: the caller must not go on.
   */
  reserveSpace(spaceId: string, row: WalRow): Promise<boolean> {
    return this.p.locks.request(LOCK.commit, async () => {
      if (this.reserved.has(spaceId) || this.windowOfSpace(spaceId) !== undefined) return false;
      this.reserved.set(spaceId, row.opId);
      // If the log entry cannot be written the switch never starts, so its reservation goes too;
      // otherwise the Space would stay "being opened" until the worker restarts.
      try { await this.lib.db.put('wal', row); } catch (err) { this.releaseSpace(spaceId, row.opId); throw err; }
      return true;
    });
  }

  /** Gives the reservation back, if this operation still holds it. */
  releaseSpace(spaceId: string, opId: string): void {
    if (this.reserved.get(spaceId) === opId) this.reserved.delete(spaceId);
  }

  persistRuntime(w?: Writer): Promise<void> | void {
    const entries: Array<[string, unknown]> = [
      ['windowBindings', Object.fromEntries([...this.bindings].map(([k, v]) => [k, v]))],
      ['vaultWindowId', this.vaultWindowId],
      ['vaultTabs', Object.fromEntries(this.vaultTabs)],
      ['vaultLruSpaceIds', this.vaultLru],
      ['parkedTabs', Object.fromEntries(this.parked)],
      ['unmanagedWindowIds', [...this.unmanaged]],
      ['softClosedBindings', this.softClosed],
    ];
    if (w) { for (const [k, v] of entries) w.setMeta(k, v); return; }
    return this.lib.commit((wr) => { for (const [k, v] of entries) wr.setMeta(k, v); }).then(() => undefined);
  }

  private persistSession(): Promise<void> {
    return this.c.storage.session.set({ pendingClass: Object.fromEntries(this.pendingClass), lastActive: this.lastActive, groupMap: Object.fromEntries(this.groupMap), splitMap: Object.fromEntries(this.splitMap), recent: this.recent });
  }

  // ------------------------------------------------------------------------------------------
  // State out to the UI
  // ------------------------------------------------------------------------------------------

  async runtimeView(): Promise<RuntimeView> {
    const tabs = (await soft(() => this.c.tabs.query({}))) ?? [];
    const byId = new Map(tabs.map((t) => [t.id!, t]));
    const bindings: Record<string, BindingView> = {};
    for (const b of this.bindings.values()) {
      const live: BindingView['live'] = {};
      for (const [cid, rid] of Object.entries(b.tabMap)) {
        const t = byId.get(Number(cid));
        if (!t) continue;
        live[rid] = { chromeTabId: t.id!, ...(t.audible ? { audible: true as const } : {}), ...(t.discarded ? { discarded: true as const } : {}), ...(t.mutedInfo?.muted ? { muted: true as const } : {}), ...(t.active ? { active: true as const } : {}) };
      }
      bindings[b.windowId] = { windowId: b.windowId, spaceId: b.spaceId, deferredTabIds: b.deferredTabIds, live, ...(b.shrink ? { shrinkPending: b.shrink } : {}), ...(this.saveTimers.has(b.windowId) ? { saving: true as const } : {}), ...(this.saveErrors.has(b.windowId) ? { saveFailed: true as const } : {}) };
    }
    const vault: Record<string, VaultSpaceView> = {};
    for (const [cid, e] of [...this.vaultTabs, ...this.parked]) {
      const t = byId.get(cid);
      if (!t || (e as { pin?: boolean }).pin) continue;
      const v = (vault[e.spaceId] ??= { tabCount: 0, audible: false, muted: true });
      v.tabCount += 1;
      if (t.audible) v.audible = true;
      if (!t.mutedInfo?.muted) v.muted = false;
    }
    let offer = this.firstRunOffer;
    if (offer && !offer.dismissed) {
      const wins = (await this.normalWindows(true)).filter((w) => this.unmanaged.has(w.id!));
      // Only windows that show at least one real page are worth offering.
      offer = { ...offer, windows: wins.map((w) => { const t = (w.tabs ?? []).filter((x) => !this.isFixture(x) && !isNewTabUrl(this.tabUrl(x))); return { windowId: w.id!, title: smartSessionTitle(t.map((x) => this.tabUrl(x))), tabCount: t.length, real: t.some((x) => isRealWebsite(this.tabUrl(x))) }; }).filter((x) => x.real).map(({ real: _real, ...x }) => x) };
    }
    return {
      ...(await this.previousTab(byId)),
      ...this.integrationsView(),
      bindings, vault: { windowId: this.vaultWindowId, spaces: vault }, settings: this.settings, themeConfig: this.themeConfig,
      recoveryPending: this.recoveryPending, restoring: this.restoring, backup: this.backupStatus, firstRunOffer: offer,
      lastActiveContentTabByWindow: this.lastActive, profileLabel: this.profileLabel, deviceId8: this.lib.deviceId8, libraryHlc: this.lib.libraryHlc(), storage: this.storageInfo,
    };
  }

  /** The Mac companion, AI and Kosha part of the view. The engine fills it in; on its own the core has none of them. */
  protected integrationsView(): Pick<RuntimeView, 'companion' | 'ai' | 'kosha'> {
    return {
      companion: { state: 'disconnected' },
      ai: { providers: { appleIntelligence: false, anthropic: false, jev: false, localEmbeddings: false }, can: {}, anthropicModel: this.settings.anthropicModel, keysInMacApp: { anthropic: false, jev: false }, permissionRemoved: [] },
      kosha: { url: this.settings.koshaUrl, tokenSaved: false, state: 'unset', autoSync: this.settings.koshaAutoSync, pending: 0, log: [] },
    };
  }

  /**
   * The tab that was active before the current one. It is described by where it belongs now: a
   * tab that moved to the Vault with its Space is still that Space's tab, not a tab of the window
   * it was in. A tab that was closed by a Close-on-switch is still offered while its saved tab exists.
   */
  private async previousTab(byId: Map<number, Tab>): Promise<Pick<RuntimeView, 'previousTab'>> {
    for (const r of this.recent.slice(1)) {
      const live = byId.get(r.chromeTabId);
      const owner = live ? this.ownerOf(r.chromeTabId) : r.spaceId && r.tabId ? { spaceId: r.spaceId, tabId: r.tabId } : undefined;
      if (!live) {
        const rec = owner ? await this.lib.get('tabs', owner.tabId) : undefined;
        if (!rec || rec.state !== 0 || rec.spaceId !== owner!.spaceId) continue;
      }
      // The title comes from the browser, so it passes the same share-key filter as everything saved.
      const title = redactShareKey(live?.title ?? r.title).slice(0, 300);
      return { previousTab: { chromeTabId: r.chromeTabId, windowId: live?.windowId ?? r.windowId, title, ...(owner ? { spaceId: owner.spaceId, tabId: owner.tabId } : {}) } };
    }
    return {};
  }

  async fullState(windowId?: number): Promise<FullState> {
    const view = await this.lib.view();
    return { ...view, stateRev: this.stateRev, runtime: await this.runtimeView(), intent: windowId === undefined ? undefined : await this.takeIntent(windowId) };
  }

  /** A shortcut's pending intent for this window, if it is still fresh. Read once, then cleared. */
  async takeIntent(windowId: number): Promise<UiIntent | undefined> {
    const key = `uiIntent:${windowId}`;
    const intent = (await this.c.storage.session.get(key))[key] as UiIntent | undefined;
    if (!intent) return undefined;
    await this.c.storage.session.remove(key);
    return this.now() - intent.at <= 10_000 ? intent : undefined;
  }

  /** Commit point for the UI: bump the revision and send what changed to every open Tabla page. */
  async emit(toast?: UndoToast): Promise<void> {
    if (toast) this.pendingToast = toast;
    this.stateRev += 1;
    await this.lib.setMeta('stateRev', this.stateRev);
    const patch: StatePatch = { type: 'STATE_PATCH', stateRev: this.stateRev, changed: this.lib.takeChanged(), runtime: await this.runtimeView(), ...(this.pendingToast ? { toast: this.pendingToast } : {}) };
    this.pendingToast = undefined;
    for (const port of this.ports) { try { port.postMessage(patch); } catch { this.ports.delete(port); } }
  }

  /** Runtime-only changes (audio, active tab) are batched so a burst of events sends one patch. */
  scheduleEmit(): void {
    if (this.emitTimer) return;
    this.emitTimer = this.p.clock.setTimeout(() => { this.emitTimer = undefined; this.spawn(this.emit()); }, 250);
  }

  // ------------------------------------------------------------------------------------------
  // Freeze windows: browser startup (B1) and OS shutdown bursts
  // ------------------------------------------------------------------------------------------

  /** True while nothing may be persisted from tab events. */
  frozen(): boolean { return this.restoring || this.shutdownActive; }
  private shutdownActive = false;

  /** Deadlines live in storage.session and alarms; this re-checks them at the top of every handler. */
  async checkDeadlines(fromUser = false): Promise<void> {
    if (this.restoring) await this.checkStartup();
    const s = await this.c.storage.session.get('shutdown');
    const shut = s.shutdown as ShutdownState | undefined;
    this.shutdownActive = !!shut;
    if (shut && (fromUser || this.now() - shut.startedAt >= SHUTDOWN_EARLY_CHECK_MS)) await this.checkShutdown(false, fromUser);
    for (const [windowId, at] of [...this.pendingClass]) if (this.now() - at >= NEW_WINDOW_CLASSIFY_MS) await this.classifyWindow(windowId, true);
  }

  /** B1: the browser just started. Hold every write until session restore has gone quiet. */
  async onStartup(): Promise<void> {
    this.startupSeen = true;
    await this.booted;
    if (this.bootError) return;
    await this.beginStartupFreeze();
  }

  private async beginStartupFreeze(): Promise<void> {
    if (this.restoring) return;
    this.restoring = true;
    const now = this.now();
    await this.c.storage.session.set({ startup: { restoreStartedAt: now, lastTabEventAt: now } satisfies StartupState });
    await this.c.alarms.create(ALARM.startupDeadline, { when: now + STARTUP_MAX_MS });
    this.p.clock.setTimeout(() => this.spawn(this.checkStartup()), STARTUP_QUIET_MS);
  }

  private async noteStartupActivity(): Promise<void> {
    const s = (await this.c.storage.session.get('startup')).startup as StartupState | undefined;
    if (s) await this.c.storage.session.set({ startup: { ...s, lastTabEventAt: this.now() } });
  }

  async checkStartup(): Promise<void> {
    const s = (await this.c.storage.session.get('startup')).startup as StartupState | undefined;
    if (!s) { this.restoring = false; return; }
    const now = this.now();
    const quietFor = now - s.lastTabEventAt;
    if (quietFor >= STARTUP_QUIET_MS) return this.finishStartup();
    if (now - s.restoreStartedAt >= STARTUP_MAX_MS && !this.recoveryPending) {
      // Session restore is still producing tabs after the cap: stay frozen and tell the UI.
      this.recoveryPending = true;
      await this.emit();
    }
    this.p.clock.setTimeout(() => this.spawn(this.checkStartup()), STARTUP_QUIET_MS - quietFor);
  }

  private startupFinishing: Promise<void> | undefined;
  private finishStartup(): Promise<void> {
    return (this.startupFinishing ??= this.doFinishStartup().finally(() => { this.startupFinishing = undefined; }));
  }

  private async doFinishStartup(): Promise<void> {
    const savedKeys = new Set((await this.lib.all('tabs')).filter((t) => t.state === 0).map((t) => t.strictUrlKey));
    const everything = (await soft(() => this.c.windows.getAll({ populate: true }))) ?? [];
    // Tabs restored inside a parked group (Close-on-switch) belong to a Space that is not shown:
    // they must not count as pages of the window they sit in.
    this.restartFixtures.clear();
    for (const w of everything) {
      for (const g of (await soft(() => this.c.tabGroups.query({ windowId: w.id! }))) ?? []) {
        if ((g.title ?? '').endsWith(PARKED_GROUP_MARKER)) for (const t of w.tabs ?? []) if (t.groupId === g.id) this.restartFixtures.add(t.id!);
      }
    }
    // A restored Vault window is only a cache of what IndexedDB already holds: the tabs it was
    // recorded as holding are closed, anything else in it is kept.
    const vaultKeys: string[] = (await this.lib.getMeta<string[]>('closedVaultKeys')) ?? [];
    await this.lib.setMeta('closedVaultKeys', []);
    for (const e of this.vaultTabs.values()) { const r = await this.lib.get('tabs', e.tabId); if (r?.state === 0) vaultKeys.push(r.strictUrlKey); }
    for (const w of everything) if (this.isVaultWindow(w)) await this.dissolveVaultWindow(w, vaultKeys);
    const old = [...this.bindings.values()];
    // Windows that closed in the last minute before the quit were most likely part of it (a slow
    // quit closes them one by one). They are matched like windows that were still open, with the
    // tabs they had not loaded kept as not loaded.
    const wasOpen = new Set(old.map((b) => b.spaceId));
    const softOld: Binding[] = this.quitSoftClosed.filter((x) => !wasOpen.has(x.spaceId)).map((x) => ({ windowId: -1, spaceId: x.spaceId, tabMap: {}, deferredTabIds: x.deferredTabIds, updatedAt: x.closedAt }));
    this.quitSoftClosed = [];
    this.bindings.clear();
    this.vaultTabs.clear();
    this.vaultLru = [];
    this.vaultWindowId = null;
    this.parked.clear();
    this.groupMap.clear();
    this.splitMap.clear();
    this.reserved.clear();
    this.homeTabIds.clear();
    this.mirror.clear();
    // A switch that was cut short by the quit: every id it recorded is void now, and the re-bind
    // below treats missing pages as not loaded, so there is nothing left to undo.
    for (const row of await this.lib.db.getAll('wal')) if (row.status === 'pending') await this.lib.db.put('wal', { ...row, status: 'rolled-back', note: 'browser restarted mid-operation' });
    const wins = await this.normalWindows(true);
    const liveIds = new Set(wins.map((w) => w.id!));
    for (const id of [...this.unmanaged]) if (!liveIds.has(id)) this.unmanaged.delete(id);
    const matched = await this.rebind(wins, [...old, ...softOld], REBIND_COVERAGE);
    for (const b of old) if (!matched.has(b.spaceId)) await this.markSpaceClosed(b.spaceId);
    const offerOpen = !!this.firstRunOffer && !this.firstRunOffer.dismissed;
    for (const w of wins) {
      if (this.bindings.has(w.id!)) continue;
      if (offerOpen) this.unmanaged.add(w.id!);
    }
    this.restoring = false;
    this.recoveryPending = false;
    await this.c.storage.session.remove('startup');
    await soft(() => this.c.alarms.clear(ALARM.startupDeadline));
    await this.persistRuntime();
    for (const w of wins) {
      // Session restore may bring back fewer pages than were saved. Those are kept as "not loaded
      // yet": a restart never deletes a saved tab.
      if (this.bindings.has(w.id!)) { await this.ensureHomeTab(w.id!); await this.saveWindow(w.id!, 'startup', false, { missingAsDeferred: true }); }
      else if (!this.unmanaged.has(w.id!)) await this.classifyWindow(w.id!, true);
    }
    // Leftover parked tabs: close the ones whose page is saved, keep any that is not.
    for (const id of this.restartFixtures) {
      const t = await soft(() => this.c.tabs.get(id));
      if (t && savedKeys.has(strictUrlKey(this.tabUrl(t)))) await soft(() => this.c.tabs.remove(id));
    }
    this.restartFixtures.clear();
    await this.emit();
  }

  /** A Vault window is one whose pinned sentinel tab is present and that shows no Space. */
  private isVaultWindow(w: Win): boolean {
    return !this.bindings.has(w.id!) && (w.tabs ?? []).some((t) => this.isVaultSentinel(t) && t.pinned) && !(w.tabs ?? []).some((t) => this.isHome(t));
  }

  /**
   * Takes a Vault window apart without losing a page. Tabs whose address is saved are closed
   * (their Space reopens from the saved copy). If any page is not saved anywhere, only the saved
   * ones and the sentinel are closed and the window stays, to be tracked like any other window.
   */
  async dissolveVaultWindow(w: Win, recordedKeys: string[]): Promise<void> {
    // Ownership, not "this address is saved somewhere": only as many tabs per address as the Vault
    // was recorded to hold are closed. Every other tab (a page opened here by hand, a browser page)
    // stays, and the window then lives on as an ordinary window.
    const budget = new Map<string, number>();
    for (const k of recordedKeys) budget.set(k, (budget.get(k) ?? 0) + 1);
    const tabs = w.tabs ?? [];
    const keep = new Set<number>();
    for (const t of tabs) {
      if (this.isVaultSentinel(t)) continue;
      const key = strictUrlKey(this.tabUrl(t));
      const left = budget.get(key) ?? 0;
      if (left > 0) budget.set(key, left - 1);
      else if (!isNewTabUrl(this.tabUrl(t))) keep.add(t.id!);
    }
    if (keep.size === 0) { this.expectedWindowCloses.add(w.id!); await soft(() => this.c.windows.remove(w.id!)); return; }
    for (const t of tabs) if (!keep.has(t.id!)) { if (t.pinned) await soft(() => this.c.tabs.update(t.id!, { pinned: false })); await soft(() => this.c.tabs.remove(t.id!)); }
    await soft(() => this.c.windows.update(w.id!, { state: 'normal' }));
  }

  /**
   * A tab in the Vault window that no Space claims (someone opened a page there, or dragged one in)
   * is moved out into a window of its own at once, where it is tracked like any new window. It is
   * never closed: closing the Vault later cannot lose it.
   */
  async sweepVaultStrays(): Promise<void> {
    await this.releaseDetached(); // any left over from a worker that stopped half-way
    if (this.vaultWindowId === null || this.fences.size > 0) return;
    const tabs = (await soft(() => this.c.tabs.query({ windowId: this.vaultWindowId! }))) ?? [];
    const strays = tabs.filter((t) => !this.isVaultSentinel(t) && !this.vaultTabs.has(t.id!) && !isNewTabUrl(this.tabUrl(t)));
    if (strays.length === 0 || this.fences.size > 0) return;
    const win = await soft(() => this.c.windows.create({ tabId: strays[0]!.id!, focused: false }));
    if (win?.id !== undefined) for (const t of strays.slice(1)) await soft(() => this.c.tabs.move(t.id!, { windowId: win.id!, index: -1 }));
  }

  /**
   * Matches windows to Spaces one-to-one on pinned state + exact address and binds each match.
   * Candidates are the Spaces that were open, plus the 25 most recently closed (Ctrl+Shift+T).
   */
  async rebind(wins: Win[], previous: Binding[], minCoverage: number): Promise<Set<string>> {
    const spaces = (await this.lib.all('spaces')).filter((s) => s.state !== 2);
    const bound = new Set([...this.bindings.values()].map((b) => b.spaceId));
    const prevBy = new Map(previous.map((b) => [b.spaceId, b]));
    const recent = spaces.filter((s) => s.closedAt && !prevBy.has(s.id)).sort((a, b) => b.closedAt! - a.closedAt!).slice(0, 25);
    const candidates = [...spaces.filter((s) => prevBy.has(s.id)), ...recent].filter((s) => !bound.has(s.id) && !this.reserved.has(s.id));
    const spaceKeys = await Promise.all(candidates.map(async (s) => {
      const deferred = new Set(prevBy.get(s.id)?.deferredTabIds ?? []);
      const tabs = (await this.lib.tabsOf(s.id)).filter((t) => !deferred.has(t.id) && !isNewTabUrl(t.url));
      return { id: s.id, keys: tabs.map((t) => tabKey(t.pinned, t.url)) };
    }));
    const windowKeys = wins.filter((w) => !this.bindings.has(w.id!) && !this.unmanaged.has(w.id!)).map((w) => ({
      id: w.id!, keys: (w.tabs ?? []).filter((t) => !this.isFixture(t) && !isNewTabUrl(this.tabUrl(t))).map((t) => tabKey(t.pinned, this.tabUrl(t))),
    }));
    const assigned = assignWindows(windowKeys, spaceKeys, minCoverage);
    const claimed = new Set<string>();
    for (const [windowId, spaceId] of assigned) {
      // Checked right before the bind, with no await in between: two windows being classified at
      // the same time cannot both take the Space, and neither can take one a switch has reserved.
      if (this.windowOfSpace(spaceId) !== undefined || this.reserved.has(spaceId) || this.bindings.has(windowId)) continue;
      claimed.add(spaceId);
      await this.bind(windowId, spaceId, {}, prevBy.get(spaceId)?.deferredTabIds ?? []);
    }
    return claimed;
  }

  /**
   * B2: the extension was reloaded or updated. Tab and window ids are still valid, so bindings and
   * the Vault registry are checked against the live browser at once, with no quiet period.
   */
  async recoverAfterReload(): Promise<void> {
    // Is anything we knew still alive? A binding is alive when its window exists and at least one
    // tab it recorded is still there showing the saved address (window ids alone can be reused
    // after a restart). If nothing is, the browser restarted without telling us (an extension
    // loaded from the command line gets onInstalled, not onStartup): take the restart path.
    const live = new Set<number>();
    for (const b of this.bindings.values()) if (await this.bindingIsLive(b)) live.add(b.windowId);
    // The Vault is evidence only through a recorded tab that is still in it showing its saved page.
    const vaultWin = this.vaultWindowId === null ? undefined : await this.getWindow(this.vaultWindowId);
    let vaultLive = false;
    if (vaultWin && this.isVaultWindow(vaultWin)) {
      const byId = new Map((vaultWin.tabs ?? []).map((t) => [t.id!, t]));
      for (const [cid, e] of this.vaultTabs) {
        const t = byId.get(cid);
        const r = t ? await this.lib.get('tabs', e.tabId) : undefined;
        if (t && r && strictUrlKey(this.tabUrl(t)) === r.strictUrlKey) { vaultLive = true; break; }
      }
    }
    if ((this.bindings.size > 0 || this.vaultWindowId !== null) && live.size === 0 && !vaultLive) return this.beginStartupFreeze();
    this.quitSoftClosed = []; // the browser did not restart: nothing to carry over
    for (const b of [...this.bindings.values()]) {
      // The session is the same one (proved above by a tab that kept its id), so window ids are
      // valid. A Space with no loaded tabs has no tab to prove itself by: it keeps its window as
      // long as that window is there and shows no page of its own.
      const win = await this.getWindow(b.windowId);
      const emptyStill = Object.keys(b.tabMap).length === 0 && this.isManageable(win) && !(win.tabs ?? []).some((t) => !this.isFixture(t, b.spaceId) && isRealWebsite(this.tabUrl(t)));
      if (!this.isManageable(win) || !(live.has(b.windowId) || emptyStill)) { await this.finalizeWindowClosed(b.windowId); continue; }
      await this.verifyTabMap(b, win.tabs ?? []);
    }
    await this.recoverWal();
    await this.verifyVault();
    await this.persistRuntime();
    const offerOpen = !!this.firstRunOffer && !this.firstRunOffer.dismissed;
    for (const w of await this.normalWindows()) {
      // Not every page may be back yet (or this may be a restart in disguise): pages missing from the
      // window are kept as not loaded, never dropped, on this first save.
      if (this.bindings.has(w.id!)) { await this.ensureHomeTab(w.id!); await this.saveWindow(w.id!, 'reload', false, { missingAsDeferred: true }); }
      else if (!this.unmanaged.has(w.id!) && !offerOpen) await this.classifyWindow(w.id!, true);
    }
    await this.emit();
  }

  /**
   * True when a saved tab this binding recorded is still in its window showing its saved address.
   * Only a surviving saved tab id proves the browser session is the one the binding was written
   * in; a window id or empty binding (even with a reused Home Tab id) proves nothing after restart.
   */
  private async bindingIsLive(b: Binding): Promise<boolean> {
    const entries = Object.entries(b.tabMap);
    if (entries.length === 0) return false;
    const win = await this.getWindow(b.windowId);
    if (!this.isManageable(win)) return false;
    const byId = new Map((win.tabs ?? []).map((t) => [String(t.id), t]));
    for (const [cid, rid] of entries) {
      const t = byId.get(cid);
      const r = t ? await this.lib.get('tabs', rid) : undefined;
      if (t && r && tabKey(!!t.pinned, this.tabUrl(t)) === tabKey(r.pinned, r.url)) return true;
    }
    return false;
  }

  /** Keeps only id mappings whose tab is still in the window and whose saved tab still exists. */
  private async verifyTabMap(b: Binding, tabs: Tab[]): Promise<void> {
    const byId = new Map(tabs.map((t) => [String(t.id), t]));
    for (const [cid, rid] of Object.entries(b.tabMap)) {
      const t = byId.get(cid);
      const r = t ? await this.lib.get('tabs', rid) : undefined;
      if (!t || !r || r.state !== 0 || r.spaceId !== b.spaceId) delete b.tabMap[cid];
    }
  }

  /** Drops Vault entries whose tab is gone and clears out Vault tabs no Space claims. */
  async verifyVault(): Promise<void> {
    // A Vault window that is not the one on record is a leftover: nothing in it is on record, so
    // only its sentinel goes and its pages stay.
    for (const w of (await soft(() => this.c.windows.getAll({ populate: true }))) ?? []) {
      if (w.id !== this.vaultWindowId && this.isVaultWindow(w)) await this.dissolveVaultWindow(w, []);
    }
    const win = this.vaultWindowId === null ? undefined : await this.getWindow(this.vaultWindowId);
    // The recorded id must still be a Vault (its pinned sentinel is there); a reused id is not touched.
    if (!win || !(win.tabs ?? []).some((t) => this.isVaultSentinel(t) && t.pinned)) { this.vaultWindowId = null; this.vaultTabs.clear(); this.vaultLru = []; return; }
    const live = new Map((win.tabs ?? []).map((t) => [t.id!, t]));
    for (const [cid, e] of [...this.vaultTabs]) {
      const t = live.get(cid);
      const r = t ? await this.lib.get('tabs', e.tabId) : undefined;
      // A Vault tab stays registered only while it is the tab on record, showing the page on
      // record. One that changed address while Tabla was not running is let go of here: the sweep
      // below moves it to a window of its own (an Unsaved session) and its Space keeps the saved page.
      const same = !!t && !!r && (strictUrlKey(this.tabUrl(t)) === r.strictUrlKey || isNewTabUrl(this.tabUrl(t)));
      if (!r || r.state !== 0 || !same || this.windowOfSpace(e.spaceId) !== undefined) this.vaultTabs.delete(cid);
    }
    await this.sweepVaultStrays();
    const inVault = new Set([...this.vaultTabs.values()].map((e) => e.spaceId));
    this.vaultLru = this.vaultLru.filter((id) => inVault.has(id));
  }

  /**
   * A switch that never finished (the worker died mid-way). Nothing is deleted on its behalf:
   * tabs of the outgoing Space that are missing from the window become "not loaded yet". Tabs are
   * closed only by identity: the ones this switch itself created or moved in, as written to the
   * log. A page the person opened is never closed for sharing an address with the target Space.
   */
  private async recoverWal(): Promise<void> {
    const pending = (await this.lib.db.getAll('wal')).filter((r) => r.status === 'pending');
    for (const row of pending) {
      const b = row.windowId === undefined ? undefined : this.bindings.get(row.windowId);
      const win = b ? await this.getWindow(b.windowId) : undefined;
      if (b && win && row.fromSpaceId === b.spaceId) {
        const records = await this.lib.tabsOf(b.spaceId);
        const tabs = (win.tabs ?? []).filter((t) => !this.isFixture(t, b.spaceId));
        const plan = planReconcile(tabs.map((t) => this.toLive(t)), records, b.tabMap, new Set(b.deferredTabIds));
        b.deferredTabIds = [...new Set([...b.deferredTabIds, ...plan.removed])];
        const ours = new Set([...(row.createdTabIds ?? []), ...(row.movedInTabIds ?? [])]);
        const targetKeys = row.toSpaceId ? new Set((await this.lib.tabsOf(row.toSpaceId)).map((t) => tabKey(t.pinned, t.url))) : new Set<string>();
        for (const pair of plan.pairs) {
          if (pair.recordId === null && ours.has(pair.live.chromeId) && targetKeys.has(tabKey(pair.live.pinned, pair.live.url))) await soft(() => this.c.tabs.remove(pair.live.chromeId));
        }
        b.tabMap = Object.fromEntries(plan.pairs.filter((x) => x.recordId).map((x) => [x.live.chromeId, x.recordId!]));
      }
      await this.lib.db.put('wal', { ...row, status: 'rolled-back', note: 'worker stopped mid-operation' });
    }
    if (pending.length) { await this.verifyVault(); await this.persistRuntime(); }
  }

  // ------------------------------------------------------------------------------------------
  // Window close and the OS-shutdown burst
  // ------------------------------------------------------------------------------------------

  /**
   * A window is closing. It may be one window, or the first of a whole-browser quit that closes
   * them one by one. Bindings are held until a short check shows a normal window is still alive.
   */
  beginShutdownFreeze(windowId: number): Promise<void> {
    // Several windows can close in the same instant; each read-modify-write of the pending list
    // runs after the previous one so none is overwritten.
    this.shutdownActive = true;
    const run = this.shutdownChain.then(async () => {
      const cur = (await this.c.storage.session.get('shutdown')).shutdown as ShutdownState | undefined;
      const next: ShutdownState = { startedAt: cur?.startedAt ?? this.now(), windows: [...new Set([...(cur?.windows ?? []), windowId])] };
      await this.c.storage.session.set({ shutdown: next });
      if (!cur) await soft(() => this.c.alarms.create(ALARM.shutdownDeadline, { when: next.startedAt + SHUTDOWN_FREEZE_MS }));
      const timer = this.saveTimers.get(windowId);
      if (timer) { this.p.clock.clearTimeout(timer); this.saveTimers.delete(windowId); } // the mirror holds what that save would have written
      this.shutdownTimer ??= this.p.clock.setTimeout(() => { this.shutdownTimer = undefined; this.spawn(this.checkShutdown()); }, SHUTDOWN_EARLY_CHECK_MS);
    });
    this.shutdownChain = run.catch(() => undefined);
    return run;
  }
  private shutdownChain: Promise<unknown> = Promise.resolve();

  /**
   * Ends the freeze when it is safe to say the browser is not quitting:
   *  - exactly one window closed and another normal window is still open after a moment (an
   *    ordinary close). The Vault never counts as "another window";
   *  - the person used Tabla (`fromUser`) while a normal window is open;
   *  - the 30 s deadline passed.
   * Once a second window has closed it may be a quit that is taking its time, so the early check
   * no longer ends it on its own: the full 30 s apply.
   */
  async checkShutdown(deadline = false, fromUser = false): Promise<void> {
    await this.shutdownChain;
    const shut = (await this.c.storage.session.get('shutdown')).shutdown as ShutdownState | undefined;
    if (!shut) { this.shutdownActive = false; return; }
    const alive = await this.normalWindows();
    if (!deadline && this.now() - shut.startedAt < SHUTDOWN_FREEZE_MS) {
      if (shut.windows.length > 1 && !(fromUser && alive.length > 0)) return;
      // The last normal window closed. Where the browser stays open without windows (macOS) this
      // may still be a quit: keep everything bound. Elsewhere only the Vault is holding it open.
      if (alive.length === 0 && !this.vaultHoldsBrowserOpen()) return;
    }
    await this.c.storage.session.remove('shutdown');
    await soft(() => this.c.alarms.clear(ALARM.shutdownDeadline));
    this.shutdownActive = false;
    const aliveIds = new Set(alive.map((w) => w.id!));
    for (const windowId of shut.windows) if (!aliveIds.has(windowId)) await this.finalizeWindowClosed(windowId);
    await this.closeVaultWithLastWindow();
    // Saves were held during the freeze: catch the open windows up.
    for (const b of this.bindings.values()) this.scheduleSave(b.windowId);
    await this.emit();
  }

  /** On Windows and Linux the browser exits with its last window, so a leftover Vault keeps it running. */
  private vaultHoldsBrowserOpen(): boolean { return this.os !== 'mac' && this.vaultWindowId !== null; }

  /**
   * The last normal window is gone and only the minimized Vault is left. On Windows and Linux that
   * would keep the browser running out of sight, so the Vault is closed too. Its Spaces are whole
   * in the database and are filed as closed by the Vault's own close handler.
   */
  private async closeVaultWithLastWindow(): Promise<void> {
    if (!this.vaultHoldsBrowserOpen() || (await this.normalWindows()).length > 0) return;
    const vaultId = this.vaultWindowId!;
    await soft(() => this.c.windows.remove(vaultId));
  }

  /** The window is gone for good: unbind it and file its Space as closed (or Unsaved, or nothing). */
  async finalizeWindowClosed(windowId: number): Promise<void> {
    const key = `mirror:${windowId}`;
    // After a worker restart the in-memory mirror is gone; the copy in storage.session is used.
    const lastSeen = this.mirror.get(windowId) ?? ((await this.c.storage.session.get(key))[key] as Tab[] | undefined);
    const tracked = this.pendingClass.has(windowId);
    this.mirror.delete(windowId);
    this.explained.delete(windowId);
    this.saveErrors.delete(windowId);
    this.pendingClass.delete(windowId);
    this.unmanaged.delete(windowId);
    this.engineWindows.delete(windowId);
    this.homeTabIds.delete(windowId);
    delete this.lastActive[windowId];
    let b = this.bindings.get(windowId);
    if (!b && tracked && lastSeen?.some((t) => !this.isFixture(t) && isRealWebsite(this.tabUrl(t)))) {
      // Closed before Tabla had classified it: it still becomes an unnamed session, from what was last seen.
      const { result: space } = await this.lib.commit((w) => w.create('spaces', this.lib.spaceFields(this.now(), { title: 'New window', isTemporary: true })));
      b = { windowId, spaceId: space.id, tabMap: {}, deferredTabIds: [], updatedAt: this.now() };
      this.bindings.set(windowId, b);
    }
    // One last save from the mirror: whatever changed since the last debounced save is kept. The
    // binding stays until it is in: if the save fails, a later pass (a switch to this Space, or the
    // next start) still finds the binding and the stored mirror, and tries again.
    if (b && lastSeen) await this.applyTabs(b, lastSeen, 'window-closed', true, {});
    this.bindings.delete(windowId);
    if (b) { await this.markSpaceClosed(b.spaceId); await this.softClose(b); }
    await this.persistRuntime();
    await this.c.storage.session.remove(key); // only once the final save is done
  }

  /**
   * Remembers a closed window's binding for a minute. If the browser goes away within that minute
   * the close was most likely the first step of a quit, and the next start treats the window as
   * one that was open. An alarm drops the memory otherwise (a timer would die with the worker).
   */
  private async softClose(b: Binding): Promise<void> {
    const now = this.now();
    this.softClosed = [...this.softClosed.filter((x) => x.spaceId !== b.spaceId && now - x.closedAt < SOFT_CLOSE_MS), { spaceId: b.spaceId, deferredTabIds: b.deferredTabIds, closedAt: now }];
    await soft(() => this.c.alarms.create(ALARM.softClose, { when: now + SOFT_CLOSE_MS }));
  }

  private async pruneSoftClosed(): Promise<void> {
    const now = this.now();
    const kept = this.softClosed.filter((x) => now - x.closedAt < SOFT_CLOSE_MS);
    if (kept.length === this.softClosed.length) return;
    this.softClosed = kept;
    await this.persistRuntime();
    if (kept.length) await soft(() => this.c.alarms.create(ALARM.softClose, { when: Math.min(...kept.map((x) => x.closedAt)) + SOFT_CLOSE_MS }));
  }

  /** Records what a window holds now, in memory and (slimmed down) in storage.session. */
  private async rememberWindow(windowId: number, tabs: Tab[]): Promise<void> {
    this.mirror.set(windowId, tabs);
    const slim = tabs.filter((t) => !t.incognito).map((t) => ({ id: t.id, windowId, index: t.index, url: this.tabUrl(t), title: redactShareKey(t.title ?? '').slice(0, 300), pinned: t.pinned, active: t.active, groupId: t.groupId, splitViewId: t.splitViewId }));
    await this.c.storage.session.set({ [`mirror:${windowId}`]: slim });
  }

  /**
   * Closing never deletes saved tabs. A named Space just becomes closed. An unnamed session with a
   * real website moves to "Unsaved" (an identical one already there is refreshed instead of
   * duplicated); one with only new-tab pages disappears.
   */
  async markSpaceClosed(spaceId: string): Promise<void> {
    const now = this.now();
    const space = await this.lib.get('spaces', spaceId);
    if (!space || space.state === 2) return;
    const tabs = await this.lib.tabsOf(spaceId);
    await this.lib.commit(async (w) => {
      const space = await w.get('spaces', spaceId); // the row as it is now, not as it was before the lock
      if (!space || space.state === 2) return;
      if (!space.isTemporary) { w.patch('spaces', space, { closedAt: now }); return; }
      if (!tabs.some((t) => isRealWebsite(t.url))) { w.patch('spaces', space, { state: 2 }); return; }
      const keys = tabs.map((t) => t.strictUrlKey);
      const bound = new Set([...this.bindings.values()].map((b) => b.spaceId));
      for (const other of await this.lib.all('spaces')) {
        if (other.id === spaceId || !other.isTemporary || other.state !== 0 || !other.closedAt || bound.has(other.id)) continue;
        if (sameMultiset(keys, (await this.lib.tabsOf(other.id)).map((t) => t.strictUrlKey))) {
          w.patch('spaces', other, { closedAt: now });
          w.patch('spaces', space, { state: 2 });
          return;
        }
      }
      w.patch('spaces', space, { closedAt: now, title: smartSessionTitle(tabs.map((t) => t.url)) });
    });
    await this.snapshot(spaceId, 'close-space', true);
  }

  // ------------------------------------------------------------------------------------------
  // Binding and classifying windows
  // ------------------------------------------------------------------------------------------

  async bind(windowId: number, spaceId: string, tabMap: Record<string, string> = {}, deferredTabIds: string[] = []): Promise<Binding> {
    const homeTabId = this.homeTabIds.get(windowId);
    const b: Binding = { windowId, spaceId, tabMap, deferredTabIds, ...(homeTabId !== undefined ? { homeTabId } : {}), updatedAt: this.now() };
    this.bindings.set(windowId, b);
    this.softClosed = this.softClosed.filter((x) => x.spaceId !== spaceId);
    this.unmanaged.delete(windowId);
    this.pendingClass.delete(windowId);
    this.engineWindows.delete(windowId);
    await this.lib.commit(async (w) => {
      const space = await w.get('spaces', spaceId);
      if (space) w.patch('spaces', space, { lastOpenedAt: this.now(), closedAt: undefined, ...(space.state === 1 ? { state: 0 as const } : {}) });
      this.persistRuntime(w);
    });
    return b;
  }

  /** A person opened a plain window. Pin the Home Tab now; decide what the window is a little later. */
  async onWindowCreated(win: Win): Promise<void> {
    await this.ready;
    if (win.id === undefined || win.type !== 'normal' || win.incognito) return;
    if (this.expectedWindowCreates > 0) {
      // A window the engine itself opened: it is bound by the code that opened it, never classified.
      this.expectedWindowCreates -= 1;
      if (!this.bindings.has(win.id)) this.engineWindows.add(win.id);
      return;
    }
    if (this.restoring) return this.noteStartupActivity();
    const windowId = win.id;
    this.pendingClass.set(windowId, this.now());
    await this.persistSession();
    if (!this.firstRunOffer || this.firstRunOffer.dismissed || this.bindings.size > 0) await this.ensureHomeTab(windowId);
    this.p.clock.setTimeout(() => this.spawn(this.classifyWindow(windowId, false)), NEW_WINDOW_CLASSIFY_FIRST_MS);
    this.p.clock.setTimeout(() => this.spawn(this.classifyWindow(windowId, true)), NEW_WINDOW_CLASSIFY_MS);
  }

  /**
   * Decides what an unbound window is: a reopened Space (Ctrl+Shift+T), or a new unnamed session.
   * `final` is the +4 s pass that may create the session; the +1 s pass only tries to re-bind.
   */
  classifyWindow(windowId: number, final: boolean): Promise<void> {
    return this.withWindow(windowId, async () => {
      if (this.bindings.has(windowId) || this.unmanaged.has(windowId) || this.engineWindows.has(windowId) || this.frozen()) return;
      const win = await this.getWindow(windowId);
      if (!win) {
        // The window closed before it was classified. If its close is still being held (a possible
        // quit) leave it to that; otherwise file it now from what was last seen.
        const held = ((await this.c.storage.session.get('shutdown')).shutdown as ShutdownState | undefined)?.windows.includes(windowId);
        if (!held) await this.finalizeWindowClosed(windowId);
        return;
      }
      if (!this.isManageable(win) || (win.tabs ?? []).some((t) => this.isVaultSentinel(t))) { this.pendingClass.delete(windowId); return; }
      const matched = await this.rebind([win], [], REBIND_POST_BOOT_COVERAGE);
      if (matched.size === 0) {
        if (!final) return;
        this.pendingClass.delete(windowId);
        await this.persistSession();
        const real = (win.tabs ?? []).filter((t) => !this.isFixture(t) && isRealWebsite(this.tabUrl(t)));
        if (real.length === 0) return; // an empty new-tab window is not tracked until it shows a real page
        const { result: space } = await this.lib.commit((w) => w.create('spaces', this.lib.spaceFields(this.now(), { title: smartSessionTitle(real.map((t) => this.tabUrl(t))), isTemporary: true })));
        await this.bind(windowId, space.id);
      }
      this.pendingClass.delete(windowId);
      await this.persistSession();
      await this.ensureHomeTab(windowId);
      // A reopened window may hold fewer pages than its Space had: those stay saved, as not loaded.
      await this.saveWindow(windowId, 'window-opened', true, { missingAsDeferred: true });
      await this.emit();
    });
  }

  // ------------------------------------------------------------------------------------------
  // Autosave: window -> Space
  // ------------------------------------------------------------------------------------------

  toLive(t: Tab): LiveTab {
    const gid = t.groupId !== undefined && t.groupId >= 0 ? this.groupMap.get(t.groupId) : undefined;
    const pair = t.splitViewId !== undefined && t.splitViewId >= 0 ? this.splitMap.get(t.splitViewId) : undefined;
    return { chromeId: t.id!, url: this.tabUrl(t), title: t.title ?? '', pinned: !!t.pinned, favIconUrl: t.favIconUrl, ...(gid ? { tabGroupId: gid } : {}), ...(pair ? { splitViewPairId: pair } : {}) };
  }

  scheduleSave(windowId: number): void {
    const prev = this.saveTimers.get(windowId);
    if (prev) this.p.clock.clearTimeout(prev);
    if (!prev) this.scheduleEmit(); // the UI shows "Saving" while a write is pending
    this.saveTimers.set(windowId, this.p.clock.setTimeout(() => {
      this.saveTimers.delete(windowId);
      this.spawn(this.saveWindow(windowId).then(
        () => { this.saveErrors.delete(windowId); this.afterSave(); return this.emit(); },
        (err) => {
          // Tell the UI the truth and try again (a few times; the next tab event tries again anyway).
          const tries = (this.saveErrors.get(windowId) ?? 0) + 1;
          this.saveErrors.set(windowId, tries);
          this.p.log('save failed', err);
          if (tries <= 5) this.scheduleSave(windowId);
          return this.emit();
        },
      ));
    }, SAVE_DEBOUNCE_MS));
  }

  /**
   * Merges changes that arrived from another device (through the Mac app's sync folder) into the
   * library, field by field. An open window is the source of truth for its Space, and the next
   * autosave removes any saved tab it does not see in the window; so, in the same commit, a tab
   * another device added to a Space that is bound here (to a window, or to one that just closed) is
   * marked "saved, not loaded" for that binding, and a tab another device removed is let go of.
   * No browser tab is ever opened or closed by this: a page that is on screen stays on screen.
   */
  async applyRemoteDelta(items: unknown[], opts: { syncBackendKey?: string; /** `<type>/<id>` of items the source holds in a form it should not keep (readable where it should be encrypted, or the reverse): they stay owed to it. */ owedBack?: ReadonlySet<string>; /** Run first inside the commit, under its lock: throwing drops the whole delta. */ guard?: () => void; /** Meta values (a sync cursor) written in the same transaction as the merge. Asked for inside the commit, under its lock, so they are built from what is current then. */ meta?: () => Record<string, unknown> } = {}): Promise<{ applied: number; libraryHlc: string; acceptedKeys: string[] }> {
    // Where the items came from. It decides the outbox marks (`pushedHlcByBackend`) below, and it
    // travels with the commit so the change is not sent back to its own source.
    const source = opts.syncBackendKey ?? NATIVE_BACKEND_KEY;
    let applied = 0;
    let detached = false;
    const acceptedKeys: string[] = [];
    const syncType = { spaceGroups: 'group', spaces: 'space', tabs: 'tab', tabGroups: 'tabGroup' } as const;
    await this.lib.commit(async (w) => {
      opts.guard?.();
      for (const [key, value] of Object.entries(opts.meta?.() ?? {})) w.setMeta(key, value);
      const touched: TabRecord[] = [];
      const readdressed = new Set<string>();
      for (const raw of items) {
        const parsed = fromSyncItem(raw);
        if (!parsed) continue; // damaged or encrypted: skipped, never written
        const { store, entity } = parsed;
        acceptedKeys.push(`${syncType[store]}/${entity.id}`);
        this.lib.hlc.receive(entity.hlc);
        const local = await w.get(store, entity.id);
        const merged = local ? mergeEntity(local as never, entity as never) : entity;
        const changed = !local || JSON.stringify(merged) !== JSON.stringify(local);
        // Outbox marks. A merge that changed anything here is news to every other destination, so
        // their marks go. The source keeps (or gets) its mark only when what it sent is exactly what
        // is stored now; when this side had something newer, the merged result is owed back to it.
        // The entity's own clock cannot tell: a merge can change a field and leave that clock as it was.
        const marks: Record<string, string> = { ...(local?.pushedHlcByBackend ?? {}) };
        if (changed) for (const key of Object.keys(marks)) if (key !== source) delete marks[key];
        if (source !== NATIVE_BACKEND_KEY) {
          if (!opts.owedBack?.has(`${syncType[store]}/${entity.id}`) && canonicalJson(stripLocalOnly(store, merged as never)) === canonicalJson(stripLocalOnly(store, entity as never))) marks[source] = merged.hlc;
          else delete marks[source];
        }
        const marksChanged = canonicalJson(marks) !== canonicalJson(local?.pushedHlcByBackend ?? {});
        if (!changed && !marksChanged) continue;
        const { pushedHlcByBackend: _marks, ...unmarked } = merged as typeof merged & { pushedHlcByBackend?: unknown };
        w.putRaw(store, { ...unmarked, ...(Object.keys(marks).length ? { pushedHlcByBackend: marks } : {}) } as never, (local ?? null) as never);
        if (!changed) continue; // only bookkeeping: nothing of the library moved
        applied += 1;
        if (store === 'tabs') {
          touched.push(merged as TabRecord);
          // The other device pointed this tab at another page. A page on screen here still shows the
          // old one: it is let go of (the next save keeps it as a tab of its own) and the saved tab
          // waits as "not loaded" with its new address, instead of being overwritten by the old page.
          // The whole address is compared, fragment included: on a hash-routed site that is another document.
          if (local && (local as TabRecord).url !== (merged as TabRecord).url) readdressed.add(entity.id);
        }
      }
      // The library's revision is what an approval is tied to. A merged field can be older than the
      // newest clock seen here, so receiving it alone may leave the revision where it was: every
      // accepted change moves it.
      if (applied) this.lib.hlc.tick();
      if (touched.length === 0) return;
      // A page resting in the Vault, a parked group or as a kept pin, whose tab now points elsewhere
      // or is no longer in its Space (removed or moved on the other device), is let go of as well:
      // switching back would otherwise bind it again and save the old page over the new address, or
      // close it for want of a saved tab. It is only marked here. It stays listed until it has been
      // moved into a window of its own (below), so the window it sits in never takes it for its own.
      const byId = new Map(touched.map((t) => [t.id, t]));
      for (const registry of [this.vaultTabs, this.parked]) for (const e of registry.values()) {
        const now = byId.get(e.tabId);
        if (now && (readdressed.has(e.tabId) || now.state !== 0 || now.spaceId !== e.spaceId)) { e.detached = true; detached = true; }
      }
      const holders: Array<{ spaceId: string; deferredTabIds: string[]; tabMap?: Record<string, string>; remoteAddressed?: string[] }> = [...this.bindings.values(), ...this.softClosed];
      for (const tab of touched) {
        for (const b of holders) {
          const here = tab.state === 0 && tab.spaceId === b.spaceId;
          if (b.tabMap && readdressed.has(tab.id)) {
            for (const [cid, rid] of Object.entries(b.tabMap)) if (rid === tab.id) delete b.tabMap[cid];
            if (tab.state === 0 && tab.spaceId === b.spaceId) b.remoteAddressed = [...new Set([...(b.remoteAddressed ?? []), tab.id])];
          }
          const loaded = b.tabMap ? Object.values(b.tabMap).includes(tab.id) : false;
          if (here) {
            if (!loaded && !b.deferredTabIds.includes(tab.id)) b.deferredTabIds = [...b.deferredTabIds, tab.id];
          } else {
            // Deleted, archived away or moved to another Space on the other device.
            b.deferredTabIds = b.deferredTabIds.filter((id) => id !== tab.id);
            if (b.tabMap) for (const [cid, rid] of Object.entries(b.tabMap)) if (rid === tab.id) delete b.tabMap[cid];
          }
        }
      }
      this.persistRuntime(w);
    }, { origin: 'sync', syncBackendKey: source });
    if (detached) await this.releaseDetached();
    if (applied) await this.emit();
    return { applied, libraryHlc: this.lib.libraryHlc(), acceptedKeys };
  }

  /**
   * Pages a change from another device let go of (see applyRemoteDelta) are moved, together, into a
   * window of their own, where they are tracked like any new window. Never closed: one may hold
   * unsaved work. Only once a page is out is it dropped from its registry.
   */
  async releaseDetached(): Promise<void> {
    const gone = [...this.vaultTabs, ...this.parked].filter(([, e]) => e.detached);
    if (gone.length === 0) return;
    let home: number | undefined;
    for (const [cid] of gone) {
      const t = await soft(() => this.c.tabs.get(cid));
      if (t) {
        const kept = this.parked.get(cid);
        if (kept && !kept.pin) await soft(() => this.c.tabs.ungroup(cid));
        if (home === undefined) {
          const win = await soft(() => this.c.windows.create({ tabId: cid, focused: false }));
          if (win?.id === undefined) continue; // still listed: tried again at the next sweep
          home = win.id;
        } else if (!(await soft(() => this.c.tabs.move(cid, { windowId: home!, index: -1 })))) continue;
      }
      this.vaultTabs.delete(cid);
      this.parked.delete(cid);
    }
    await this.persistRuntime();
  }

  /** Hook for work that follows a successful save (the first backup). */
  protected afterSave(): void { /* overridden */ }

  /** Learn the stable id for each Chrome tab group in the window (ids from Chrome are per-session). */
  private async syncGroups(spaceId: string, tabs: Tab[], w: Writer): Promise<void> {
    const gids = [...new Set(tabs.map((t) => t.groupId).filter((g): g is number => g !== undefined && g >= 0))];
    if (gids.length === 0) return;
    const records = await this.lib.tabGroupsOf(spaceId);
    const used = new Set(gids.map((g) => this.groupMap.get(g)).filter(Boolean));
    for (const gid of gids) {
      const g = await soft(() => this.c.tabGroups.get(gid));
      if (!g) continue;
      const fields = { title: g.title ?? '', color: g.color as TabGroupRecord['color'], collapsed: !!g.collapsed };
      let rec = records.find((r) => r.id === this.groupMap.get(gid)) ?? records.find((r) => !used.has(r.id) && r.title === fields.title && r.color === fields.color);
      rec = rec ? w.patch('tabGroups', rec, fields) : w.create('tabGroups', { id: ulid(this.now()), state: 0, spaceId, ...fields });
      used.add(rec.id);
      this.groupMap.set(gid, rec.id);
    }
    await this.persistSession();
  }

  /**
   * Learn the stable pair id for each Split View in the window. Chrome's own id lasts one session;
   * the pair id is saved on both tabs. A pair that both saved tabs already agree on keeps its id.
   */
  private async syncSplits(b: Binding, tabs: Tab[], records: TabRecord[]): Promise<void> {
    const views = new Map<number, Tab[]>();
    for (const t of tabs) if (t.splitViewId !== undefined && t.splitViewId >= 0) views.set(t.splitViewId, [...(views.get(t.splitViewId) ?? []), t]);
    if (views.size === 0) return;
    const byId = new Map(records.map((r) => [r.id, r]));
    let learned = false;
    for (const [viewId, members] of views) {
      if (this.splitMap.has(viewId)) continue;
      const saved = members.map((t) => byId.get(b.tabMap[t.id!] ?? '')?.splitViewPairId);
      const agreed = saved.length === 2 && saved[0] && saved[0] === saved[1] ? saved[0] : undefined;
      this.splitMap.set(viewId, agreed ?? ulid(this.now()));
      learned = true;
    }
    if (learned) await this.persistSession();
  }

  /**
   * Copies the window's tabs into its Space. Skipped while frozen or fenced, and abandoned if a
   * switch starts while it reads (the epoch check), so a half-switched window is never saved.
   */
  async saveWindow(windowId: number, reason = 'autosave', explicit = false, opts: { ignoreFence?: boolean; missingAsDeferred?: boolean; guard?: () => void } = {}): Promise<{ hlc: string } | undefined> {
    const b = this.bindings.get(windowId);
    if (!b || this.frozen() || (this.fences.has(windowId) && !opts.ignoreFence)) return undefined;
    const epoch = this.epochs.get(windowId) ?? 0;
    const win = await this.getWindow(windowId);
    if (!win) return undefined;
    const space = await this.lib.get('spaces', b.spaceId);
    if (!space || space.state === 2) { this.bindings.delete(windowId); this.unmanaged.add(windowId); await this.persistRuntime(); return undefined; }
    await this.rememberWindow(windowId, win.tabs ?? []);
    return this.applyTabs(b, win.tabs ?? [], reason, explicit, { epoch, missingAsDeferred: opts.missingAsDeferred, guard: opts.guard });
  }

  /**
   * Writes a tab list into the binding's Space. The Space and its saved tabs are read inside the
   * commit lock, so two writers never start from the same stale row. `guard` runs first, inside
   * that lock, and may throw to refuse the write. Resolves to the library clock as this write left
   * it (read before the lock is given up), or undefined when nothing was attempted.
   */
  protected async applyTabs(b: Binding, all: Tab[], reason: string, explicit: boolean, opts: { epoch?: number; missingAsDeferred?: boolean; guard?: () => void }): Promise<{ hlc: string } | undefined> {
    const tabs = all.filter((t) => !this.isFixture(t, b.spaceId) && !isNewTabUrl(this.tabUrl(t)));
    let wrote = false;
    let hlc: string | undefined;
    await this.lib.commit(async (w) => {
      opts.guard?.();
      hlc = this.lib.libraryHlc();
      if (opts.epoch !== undefined && (this.epochs.get(b.windowId) ?? 0) !== opts.epoch) return; // a switch began
      const space = await w.get('spaces', b.spaceId);
      if (!space || space.state === 2) return;
      const records = await this.lib.tabsOf(b.spaceId);
      await this.syncGroups(b.spaceId, tabs, w);
      await this.syncSplits(b, tabs, records);
      const live = tabs.map((t) => this.toLive(t));
      // A tab whose address came from another device and that is not loaded yet takes no part in the
      // matching: it stays as saved, and the page that used to show it is saved as a tab of its own.
      const loadedIds = new Set(Object.values(b.tabMap));
      const apart = new Set((b.remoteAddressed ?? []).filter((id) => !loadedIds.has(id)));
      b.remoteAddressed = apart.size ? [...apart] : undefined;
      const plan = planReconcile(live, records.filter((r) => !apart.has(r.id)), b.tabMap, new Set(b.deferredTabIds));
      // After a restart, pages that did not come back are kept as not loaded, never dropped.
      if (opts.missingAsDeferred && plan.removed.length) { b.deferredTabIds = [...new Set([...b.deferredTabIds, ...plan.removed])]; plan.removed = []; }
      // Tab-loss guard. Tabs seen closing are removed; tabs that vanished unseen are held back
      // when they amount to 30% of the loaded tabs (or more than 20), until the person decides.
      const seenClosing = this.explained.get(b.windowId);
      const cidOf = new Map(Object.entries(b.tabMap).map(([cid, rid]) => [rid, Number(cid)]));
      const wasHeld = new Set(b.heldRemovals ?? []);
      const unexplained = plan.removed.filter((id) => wasHeld.has(id) || !seenClosing?.has(cidOf.get(id) ?? -1));
      if (!b.heldRemovals && isMassShrink(plan.loadedBefore, unexplained.length)) b.shrink = { from: plan.loadedBefore, to: live.length };
      if (b.shrink && unexplained.length === 0) { b.shrink = undefined; b.heldRemovals = undefined; } // the tabs came back on their own
      if (b.shrink) b.heldRemovals = unexplained;
      const held = new Set(b.heldRemovals ?? []);
      const remove = plan.removed.filter((id) => !held.has(id));
      this.explained.delete(b.windowId);
      const byId = new Map(records.map((r) => [r.id, r]));
      const pinnedScope = this.settings.pinScope;
      const tabMap: Record<string, string> = {};
      const liveOrder: string[] = [];
      for (const { live: t, recordId } of plan.pairs) {
        // An address too long to store is not cut short (that would save a different page): the tab
        // keeps the last address that fits, and a new tab with such an address is not saved.
        const fits = t.url.length <= MAX_URL_LENGTH;
        if (!fits && !recordId) continue;
        const title = redactShareKey(t.title).slice(0, 2048);
        const place = { pinned: t.pinned, tabGroupId: t.tabGroupId, splitViewPairId: t.splitViewPairId };
        const fields = fits ? { url: t.url, strictUrlKey: strictUrlKey(t.url), looseUrlKey: looseUrlKey(t.url), title, ...place } : place;
        const rec = recordId
          ? w.patch('tabs', byId.get(recordId)!, { ...fields, ...(t.favIconUrl && !t.favIconUrl.startsWith('data:') && t.favIconUrl.length < 2048 ? { favIconUrl: t.favIconUrl } : {}) })
          : w.create('tabs', this.lib.tabFields(this.now(), b.spaceId, { url: t.url, title, pinned: t.pinned, tabGroupId: t.tabGroupId, splitViewPairId: t.splitViewPairId, order: 0, pinnedScope, favIconUrl: t.favIconUrl }));
        tabMap[t.chromeId] = rec.id;
        liveOrder.push(rec.id);
      }
      for (const id of remove) w.patch('tabs', byId.get(id)!, { state: 2 });
      const loadedNow = new Set(liveOrder);
      b.deferredTabIds = b.deferredTabIds.filter((id) => byId.has(id) && !loadedNow.has(id));
      const keep = new Set([...b.deferredTabIds, ...(b.heldRemovals ?? [])]);
      const order = mergeOrder(liveOrder, records.map((r) => r.id), keep);
      for (let i = 0; i < order.length; i++) {
        const rec = await w.get('tabs', order[i]!);
        if (rec && rec.order !== i) w.patch('tabs', rec, { order: i });
      }
      const active = all.find((t) => t.active);
      const activeId = active?.id !== undefined ? tabMap[active.id] : undefined;
      w.patch('spaces', space, {
        ...(activeId ? { activeTabId: activeId } : {}),
        ...(space.isTemporary && live.length ? { title: smartSessionTitle(live.map((t) => t.url)) } : {}),
      });
      b.tabMap = tabMap;
      b.updatedAt = this.now();
      if (this.bindings.get(b.windowId) === b) this.persistRuntime(w);
      wrote = true;
      hlc = this.lib.libraryHlc();
    });
    if (wrote) await this.snapshot(b.spaceId, b.shrink ? 'mass-shrink-guard' : reason, explicit || !!b.shrink);
    return hlc === undefined ? undefined : { hlc };
  }

  /** Records the Space as it is now: its tabs, the tab groups they use, and which tab was active. */
  async snapshot(spaceId: string, reason: string, explicit = false): Promise<void> {
    const records = await this.lib.tabsOf(spaceId);
    const tabs: SnapshotTab[] = records.map((t) => ({ id: t.id, url: t.url, title: t.title, pinned: t.pinned, ...(t.tabGroupId ? { tabGroupId: t.tabGroupId } : {}), ...(t.splitViewPairId ? { splitViewPairId: t.splitViewPairId } : {}), ...(t.importedFrom ? { importedFrom: t.importedFrom } : {}) }));
    const used = new Set(records.map((t) => t.tabGroupId).filter(Boolean));
    const tabGroups: SnapshotTabGroup[] = (await this.lib.tabGroupsOf(spaceId)).filter((g) => used.has(g.id)).map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed }));
    const activeTabId = (await this.lib.get('spaces', spaceId))?.activeTabId ?? null;
    await this.snaps.record(spaceId, { tabs, tabGroups, activeTabId }, reason, this.now(), explicit);
  }

  // ------------------------------------------------------------------------------------------
  // Home Tab guard and host mode
  // ------------------------------------------------------------------------------------------

  /** Exactly one pinned Home Tab at the far left of a managed window (Home Tab mode only). */
  async ensureHomeTab(windowId: number): Promise<void> {
    if (this.settings.hostMode !== 'homeTab' || this.unmanaged.has(windowId) || windowId === this.vaultWindowId) return;
    const tabs = (await soft(() => this.c.tabs.query({ windowId }))) ?? [];
    if (tabs.length === 0) return;
    const homes = tabs.filter((t) => this.isHome(t)).sort((a, b) => a.id! - b.id!);
    const keep = homes[0];
    if (!keep) {
      const t = await soft(() => this.c.tabs.create({ windowId, url: this.homeUrl, pinned: true, index: 0, active: false }));
      if (t?.id !== undefined) await this.noteHomeTab(windowId, t.id);
      return;
    }
    await this.noteHomeTab(windowId, keep.id!);
    // Some Chromium forks share or resurrect pinned tabs: unpin extras before closing them.
    for (const extra of homes.slice(1)) { await soft(() => this.c.tabs.update(extra.id!, { pinned: false })); await soft(() => this.c.tabs.remove(extra.id!)); }
    if (!keep.pinned) await soft(() => this.c.tabs.update(keep.id!, { pinned: true }));
    if (keep.index !== 0) await soft(() => this.c.tabs.move(keep.id!, { index: 0 }));
    if (keep.discarded || (keep as Tab & { frozen?: boolean }).frozen || keep.status === 'unloaded') await soft(() => this.c.tabs.reload(keep.id!));
  }

  /** Remembers a window's Home Tab, on the binding too, where it survives a worker or extension restart. */
  private async noteHomeTab(windowId: number, tabId: number): Promise<void> {
    this.homeTabIds.set(windowId, tabId);
    const b = this.bindings.get(windowId);
    if (!b || b.homeTabId === tabId) return;
    b.homeTabId = tabId;
    await this.persistRuntime();
  }

  /** The person closed the Home Tab: put it back, but give up after two tries in ten seconds. */
  private async repinHomeTab(windowId: number): Promise<void> {
    const now = this.now();
    this.homeRepins = this.homeRepins.filter((t) => now - t < HOME_TAB_REPIN_WINDOW_MS);
    if (this.homeRepins.length >= HOME_TAB_REPIN_MAX) return;
    this.homeRepins.push(now);
    await this.ensureHomeTab(windowId);
  }

  private async removeHomeTabs(): Promise<void> {
    for (const w of await this.normalWindows(true)) {
      const homes = (w.tabs ?? []).filter((t) => this.isHome(t));
      if (homes.length === 0 || this.unmanaged.has(w.id!)) continue;
      await this.withWindow(w.id!, async () => {
        if ((w.tabs ?? []).length === homes.length) await soft(() => this.c.tabs.create({ windowId: w.id, active: true }));
        for (const h of homes) { await soft(() => this.c.tabs.update(h.id!, { pinned: false })); await soft(() => this.c.tabs.remove(h.id!)); }
      });
      this.homeTabIds.delete(w.id!);
    }
  }

  /**
   * Home Tab mode keeps the side panel disabled, so the synchronous sidePanel.open() a shortcut
   * makes is a harmless no-op there; Side Panel mode lets the toolbar button open the panel.
   */
  async applyHostMode(changed = false): Promise<void> {
    const side = this.settings.hostMode === 'sidePanel';
    await soft(() => this.c.sidePanel.setOptions({ enabled: side, path: 'sidepanel.html' }));
    await soft(() => this.c.sidePanel.setPanelBehavior({ openPanelOnActionClick: side }));
    if (!changed) return;
    if (side) await this.removeHomeTabs();
    else for (const b of this.bindings.values()) await this.ensureHomeTab(b.windowId);
  }

  // ------------------------------------------------------------------------------------------
  // Browser events
  // ------------------------------------------------------------------------------------------

  private async onTabEvent(windowId: number | undefined): Promise<void> {
    if (windowId === undefined) return;
    if (windowId === this.vaultWindowId) return this.sweepVaultStrays();
    await this.checkDeadlines();
    // Remember what the window holds now. If it closes before the next save, this is what is saved.
    // Not while a switch is rearranging it (the list would mix two Spaces), and not while windows
    // are closing or restoring (a half-torn-down window must not replace the last good list).
    if ((this.bindings.has(windowId) || this.pendingClass.has(windowId)) && !this.fences.has(windowId) && !this.frozen()) {
      const tabs = await soft(() => this.c.tabs.query({ windowId }));
      if (tabs?.length && !this.fences.has(windowId) && !this.frozen()) await this.rememberWindow(windowId, tabs);
    }
    if (this.restoring) return this.noteStartupActivity();
    if (this.frozen()) return;
    if (this.bindings.has(windowId)) return this.scheduleSave(windowId);
    if (!this.pendingClass.has(windowId) && !this.unmanaged.has(windowId) && !this.engineWindows.has(windowId)) await this.classifyWindow(windowId, true);
  }

  /**
   * A tab that rests in the Vault, a parked group or as a kept pin can still navigate. Its saved
   * tab follows it, so closing or evicting it later never loses the page it last showed.
   * Returns true when the tab's current page is safely saved.
   */
  async syncBackgroundTab(chromeTabId: number, known?: Tab, entry?: { tabId: string }): Promise<boolean> {
    // `entry` names the saved tab for a tab that is in no registry yet (one about to be closed out of its window).
    const e = entry ?? this.vaultTabs.get(chromeTabId) ?? this.parked.get(chromeTabId);
    // A page let go of no longer speaks for its saved tab: that tab's address came from another device.
    if (!e || (e as VaultEntry).detached) return false;
    const t = known ?? (await soft(() => this.c.tabs.get(chromeTabId)));
    const rec = await this.lib.get('tabs', e.tabId);
    if (!t || !rec || rec.state !== 0) return false;
    const url = this.tabUrl(t);
    if (url === rec.url || isNewTabUrl(url)) return true;
    if (url.length > MAX_URL_LENGTH) return false;
    let saved = false;
    await this.lib.commit(async (w) => {
      const cur = await w.get('tabs', rec.id);
      // While this waited for its turn, another device may have set the tab's address (the page is
      // then let go of) or removed the tab: the page's old address must not be written over that.
      // A listed page is told by its mark; a page named by the caller (`entry`) has none, so its tab's
      // address is compared. (Comparing it for listed pages too would drop the second of two quick navigations.)
      if (!cur || cur.state !== 0 || (e as VaultEntry).detached || (entry && cur.url !== rec.url)) return;
      w.patch('tabs', cur, { url, strictUrlKey: strictUrlKey(url), looseUrlKey: looseUrlKey(url), title: redactShareKey(t.title ?? cur.title).slice(0, 2048) });
      saved = true;
    });
    return saved;
  }

  /** The Home Tab guard looks at the live tabs, so it works the same after a worker restart. */
  private async guardHomeTab(windowId: number, removed: boolean): Promise<void> {
    if (this.settings.hostMode !== 'homeTab' || !this.bindings.has(windowId) || this.fences.has(windowId) || this.frozen()) return;
    const homes = ((await soft(() => this.c.tabs.query({ windowId }))) ?? []).filter((t) => this.isHome(t));
    if (homes.length === 0 && removed) await this.repinHomeTab(windowId);
    else if (homes.length > 1 || (homes[0] && (!homes[0].pinned || homes[0].index !== 0))) await this.ensureHomeTab(windowId);
  }

  async onTabCreated(tab: Tab): Promise<void> {
    await this.ready;
    if (this.isHome(tab)) await this.guardHomeTab(tab.windowId, false);
    await this.onTabEvent(tab.windowId);
  }

  async onTabUpdated(tabId: number, change: { url?: string; title?: string; pinned?: boolean; status?: string; audible?: boolean; discarded?: boolean; groupId?: number; splitViewId?: number; mutedInfo?: unknown }, tab: Tab): Promise<void> {
    await this.ready;
    if (this.isHome(tab)) { if (change.pinned === false || change.url !== undefined) await this.guardHomeTab(tab.windowId, false); return; }
    if (change.url !== undefined && tabId === (this.homeTabIds.get(tab.windowId) ?? this.bindings.get(tab.windowId)?.homeTabId)) {
      // The person took the Home Tab itself to a website. The page stays (the save below keeps it)
      // and the window gets its Home Tab back, as if the Home Tab had been closed.
      this.homeTabIds.delete(tab.windowId);
      await this.guardHomeTab(tab.windowId, true);
    }
    if (change.url !== undefined && !this.restoring) await this.syncBackgroundTab(tabId, tab);
    if (change.audible !== undefined || change.mutedInfo !== undefined || change.discarded !== undefined) this.scheduleEmit();
    if (change.url !== undefined || change.title !== undefined || change.pinned !== undefined || change.groupId !== undefined || change.splitViewId !== undefined || change.status === 'complete') await this.onTabEvent(tab.windowId);
  }

  async onTabRemoved(tabId: number, info: { windowId: number; isWindowClosing: boolean }): Promise<void> {
    await this.ready;
    // When the Vault window itself is closing, its registry is kept until onWindowRemoved: it records
    // which pages the Vault held, which a restart needs to tell them from pages opened there by hand.
    const vaultClosing = info.isWindowClosing && info.windowId === this.vaultWindowId;
    const inVault = !vaultClosing && this.vaultTabs.delete(tabId);
    const wasParked = this.parked.delete(tabId);
    if (inVault || wasParked) { await this.persistRuntime(); this.scheduleEmit(); }
    if (info.windowId === this.vaultWindowId) return;
    if (info.isWindowClosing) {
      if (this.expectedWindowCloses.has(info.windowId)) return;
      if (this.restoring) return this.noteStartupActivity();
      if (this.bindings.has(info.windowId) || this.pendingClass.has(info.windowId) || this.unmanaged.has(info.windowId)) await this.beginShutdownFreeze(info.windowId);
      return;
    }
    this.explain(info.windowId, tabId);
    await this.guardHomeTab(info.windowId, true);
    await this.onTabEvent(info.windowId);
  }

  private explain(windowId: number, tabId: number): void {
    const set = this.explained.get(windowId) ?? new Set<number>();
    set.add(tabId);
    this.explained.set(windowId, set);
  }

  async onTabMoved(_tabId: number, info: { windowId: number }): Promise<void> { await this.ready; await this.guardHomeTab(info.windowId, false); await this.onTabEvent(info.windowId); }
  async onTabDetached(tabId: number, info: { oldWindowId: number }): Promise<void> { await this.ready; this.explain(info.oldWindowId, tabId); await this.onTabEvent(info.oldWindowId); }

  /** A tab dragged between two Space windows keeps its saved identity instead of delete + create. */
  async onTabAttached(tabId: number, info: { newWindowId: number }): Promise<void> {
    await this.ready;
    const to = this.bindings.get(info.newWindowId);
    const from = [...this.bindings.values()].find((b) => b.tabMap[tabId] !== undefined && b.windowId !== info.newWindowId);
    if (to && from && !this.fences.has(to.windowId) && !this.fences.has(from.windowId) && !this.frozen()) {
      const rid = from.tabMap[tabId]!;
      delete from.tabMap[tabId];
      to.tabMap[tabId] = rid;
      await this.lib.commit(async (w) => { const rec = await w.get('tabs', rid); if (rec) w.patch('tabs', rec, { spaceId: to.spaceId }); this.persistRuntime(w); });
    }
    await this.guardHomeTab(info.newWindowId, false);
    await this.onTabEvent(info.newWindowId);
  }

  async onTabActivated(info: { tabId: number; windowId: number }): Promise<void> {
    await this.ready;
    const tab = await soft(() => this.c.tabs.get(info.tabId));
    // Nothing about an incognito, popup or app window is recorded, not even a title.
    if (!tab || tab.incognito || !this.isManageable(await soft(() => this.c.windows.get(info.windowId)))) return;
    if (this.isHome(tab)) {
      if (tab.discarded || (tab as Tab & { frozen?: boolean }).frozen) await soft(() => this.c.tabs.reload(tab.id!));
    } else if (!this.isFixture(tab) && info.windowId !== this.vaultWindowId) {
      // Remember the last real page per window: shortcuts act on it, never on the Home Tab.
      const title = redactShareKey(tab.title ?? '').slice(0, 300);
      this.lastActive[info.windowId] = { chromeTabId: info.tabId, title };
      const owner = this.ownerOf(info.tabId);
      this.recent = [{ chromeTabId: info.tabId, windowId: info.windowId, title, ...(owner ? { spaceId: owner.spaceId, tabId: owner.tabId } : {}) }, ...this.recent.filter((r) => r.chromeTabId !== info.tabId)].slice(0, 8);
      await this.persistSession();
    }
    this.scheduleEmit();
  }

  /** Prerender and instant navigation swap a tab for a new id: re-key every registry at once. */
  async onTabReplaced(addedTabId: number, removedTabId: number): Promise<void> {
    await this.ready;
    for (const b of this.bindings.values()) {
      if (b.tabMap[removedTabId] !== undefined) { b.tabMap[addedTabId] = b.tabMap[removedTabId]!; delete b.tabMap[removedTabId]; }
      if (b.homeTabId === removedTabId) b.homeTabId = addedTabId;
    }
    const move = <V>(m: Map<number, V>) => { const v = m.get(removedTabId); if (v !== undefined) { m.delete(removedTabId); m.set(addedTabId, v); } };
    move(this.vaultTabs);
    move(this.parked);
    for (const [windowId, id] of this.homeTabIds) if (id === removedTabId) this.homeTabIds.set(windowId, addedTabId);
    for (const v of Object.values(this.lastActive)) if (v.chromeTabId === removedTabId) v.chromeTabId = addedTabId;
    for (const r of this.recent) if (r.chromeTabId === removedTabId) r.chromeTabId = addedTabId;
    // An unfinished switch names tabs by id in its log: those follow the swap too.
    const swap = (ids?: number[]) => ids?.map((id) => (id === removedTabId ? addedTabId : id));
    for (const row of await this.lib.db.getAll('wal')) {
      if (row.status === 'pending' && [...(row.createdTabIds ?? []), ...(row.movedInTabIds ?? [])].includes(removedTabId)) await this.lib.db.put('wal', { ...row, createdTabIds: swap(row.createdTabIds), movedInTabIds: swap(row.movedInTabIds) });
    }
    await this.persistRuntime();
    await this.persistSession();
  }

  async onWindowRemoved(windowId: number): Promise<void> {
    await this.ready;
    if (windowId === this.vaultWindowId) {
      // Closing the Vault loses nothing: its Spaces are whole in IndexedDB and reopen from there.
      const spaces = new Set([...this.vaultTabs.values()].map((e) => e.spaceId));
      // Remember which pages it held. If this close was part of a quit, session restore will bring
      // the window back, and exactly those pages may be closed again then.
      const keys: string[] = [];
      for (const e of this.vaultTabs.values()) { const r = await this.lib.get('tabs', e.tabId); if (r?.state === 0) keys.push(r.strictUrlKey); }
      await this.lib.setMeta('closedVaultKeys', keys);
      this.vaultWindowId = null; this.vaultTabs.clear(); this.vaultLru = [];
      for (const id of spaces) await this.markSpaceClosed(id);
      await this.persistRuntime();
      return this.emit();
    }
    if (this.expectedWindowCloses.delete(windowId)) return;
    if (this.restoring) return this.noteStartupActivity();
    // A window Tabla was not tracking (an empty new-tab window) can be the last one too.
    if (!this.bindings.has(windowId) && !this.pendingClass.has(windowId) && !this.unmanaged.has(windowId)) return this.closeVaultWithLastWindow();
    await this.beginShutdownFreeze(windowId);
  }

  /** Switching to another window makes its active tab the current one for "previous tab". */
  async onWindowFocusChanged(windowId: number): Promise<void> {
    await this.ready;
    if (windowId < 0 || windowId === this.vaultWindowId) return;
    const [tab] = (await soft(() => this.c.tabs.query({ windowId, active: true }))) ?? [];
    if (tab?.id !== undefined) await this.onTabActivated({ tabId: tab.id, windowId });
  }

  async onTabGroupUpdated(group: { windowId: number }): Promise<void> { await this.ready; await this.onTabEvent(group.windowId); }

  async onAlarm(alarm: { name: string }): Promise<void> {
    await this.ready;
    if (alarm.name === ALARM.startupDeadline && this.restoring) await this.checkStartup();
    if (alarm.name === ALARM.shutdownDeadline) await this.checkShutdown(true);
    if (alarm.name === ALARM.prune) { await this.lib.pruneUndo(); await this.lib.pruneWal(); }
    if (alarm.name === ALARM.softClose) await this.pruneSoftClosed();
  }

  /** Text shown wherever the product names itself. */
  static readonly brand = BRAND;
}
export type { Space, TabRecord };
