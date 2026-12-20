// Deterministic in-memory stand-in for the Chrome extension APIs the engine uses. Events are
// awaited in order, so a test can `await fx.userOpenTab(...)` and then assert. The `user*` and
// `restart`/`reloadExtension` helpers replay what the browser does on its own.
import type { Clock, LockApi, Platform } from '../../src/platform';

type Listener = (...args: any[]) => unknown;
class Ev {
  listeners: Listener[] = [];
  addListener = (fn: Listener) => void this.listeners.push(fn);
  removeListener = (fn: Listener) => void (this.listeners = this.listeners.filter((l) => l !== fn));
  hasListener = (fn: Listener) => this.listeners.includes(fn);
  async emit(...args: unknown[]) {
    for (const l of [...this.listeners]) await l(...args);
  }
  /** Delivers a runtime message the way the browser does, with its sender, and resolves with what each listener answered. */
  emitWithResponse(message: unknown, sender: unknown): Promise<unknown[]> {
    return Promise.all(this.listeners.map((l) => new Promise<unknown>((resolve) => { if (l(message, sender, resolve) !== true) resolve(undefined); })));
  }
}

export interface FakeTab {
  id: number; windowId: number; index: number; url: string; pendingUrl?: string; title: string; pinned: boolean; active: boolean;
  audible: boolean; discarded: boolean; frozen: boolean; groupId: number; status: 'loading' | 'complete' | 'unloaded'; incognito: boolean;
  mutedInfo: { muted: boolean }; autoDiscardable: boolean; favIconUrl?: string; splitViewId: number;
}
interface FakeWindow { id: number; type: 'normal' | 'popup'; incognito: boolean; focused: boolean; state: string; tabs: FakeTab[] }
interface FakeGroup { id: number; windowId: number; title: string; color: string; collapsed: boolean }

export class FakeClock implements Clock {
  t = 1_766_000_000_000;
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 1;
  now = () => this.t;
  /** Sleeps resolve at once and move virtual time forward, so tests never wait on wall time. */
  sleep = async (ms: number) => { this.t += ms; await Promise.resolve(); };
  setTimeout = (fn: () => void, ms: number) => { const id = this.nextId++; this.timers.push({ at: this.t + ms, fn, id }); return id; };
  clearTimeout = (h: unknown) => { this.timers = this.timers.filter((x) => x.id !== h); };
  clearAll() { this.timers = []; }
  /** Fire timers due within `ms`, oldest first. Returns after their sync part; callers flush async work. */
  due(ms: number): Array<() => void> {
    const until = this.t + ms;
    const due = this.timers.filter((x) => x.at <= until).sort((a, b) => a.at - b.at);
    this.timers = this.timers.filter((x) => x.at > until);
    this.t = until;
    return due.map((d) => d.fn);
  }
}

/** Promise-chain locks: same ordering guarantees as Web Locks for exclusive requests. */
export class FakeLocks implements LockApi {
  private tails = new Map<string, Promise<unknown>>();
  held = new Set<string>();
  log: string[] = [];
  request<T>(name: string, cb: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(name) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      this.held.add(name);
      this.log.push(name);
      try { return await cb(); } finally { this.held.delete(name); }
    });
    this.tails.set(name, run);
    return run;
  }
}

