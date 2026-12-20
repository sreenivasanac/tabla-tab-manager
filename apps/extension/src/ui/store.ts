import { useSyncExternalStore } from 'react';
import type { FullState, LibraryView, RuntimeView, Space, SpaceGroup, StatePatch, SwRpcRequest, SwRpcResponse, TabGroupRecord, TabRecord, UiIntent, UndoToast } from '@tabla/shared-schema';
import { SearchIndex, type Frecency } from '../search';

// The UI's copy of the library, kept live over a runtime Port. The service worker stops after
// ~30 s idle; when the Port drops the page reconnects only while it is visible (a hidden pinned
// Home Tab must not keep the worker awake) and asks for anything it missed by revision number.

export type Host = 'homeTab' | 'sidePanel';
export interface Toast extends UndoToast { id: number; switchBack?: { windowId: number; spaceId: string }; error?: boolean }
export interface UiState {
  ready: boolean;
  fatal?: string;
  host: Host;
  windowId: number;
  stateRev: number;
  spaces: Map<string, Space>;
  groups: Map<string, SpaceGroup>;
  tabs: Map<string, TabRecord>;
  tabGroups: Map<string, TabGroupRecord>;
  runtime: RuntimeView | null;
  toast?: Toast;
  intent?: UiIntent;
  /** Bumps whenever the library changes, for memoized selectors. */
  version: number;
}

let state: UiState = { ready: false, host: 'homeTab', windowId: -1, stateRev: -1, spaces: new Map(), groups: new Map(), tabs: new Map(), tabGroups: new Map(), runtime: null, version: 0 };
const listeners = new Set<() => void>();
const set = (patch: Partial<UiState>) => { state = { ...state, ...patch }; for (const l of listeners) l(); };
export const getState = () => state;
export const useUi = <T,>(select: (s: UiState) => T): T => useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => select(state));

export const searchIndex = new SearchIndex();
// Built on first use, in the page where search is opened, from the library this store holds then.
searchIndex.setSource(() => ({ spaceGroups: [...state.groups.values()], spaces: [...state.spaces.values()], tabs: [...state.tabs.values()], tabGroups: [...state.tabGroups.values()] }));
let toastSeq = 0;
let port: chrome.runtime.Port | null = null;
/** `at` of the last shortcut intent shown: the same intent can arrive by Port and by GET_STATE. */
let lastIntentAt = 0;
let extrasTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectDelay = 0;
const takeIntent = (intent: UiIntent | undefined): { intent?: UiIntent } => {
  if (!intent || intent.at <= lastIntentAt) return {};
  lastIntentAt = intent.at;
  return { intent };
};

export class RpcFailure extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** One request to the service worker. Failures surface as a toast unless `quiet`. */
export async function rpc<T = unknown>(req: SwRpcRequest, opts: { quiet?: boolean } = {}): Promise<T> {
  let res: SwRpcResponse<T> | undefined;
  try { res = (await chrome.runtime.sendMessage(req)) as SwRpcResponse<T>; } catch (err) { res = { ok: false, code: 'INTERNAL', message: (err as Error).message }; }
  if (res?.ok) return res.data;
  const failure = new RpcFailure(res?.code ?? 'INTERNAL', res?.message ?? 'Tabla did not answer. Try again.');
  if (!opts.quiet) showToast({ message: failure.message, error: true });
  throw failure;
}

export function showToast(t: Omit<Toast, 'id'>): void {
  set({ toast: { ...t, id: ++toastSeq } });
}
export const clearToast = (id?: number) => { if (id === undefined || state.toast?.id === id) set({ toast: undefined }); };
export const clearIntent = () => set({ intent: undefined });
export const setIntent = (intent: UiIntent['intent']) => set({ intent: { windowId: state.windowId, intent, at: Date.now() } });

function applyFull(full: FullState): void {
  // A full reply can be overtaken by a patch sent while the worker was still building it: never
  // roll back to the older revision. Its intent is still taken, because the worker already cleared it.
  if (full.stateRev < state.stateRev) {
    const next = takeIntent(full.intent);
    if (next.intent) set(next);
    return;
  }
  const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));
  set({ ready: true, fatal: undefined, stateRev: full.stateRev, spaces: byId(full.spaces), groups: byId(full.spaceGroups), tabs: byId(full.tabs), tabGroups: byId(full.tabGroups), runtime: full.runtime, version: state.version + 1, ...takeIntent(full.intent) });
  searchIndex.libraryReplaced();
  if (searchIndex.isBuilt) void refreshSearchExtras();
}