export class FakeChrome {
  readonly extId = 'fakeextensionidfakeextensionidfa';
  readonly clock = new FakeClock();
  locks = new FakeLocks();
  windows = new Map<number, FakeWindow>();
  groups = new Map<number, FakeGroup>();
  session: Record<string, unknown> = {};
  local: Record<string, unknown> = {};
  alarmsMap = new Map<string, { name: string; scheduledTime: number; periodInMinutes?: number }>();
  downloadsLog: Array<{ id: number; url: string; filename: string; state: string; body?: string }> = [];
  blobs = new Map<string, string>();
  calls: Array<{ method: string; args: unknown[] }> = [];
  uninstallUrl = '';
  sidePanelEnabled = true;
  /** Set to make every new download end as `interrupted` (simulates "Ask where to save"). */
  interruptDownloads: string | false = false;
  shuttingDown = false;
  /** When true, tests finish downloads themselves with completeDownload(). */
  manualDownloads = false;
  /** What runtime.getPlatformInfo reports. On anything but a Mac the browser exits with its last window. */
  os: 'mac' | 'win' | 'linux' = 'mac';
  /** Download ids whose file removeFile cannot delete (the file is locked, or the entry is gone). */
  unremovable = new Set<number>();
  /** Download ids whose file is no longer on disk. */
  missingFiles = new Set<number>();
  /** Stands in for the Mac app's Native Messaging host. Unset, the host is "not installed". */
  nativeHost: (() => import('../../src/bridge/client').NativePort) | undefined;
  /** Origin patterns (`https://host/*`) the person has granted. */
  grantedOrigins = new Set<string>();
  /** Answers network requests. Unset, every request fails as if offline. */
  fetchHandler: ((url: string, init?: RequestInit) => Response | Promise<Response>) | undefined;
  fetchLog: Array<{ url: string; init?: RequestInit }> = [];
  /** Stands in for the browser's OAuth window: answers with the address the sign-in ended on, or nothing when it failed. */
  authFlow: ((url: string, interactive: boolean) => string | undefined) | undefined;
  /** The self-hosted share pages the content script is registered for right now. */
  shareBridgeMatches: string[] = [];
  logs: unknown[][] = [];
  private failures: Array<{ method: string; error: string; times: number; match?: (args: unknown[]) => boolean }> = [];
  private ids = { tab: 100, window: 1, group: 500, download: 1, split: 900 };
  private pendingPromises: Promise<unknown>[] = [];

  ev = {
    startup: new Ev(), installed: new Ev(), connect: new Ev(), message: new Ev(),
    tabCreated: new Ev(), tabUpdated: new Ev(), tabRemoved: new Ev(), tabMoved: new Ev(), tabAttached: new Ev(), tabDetached: new Ev(), tabActivated: new Ev(), tabReplaced: new Ev(),
    winCreated: new Ev(), winRemoved: new Ev(), winFocus: new Ev(), groupUpdated: new Ev(), groupCreated: new Ev(), groupRemoved: new Ev(),
    alarm: new Ev(), command: new Ev(), actionClicked: new Ev(), downloadChanged: new Ev(), permissionsRemoved: new Ev(),
  };

  // ---- test controls ----

  failNext(method: string, error: string, times = 1, match?: (args: unknown[]) => boolean) {
    this.failures.push({ method, error, times, match });
  }
  private guard(method: string, args: unknown[]) {
    this.calls.push({ method, args });
    if (this.shuttingDown && /^(tabs|windows|tabGroups)\.(create|move|remove|update|group)/.test(method)) throw new Error('The browser is shutting down.');
    const f = this.failures.find((x) => x.method === method && x.times > 0 && (!x.match || x.match(args)));
    if (f) { f.times -= 1; throw new Error(f.error); }
  }
  /** Extra "is anything still running?" checks (the engine's background work). */
  idleHooks: Array<() => Promise<void>> = [];
  /** Lets every in-flight handler and background task finish. */
  async settle() {
    for (let i = 0; i < 200; i++) {
      const p = this.pendingPromises;
      this.pendingPromises = [];
      await Promise.all(p);
      for (const hook of this.idleHooks) await hook();
      await new Promise((r) => setImmediate(r));
      if (this.pendingPromises.length === 0 && p.length === 0) break;
    }
  }
  private fire(ev: Ev, ...args: unknown[]) {
    const p = ev.emit(...args);
    this.pendingPromises.push(p);
    return p;
  }
  /** Advance virtual time: fires due timers and alarms, then waits for their handlers. */
  async advance(ms: number) {
    for (const fn of this.clock.due(ms)) fn();
    for (const a of [...this.alarmsMap.values()]) {
      if (a.scheduledTime <= this.clock.t) {
        if (a.periodInMinutes) a.scheduledTime += a.periodInMinutes * 60_000; else this.alarmsMap.delete(a.name);
        await this.fire(this.ev.alarm, { name: a.name, scheduledTime: a.scheduledTime });
      }
    }
    await this.settle();
  }

  allTabs(): FakeTab[] { return [...this.windows.values()].flatMap((w) => w.tabs); }
  tab(id: number): FakeTab | undefined { return this.allTabs().find((t) => t.id === id); }
  urls(windowId: number): string[] { return (this.windows.get(windowId)?.tabs ?? []).map((t) => t.url); }
  private reindex(w: FakeWindow) {
    // Chrome keeps pinned tabs at the front.
    w.tabs = [...w.tabs.filter((t) => t.pinned), ...w.tabs.filter((t) => !t.pinned)];
    w.tabs.forEach((t, i) => { t.index = i; t.windowId = w.id; });
    if (w.tabs.length && !w.tabs.some((t) => t.active)) w.tabs[w.tabs.length - 1]!.active = true;
  }
  private mkTab(w: FakeWindow, p: Partial<FakeTab> & { url?: string }): FakeTab {
    const url = p.url ?? 'chrome://newtab/';
    const t: FakeTab = { id: this.ids.tab++, windowId: w.id, index: 0, url, title: p.title ?? url, pinned: !!p.pinned, active: !!p.active, audible: !!p.audible, discarded: !!p.discarded, frozen: false, groupId: -1, status: 'complete', incognito: w.incognito, mutedInfo: { muted: false }, autoDiscardable: true, splitViewId: -1 };
    const at = p.index ?? w.tabs.length;
    w.tabs.splice(Math.min(at, w.tabs.length), 0, t);
    if (t.active) for (const o of w.tabs) if (o !== t) o.active = false;
    this.reindex(w);
    return t;
  }
  private dropWindowIfEmpty(w: FakeWindow) {
    if (w.tabs.length === 0 && this.windows.has(w.id)) {
      this.windows.delete(w.id);
      return this.fire(this.ev.winRemoved, w.id);
    }
    return Promise.resolve();
  }

  async userOpenWindow(urls: string[], opts: { type?: 'normal' | 'popup'; incognito?: boolean; pinned?: boolean[] } = {}): Promise<number> {
    const w: FakeWindow = { id: this.ids.window++, type: opts.type ?? 'normal', incognito: !!opts.incognito, focused: true, state: 'normal', tabs: [] };
    for (const o of this.windows.values()) o.focused = false;
    this.windows.set(w.id, w);
    const tabs = (urls.length ? urls : ['chrome://newtab/']).map((url, i) => this.mkTab(w, { url, pinned: opts.pinned?.[i], active: i === 0 }));
    await this.fire(this.ev.winCreated, { id: w.id, type: w.type, incognito: w.incognito, focused: true });
    for (const t of tabs) await this.fire(this.ev.tabCreated, { ...t });
    return w.id;
  }
  async userOpenTab(windowId: number, url: string, p: Partial<FakeTab> = {}): Promise<number> {
    const t = this.mkTab(this.windows.get(windowId)!, { ...p, url, active: p.active ?? true });
    await this.fire(this.ev.tabCreated, { ...t });
    await this.fire(this.ev.tabUpdated, t.id, { status: 'complete', url }, { ...t });
    return t.id;
  }
  async userNavigate(tabId: number, url: string) {
    const t = this.tab(tabId)!;
    t.url = url; t.title = url;
    await this.fire(this.ev.tabUpdated, tabId, { url, status: 'complete' }, { ...t });
  }
  async userCloseTab(tabId: number) {
    const t = this.tab(tabId)!;
    const w = this.windows.get(t.windowId)!;
    w.tabs = w.tabs.filter((x) => x !== t);
    this.reindex(w);
    const closing = w.tabs.length === 0;
    await this.fire(this.ev.tabRemoved, tabId, { windowId: w.id, isWindowClosing: closing });
    await this.dropWindowIfEmpty(w);
  }
  async userCloseWindow(windowId: number) {
    const w = this.windows.get(windowId)!;
    const tabs = w.tabs;
    w.tabs = [];
    this.windows.delete(windowId);
    for (const t of tabs) await this.fire(this.ev.tabRemoved, t.id, { windowId, isWindowClosing: true });
    await this.fire(this.ev.winRemoved, windowId);
  }
  /** Drag a tab out of its window into a new one. */
  async userDragOut(tabId: number): Promise<number> {
    const t = this.tab(tabId)!;
    const from = this.windows.get(t.windowId)!;
    from.tabs = from.tabs.filter((x) => x !== t);
    this.reindex(from);
    const w: FakeWindow = { id: this.ids.window++, type: 'normal', incognito: false, focused: true, state: 'normal', tabs: [t] };
    this.windows.set(w.id, w);
    t.active = true; t.pinned = false; this.reindex(w);
    await this.fire(this.ev.winCreated, { id: w.id, type: 'normal', incognito: false, focused: true });
    await this.fire(this.ev.tabDetached, tabId, { oldWindowId: from.id, oldPosition: 0 });
    await this.fire(this.ev.tabAttached, tabId, { newWindowId: w.id, newPosition: 0 });
    await this.dropWindowIfEmpty(from); // dragging out the only tab closes its window, as in Chrome
    return w.id;
  }
  /** Prerender / instant navigation swaps a tab for a new id. */
  async replaceTab(oldId: number): Promise<number> {
    const t = this.tab(oldId)!;
    t.id = this.ids.tab++;
    await this.fire(this.ev.tabReplaced, t.id, oldId);
    return t.id;
  }
  /** The person puts two neighbouring tabs side by side in a Split View. */
  async userSplit(a: number, b: number): Promise<number> {
    const id = this.ids.split++;
    for (const t of [this.tab(a)!, this.tab(b)!]) { t.splitViewId = id; await this.fire(this.ev.tabUpdated, t.id, { splitViewId: id }, { ...t }); }
    return id;
  }
  setAudible(tabId: number, audible: boolean) {
    const t = this.tab(tabId)!; t.audible = audible;
    return this.fire(this.ev.tabUpdated, tabId, { audible }, { ...t });
  }
  /** Quit and relaunch the browser: session storage is gone, every id changes, tabs come back unloaded. */
  restartBrowser(opts: { restore?: boolean; keepIds?: boolean } = { restore: true }) {
    this.session = {};
    this.detachAll();
    const old = [...this.windows.values()];
    this.windows = new Map();
    this.groups = new Map();
    if (!opts.keepIds) { this.ids.tab += 1000; this.ids.window += 100; }
    if (opts.restore === false) return;
    for (const o of old) {
      // keepIds models a cold start in which Chromium hands out the same window and tab ids again.
      const w: FakeWindow = { ...o, id: opts.keepIds ? o.id : this.ids.window++, tabs: [] };
      this.windows.set(w.id, w);
      for (const t of o.tabs) { const n = this.mkTab(w, { url: t.url, title: t.title, pinned: t.pinned, active: t.active, discarded: !t.active }); if (opts.keepIds) { n.id = t.id; this.ids.tab -= 1; } }
    }
  }
  /** chrome.runtime.reload(): the worker restarts and session storage is cleared; tab and window ids stay. */
  reloadExtension() { this.session = {}; this.detachAll(); }
  /** The service worker was stopped for being idle: memory is gone, session storage stays. */
  killWorker() { this.detachAll(); }
  /** A dead worker takes its listeners and its timers with it. */
  private detachAll() { for (const e of Object.values(this.ev)) e.listeners = []; this.idleHooks = []; this.clock.clearAll(); }