function applyPatch(patch: StatePatch): void {
  const merge = <T extends { id: string; state: number }>(cur: Map<string, T>, rows: T[] | undefined): Map<string, T> => {
    if (!rows?.length) return cur;
    const next = new Map(cur);
    for (const r of rows) if (r.state === 2) next.delete(r.id); else next.set(r.id, r);
    return next;
  };
  const c = patch.changed as Partial<LibraryView>;
  const tabs = merge(state.tabs, c.tabs);
  const touched = !!(c.tabs?.length || c.spaces?.length || c.spaceGroups?.length || c.tabGroups?.length);
  if (touched) {
    searchIndex.applyPatch(c, () => tabs.values());
    // Closed-tab history changes with the library: refresh it shortly after, once per burst.
    clearTimeout(extrasTimer);
    if (searchIndex.isBuilt) extrasTimer = setTimeout(() => void refreshSearchExtras(), 3000);
  }
  set({
    stateRev: patch.stateRev, spaces: merge(state.spaces, c.spaces), groups: merge(state.groups, c.spaceGroups), tabs, tabGroups: merge(state.tabGroups, c.tabGroups),
    runtime: patch.runtime, version: touched ? state.version + 1 : state.version, ...(patch.toast ? { toast: { ...(patch.toast as Toast), id: ++toastSeq } } : {}),
  });
}

/** Ask for the full state, or just confirm we are current. Also collects a pending shortcut intent. */
export async function resync(force = false): Promise<void> {
  try {
    const res = await rpc<FullState | { upToDate: true; intent?: UiIntent }>({ type: 'GET_STATE', windowId: state.windowId, ...(force || state.stateRev < 0 ? {} : { sinceRev: state.stateRev }) }, { quiet: true });
    if ('upToDate' in res) { const next = takeIntent(res.intent); if (next.intent) set(next); } else applyFull(res);
  } catch (err) {
    if (!state.ready) set({ fatal: (err as Error).message });
  }
}

/** Called when search opens: builds this page's index on first use and loads what ranks and extends it. */
export function prepareSearch(): void {
  if (searchIndex.ensureBuilt()) void refreshSearchExtras();
}

async function refreshSearchExtras(): Promise<void> {
  try {
    searchIndex.setFrecency(await rpc<Frecency[]>({ type: 'LIST_FRECENCY' }, { quiet: true }));
    searchIndex.setSnapshotTabs(await rpc({ type: 'LIST_SEARCH_SNAPSHOT_TABS' }, { quiet: true }));
  } catch { /* search still works without these */ }
}

function connect(): void {
  if (port) return;
  try {
    port = chrome.runtime.connect({ name: 'tabla-ui' });
  } catch { port = null; return; }
  port.onMessage.addListener((msg: StatePatch | { type: 'UI_INTENT'; intent: UiIntent }) => {
    if (msg.type === 'UI_INTENT') {
      if (msg.intent.windowId !== state.windowId) return;
      const next = takeIntent(msg.intent);
      if (next.intent) set(next);
      // Consume the stored copy now, so a later focus or visibility change cannot replay it.
      void resync();
      return;
    }
    reconnectDelay = 0;
    if (msg.stateRev === state.stateRev + 1) applyPatch(msg);
    else if (msg.stateRev > state.stateRev) void resync(true); // we missed a revision: take the whole state
  });
  port.onDisconnect.addListener(() => {
    port = null;
    if (document.visibilityState !== 'visible') return;
    // Reconnect at once the first time; back off (up to 10 s) if the worker keeps dropping the Port.
    const delay = reconnectDelay;
    reconnectDelay = Math.min(10_000, Math.max(500, reconnectDelay * 2));
    setTimeout(() => { if (document.visibilityState === 'visible') { connect(); void resync(); } }, delay);
  });
}

export async function startStore(host: Host): Promise<void> {
  const win = await chrome.windows.getCurrent();
  set({ host, windowId: win.id ?? -1 });
  connect();
  await resync(true);
  const wake = () => { if (document.visibilityState === 'visible') { connect(); void resync(); } };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  // navigator.storage.persist() exists only in window contexts, so the page asks on the worker's behalf.
  const persisted = (await navigator.storage?.persist?.().catch(() => false)) ?? false;
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
  void rpc({ type: 'UI_READY', windowId: state.windowId, persisted, usageBytes: estimate?.usage ?? 0 }, { quiet: true }).catch(() => undefined);
}

// ---- derived views ----

let cacheVersion = -1;
let cache: { bySpace: Map<string, TabRecord[]> } = { bySpace: new Map() };
/** Live tabs of each Space, in order. Rebuilt once per library change. */
export function tabsBySpace(s: UiState): Map<string, TabRecord[]> {
  if (cacheVersion === s.version) return cache.bySpace;
  const bySpace = new Map<string, TabRecord[]>();
  for (const t of s.tabs.values()) {
    if (t.state !== 0) continue;
    const list = bySpace.get(t.spaceId);
    if (list) list.push(t); else bySpace.set(t.spaceId, [t]);
  }
  for (const list of bySpace.values()) list.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  cacheVersion = s.version;
  cache = { bySpace };
  return bySpace;
}

export const myBinding = (s: UiState) => s.runtime?.bindings[s.windowId];
export const currentSpace = (s: UiState): Space | undefined => { const b = myBinding(s); return b ? s.spaces.get(b.spaceId) : undefined; };
/** Space ids that are open: bound to a window or alive in the Vault. */
export function openSpaceIds(s: UiState): Set<string> {
  const ids = new Set<string>();
  for (const b of Object.values(s.runtime?.bindings ?? {})) ids.add(b.spaceId);
  for (const id of Object.keys(s.runtime?.vault.spaces ?? {})) ids.add(id);
  return ids;
}