  completeDownload(id: number, state: 'complete' | 'interrupted' = 'complete') {
    const d = this.downloadsLog.find((x) => x.id === id)!;
    d.state = state;
    return this.fire(this.ev.downloadChanged, { id, state: { current: state }, ...(state === 'interrupted' ? { error: { current: 'USER_CANCELED' } } : {}) });
  }

  platform(dbName: string): Platform {
    return {
      chrome: this.api as unknown as typeof chrome, clock: this.clock, locks: { request: (name, cb) => this.locks.request(name, cb) }, dbName,
      makeBlobUrl: async (json) => { const url = `blob:fake/${this.blobs.size + 1}`; this.blobs.set(url, json); return url; },
      revokeBlobUrl: async () => undefined,
      browserBrand: () => 'Chromium',
      connectNative: (hostName) => { this.calls.push({ method: 'runtime.connectNative', args: [hostName] }); return this.nativeHost ? this.nativeHost() : null; },
      lastError: () => undefined,
      hasOriginPermission: async (pattern) => this.grantedOrigins.has(pattern),
      fetch: async (url, init) => { this.fetchLog.push({ url, init }); if (!this.fetchHandler) throw new TypeError('Failed to fetch'); return this.fetchHandler(url, init); },
      launchWebAuthFlow: async (url, interactive) => { this.calls.push({ method: 'identity.launchWebAuthFlow', args: [url, interactive] }); return this.authFlow?.(url, interactive); },
      authRedirectUrl: () => `https://${this.extId}.chromiumapp.org/`,
      registerShareBridge: async (matches) => { this.shareBridgeMatches = matches; },
      log: (...args) => { this.logs.push(args); },
    };
  }

  // ---- the chrome.* surface ----

  private view(t: FakeTab) { return { ...t, mutedInfo: { ...t.mutedInfo } }; }
  private win(w: FakeWindow, populate?: boolean) {
    return { id: w.id, type: w.type, incognito: w.incognito, focused: w.focused, state: w.state, ...(populate ? { tabs: w.tabs.map((t) => this.view(t)) } : {}) };
  }
  private needTab(id: number): FakeTab {
    const t = this.tab(id);
    if (!t) throw new Error(`No tab with id: ${id}.`);
    return t;
  }

  api = {
    runtime: {
      id: this.extId,
      getURL: (path: string) => `chrome-extension://${this.extId}/${path.replace(/^\//, '')}`,
      getManifest: () => ({ version: '0.1.0' }),
      getPlatformInfo: async () => ({ os: this.os, arch: 'arm64' }),
      onStartup: this.ev.startup, onInstalled: this.ev.installed, onConnect: this.ev.connect, onMessage: this.ev.message,
      setUninstallURL: async (url: string) => { this.uninstallUrl = url; },
      sendMessage: async () => undefined,
      getContexts: async () => [],
    },
    tabs: {
      onCreated: this.ev.tabCreated, onUpdated: this.ev.tabUpdated, onRemoved: this.ev.tabRemoved, onMoved: this.ev.tabMoved,
      onAttached: this.ev.tabAttached, onDetached: this.ev.tabDetached, onActivated: this.ev.tabActivated, onReplaced: this.ev.tabReplaced,
      TAB_ID_NONE: -1,
      query: async (q: { windowId?: number; pinned?: boolean; active?: boolean; audible?: boolean } = {}) => {
        this.guard('tabs.query', [q]);
        return this.allTabs().filter((t) => (q.windowId === undefined || t.windowId === q.windowId) && (q.pinned === undefined || t.pinned === q.pinned) && (q.active === undefined || t.active === q.active) && (q.audible === undefined || t.audible === q.audible)).map((t) => this.view(t));
      },
      get: async (id: number) => { this.guard('tabs.get', [id]); return this.view(this.needTab(id)); },
      create: async (p: { windowId?: number; url?: string; index?: number; pinned?: boolean; active?: boolean }) => {
        this.guard('tabs.create', [p]);
        const w = this.windows.get(p.windowId ?? [...this.windows.values()].find((x) => x.focused)?.id ?? -1);
        if (!w) throw new Error(`No window with id: ${p.windowId}.`);
        const t = this.mkTab(w, { url: p.url, index: p.index, pinned: p.pinned, active: p.active ?? true });
        void this.fire(this.ev.tabCreated, this.view(t));
        void this.fire(this.ev.tabUpdated, t.id, { status: 'complete', url: t.url }, this.view(t));
        return this.view(t);
      },
      update: async (id: number, p: { pinned?: boolean; active?: boolean; url?: string; muted?: boolean; autoDiscardable?: boolean }) => {
        this.guard('tabs.update', [id, p]);
        const t = this.needTab(id);
        const w = this.windows.get(t.windowId)!;
        if (p.pinned !== undefined) t.pinned = p.pinned;
        if (p.url !== undefined) { t.url = p.url; t.title = p.url; }
        if (p.muted !== undefined) t.mutedInfo.muted = p.muted;
        if (p.autoDiscardable !== undefined) t.autoDiscardable = p.autoDiscardable;
        if (p.active) { for (const o of w.tabs) o.active = o === t; t.discarded = false; }
        this.reindex(w);
        if (p.active) void this.fire(this.ev.tabActivated, { tabId: id, windowId: w.id });
        void this.fire(this.ev.tabUpdated, id, { ...p }, this.view(t));
        return this.view(t);
      },
      move: async (idOrIds: number | number[], p: { windowId?: number; index: number }) => {
        this.guard('tabs.move', [idOrIds, p]);
        const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
        const moved: FakeTab[] = [];
        for (const id of ids) {
          const t = this.needTab(id);
          const from = this.windows.get(t.windowId)!;
          const to = this.windows.get(p.windowId ?? t.windowId);
          if (!to) throw new Error(`No window with id: ${p.windowId}.`);
          from.tabs = from.tabs.filter((x) => x !== t);
          // A tab that changes window leaves its group and its Split View behind.
          if (from !== to) { t.groupId = -1; t.pinned = false; t.active = false; t.splitViewId = -1; }
          to.tabs.splice(p.index === -1 ? to.tabs.length : Math.min(p.index, to.tabs.length), 0, t);
          this.reindex(from); this.reindex(to);
          if (from !== to) {
            void this.fire(this.ev.tabDetached, id, { oldWindowId: from.id, oldPosition: 0 });
            void this.fire(this.ev.tabAttached, id, { newWindowId: to.id, newPosition: t.index });
            void this.dropWindowIfEmpty(from);
          } else void this.fire(this.ev.tabMoved, id, { windowId: to.id, fromIndex: 0, toIndex: t.index });
          moved.push(t);
        }
        return Array.isArray(idOrIds) ? moved.map((t) => this.view(t)) : this.view(moved[0]!);
      },
      remove: async (idOrIds: number | number[]) => {
        this.guard('tabs.remove', [idOrIds]);
        for (const id of Array.isArray(idOrIds) ? idOrIds : [idOrIds]) {
          const t = this.needTab(id);
          const w = this.windows.get(t.windowId)!;
          w.tabs = w.tabs.filter((x) => x !== t);
          this.reindex(w);
          const closing = w.tabs.length === 0;
          void this.fire(this.ev.tabRemoved, id, { windowId: w.id, isWindowClosing: closing });
          void this.dropWindowIfEmpty(w);
        }
      },
      reload: async (id: number) => { this.guard('tabs.reload', [id]); const t = this.needTab(id); t.discarded = false; t.frozen = false; t.status = 'complete'; },
      discard: async (id: number) => { this.guard('tabs.discard', [id]); this.needTab(id).discarded = true; },
      group: async (p: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) => {
        this.guard('tabs.group', [p]);
        const ids = Array.isArray(p.tabIds) ? p.tabIds : [p.tabIds];
        let gid = p.groupId;
        if (gid === undefined) {
          gid = this.ids.group++;
          this.groups.set(gid, { id: gid, windowId: p.createProperties?.windowId ?? this.needTab(ids[0]!).windowId, title: '', color: 'grey', collapsed: false });
        }
        for (const id of ids) { const t = this.needTab(id); t.groupId = gid; t.pinned = false; }
        return gid;
      },
      ungroup: async (ids: number | number[]) => { for (const id of Array.isArray(ids) ? ids : [ids]) this.needTab(id).groupId = -1; },
      // Chrome 155+. A test models an older browser by deleting this method.
      createSplit: async (tabIds: [number, number]) => {
        this.guard('tabs.createSplit', [tabIds]);
        const [a, b] = [this.needTab(tabIds[0]), this.needTab(tabIds[1])];
        if (a.windowId !== b.windowId || a.pinned !== b.pinned || a.groupId !== b.groupId) throw new Error('Tabs must have matching windowId, pinned and groupId.');
        if (Math.abs(a.index - b.index) !== 1) throw new Error('Tabs must be adjacent.');
        if (a.splitViewId >= 0 || b.splitViewId >= 0) throw new Error('A tab is already in a split view.');
        const id = this.ids.split++;
        a.splitViewId = id; b.splitViewId = id;
        return id;
      },
    },
    windows: {
      onCreated: this.ev.winCreated, onRemoved: this.ev.winRemoved, onFocusChanged: this.ev.winFocus,
      WINDOW_ID_NONE: -1,
      getAll: async (q: { populate?: boolean; windowTypes?: string[] } = {}) => { this.guard('windows.getAll', [q]); return [...this.windows.values()].map((w) => this.win(w, q.populate)); },
      get: async (id: number, q: { populate?: boolean } = {}) => {
        this.guard('windows.get', [id]);
        const w = this.windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        return this.win(w, q.populate);
      },
      getLastFocused: async (q: { populate?: boolean } = {}) => {
        const w = [...this.windows.values()].find((x) => x.focused) ?? [...this.windows.values()][0];
        if (!w) throw new Error('No last-focused window');
        return this.win(w, q.populate);
      },
      create: async (p: { url?: string | string[]; focused?: boolean; state?: string; type?: 'normal' | 'popup'; tabId?: number } = {}) => {
        this.guard('windows.create', [p]);
        const w: FakeWindow = { id: this.ids.window++, type: p.type ?? 'normal', incognito: false, focused: p.focused ?? true, state: p.state ?? 'normal', tabs: [] };
        if (w.focused) for (const o of this.windows.values()) o.focused = false;
        this.windows.set(w.id, w);
        if (p.tabId !== undefined) {
          // Chrome moves the given tab into the new window instead of opening a page.
          const t = this.needTab(p.tabId);
          const from = this.windows.get(t.windowId)!;
          from.tabs = from.tabs.filter((x) => x !== t);
          t.pinned = false; t.groupId = -1; t.active = true;
          w.tabs.push(t);
          this.reindex(from); this.reindex(w);
          void this.fire(this.ev.winCreated, { id: w.id, type: w.type, incognito: false, focused: w.focused });
          void this.fire(this.ev.tabDetached, t.id, { oldWindowId: from.id, oldPosition: 0 });
          void this.fire(this.ev.tabAttached, t.id, { newWindowId: w.id, newPosition: 0 });
          void this.dropWindowIfEmpty(from);
          return this.win(w, true);
        }
        const urls = p.url === undefined ? ['chrome://newtab/'] : Array.isArray(p.url) ? p.url : [p.url];
        const tabs = urls.map((url, i) => this.mkTab(w, { url, active: i === 0 }));
        // Real Chrome fires onCreated before the create() promise resolves.
        void this.fire(this.ev.winCreated, { id: w.id, type: w.type, incognito: false, focused: w.focused });
        for (const t of tabs) void this.fire(this.ev.tabCreated, this.view(t));
        return this.win(w, true);
      },
      update: async (id: number, p: { focused?: boolean; state?: string }) => {
        this.guard('windows.update', [id, p]);
        const w = this.windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        if (p.focused) { for (const o of this.windows.values()) o.focused = o === w; }
        if (p.state) w.state = p.state;
        return this.win(w);
      },
      remove: async (id: number) => {
        this.guard('windows.remove', [id]);
        if (!this.windows.has(id)) throw new Error(`No window with id: ${id}.`);
        const w = this.windows.get(id)!; const tabs = w.tabs; w.tabs = []; this.windows.delete(id);
        for (const t of tabs) void this.fire(this.ev.tabRemoved, t.id, { windowId: id, isWindowClosing: true });
        void this.fire(this.ev.winRemoved, id);
      },
    },
    tabGroups: {
      onUpdated: this.ev.groupUpdated, onCreated: this.ev.groupCreated, onRemoved: this.ev.groupRemoved,
      TAB_GROUP_ID_NONE: -1,
      get: async (id: number) => { const g = this.groups.get(id); if (!g) throw new Error(`No group with id: ${id}.`); return { ...g }; },
      query: async (q: { windowId?: number } = {}) => [...this.groups.values()].filter((g) => this.allTabs().some((t) => t.groupId === g.id && (q.windowId === undefined || t.windowId === q.windowId))).map((g) => ({ ...g })),
      update: async (id: number, p: Partial<FakeGroup>) => {
        this.guard('tabGroups.update', [id, p]);
        const g = this.groups.get(id);
        if (!g) throw new Error(`No group with id: ${id}.`);
        Object.assign(g, p);
        void this.fire(this.ev.groupUpdated, { ...g });
        return { ...g };
      },
      move: async (id: number, p: { windowId?: number; index: number }) => {
        this.guard('tabGroups.move', [id, p]);
        const members = this.allTabs().filter((t) => t.groupId === id);
        const to = this.windows.get(p.windowId ?? members[0]!.windowId)!;
        for (const t of members) {
          const from = this.windows.get(t.windowId)!;
          from.tabs = from.tabs.filter((x) => x !== t);
          to.tabs.push(t);
          this.reindex(from); this.reindex(to);
          if (from !== to) { void this.fire(this.ev.tabDetached, t.id, { oldWindowId: from.id, oldPosition: 0 }); void this.fire(this.ev.tabAttached, t.id, { newWindowId: to.id, newPosition: t.index }); void this.dropWindowIfEmpty(from); }
        }
        this.groups.get(id)!.windowId = to.id;
        return { ...this.groups.get(id)! };
      },
    },
    storage: {
      session: {
        get: async (keys?: string | string[] | null) => pick(this.session, keys),
        set: async (items: Record<string, unknown>) => { Object.assign(this.session, structuredClone(items)); },
        remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete this.session[k]; },
        setAccessLevel: async (p: unknown) => { this.calls.push({ method: 'storage.session.setAccessLevel', args: [p] }); },
      },
      local: {
        get: async (keys?: string | string[] | null) => pick(this.local, keys),
        set: async (items: Record<string, unknown>) => { Object.assign(this.local, structuredClone(items)); },
        remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete this.local[k]; },
      },
    },
    alarms: {
      onAlarm: this.ev.alarm,
      create: async (name: string, p: { when?: number; delayInMinutes?: number; periodInMinutes?: number }) => {
        this.alarmsMap.set(name, { name, scheduledTime: p.when ?? this.clock.t + (p.delayInMinutes ?? p.periodInMinutes ?? 0) * 60_000, periodInMinutes: p.periodInMinutes });
      },
      clear: async (name: string) => this.alarmsMap.delete(name),
      get: async (name: string) => this.alarmsMap.get(name),
      getAll: async () => [...this.alarmsMap.values()],
    },
    sidePanel: {
      open: async (p: unknown) => { this.calls.push({ method: 'sidePanel.open', args: [p] }); if (!this.sidePanelEnabled) throw new Error('No active side panel'); },
      setOptions: async (p: { enabled?: boolean }) => { if (p.enabled !== undefined) this.sidePanelEnabled = p.enabled; },
      setPanelBehavior: async (p: unknown) => { this.calls.push({ method: 'sidePanel.setPanelBehavior', args: [p] }); },
    },
    action: { onClicked: this.ev.actionClicked, setTitle: async () => undefined },
    commands: { onCommand: this.ev.command },
    downloads: {
      onChanged: this.ev.downloadChanged,
      download: async (p: { url: string; filename: string; conflictAction?: string; saveAs?: boolean }) => {
        this.guard('downloads.download', [p]);
        const id = this.ids.download++;
        this.downloadsLog.push({ id, url: p.url, filename: p.filename, state: 'in_progress', body: this.blobs.get(p.url) });
        if (!this.manualDownloads) queueMicrotask(() => void this.completeDownload(id, this.interruptDownloads ? 'interrupted' : 'complete'));
        return id;
      },
      search: async (q: { id?: number }) => this.downloadsLog.filter((d) => q.id === undefined || d.id === q.id).map((d) => ({ id: d.id, filename: `/Users/test/Downloads/${d.filename}`, state: d.state, exists: !this.missingFiles.has(d.id) })),
      erase: async (q: { id?: number }) => { this.calls.push({ method: 'downloads.erase', args: [q] }); return []; },
      cancel: async (id: number) => {
        this.calls.push({ method: 'downloads.cancel', args: [id] });
        const d = this.downloadsLog.find((x) => x.id === id);
        if (d && d.state === 'in_progress') d.state = 'interrupted';
      },
      removeFile: async (id: number) => {
        this.calls.push({ method: 'downloads.removeFile', args: [id] });
        if (this.unremovable.has(id)) throw new Error('Download file already deleted or in use');
        this.missingFiles.add(id);
      },
      // Tabla must never call this (it has no downloads.ui permission); the call is recorded so a test can prove it.
      setUiOptions: async (p: { enabled: boolean }) => { this.calls.push({ method: 'downloads.setUiOptions', args: [p] }); },
    },
    offscreen: { createDocument: async () => undefined, closeDocument: async () => undefined, hasDocument: async () => false },
    permissions: { onRemoved: this.ev.permissionsRemoved, contains: async (p: { origins?: string[] }) => (p.origins ?? []).every((o) => this.grantedOrigins.has(o)) },
  };

  /** The person takes a site permission away in the browser's settings. */
  async revokeOrigin(pattern: string) {
    this.grantedOrigins.delete(pattern);
    await this.fire(this.ev.permissionsRemoved, { origins: [pattern] });
  }
}

function pick(store: Record<string, unknown>, keys?: string | string[] | null) {
  if (keys === undefined || keys === null) return structuredClone(store);
  const out: Record<string, unknown> = {};
  for (const k of [keys].flat()) if (k in store) out[k] = structuredClone(store[k]);
  return out;
}
