// Pure decision logic of the engine: no chrome, no storage, so every rule is unit-testable.
import { MASS_SHRINK_ABS_TABS, MASS_SHRINK_PERCENT, REBIND_CONTAINMENT, REBIND_MIN_OVERLAP, strictUrlKey, type TabRecord } from '@tabla/shared-schema';

/** Identity used to match a browser tab to a saved tab: pinned state plus exact address. */
export const tabKey = (pinned: boolean, url: string) => `${pinned ? 'p' : 'n'}|${strictUrlKey(url)}`;

function counts(keys: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
}

export function multisetIntersection(a: string[], b: string[]): number {
  const cb = counts(b);
  let n = 0;
  for (const [k, c] of counts(a)) n += Math.min(c, cb.get(k) ?? 0);
  return n;
}

export const sameMultiset = (a: string[], b: string[]) => a.length === b.length && multisetIntersection(a, b) === a.length;

export interface MatchScore { overlap: number; containment: number; coverage: number }

/** W = the window's tabs, M = the Space's loaded (materialized) tabs. */
export function scoreMatch(windowKeys: string[], spaceKeys: string[]): MatchScore {
  const overlap = multisetIntersection(windowKeys, spaceKeys);
  return { overlap, containment: windowKeys.length ? overlap / windowKeys.length : 0, coverage: spaceKeys.length ? overlap / spaceKeys.length : 0 };
}

/**
 * Two-sided test: enough tabs in common, the window is mostly this Space, and the Space is
 * mostly in this window. One dragged-out tab can therefore never claim a whole Space.
 */
export function isRebindMatch(s: MatchScore, spaceSize: number, minCoverage: number): boolean {
  return spaceSize > 0 && s.overlap >= Math.min(REBIND_MIN_OVERLAP, spaceSize) && s.containment >= REBIND_CONTAINMENT && s.coverage >= minCoverage;
}

/**
 * Global one-to-one assignment of windows to Spaces. Candidate pairs are taken best-first
 * (most tabs in common, then coverage), so a window and a Space are each used at most once.
 */
export function assignWindows(windows: Array<{ id: number; keys: string[] }>, spaces: Array<{ id: string; keys: string[] }>, minCoverage: number): Map<number, string> {
  const pairs: Array<{ w: number; s: string; score: MatchScore }> = [];
  for (const w of windows) for (const s of spaces) {
    const score = scoreMatch(w.keys, s.keys);
    if (isRebindMatch(score, s.keys.length, minCoverage)) pairs.push({ w: w.id, s: s.id, score });
  }
  pairs.sort((a, b) => b.score.overlap - a.score.overlap || b.score.coverage - a.score.coverage || b.score.containment - a.score.containment || a.w - b.w || (a.s < b.s ? -1 : 1));
  const out = new Map<number, string>();
  const usedSpaces = new Set<string>();
  for (const p of pairs) {
    if (out.has(p.w) || usedSpaces.has(p.s)) continue;
    out.set(p.w, p.s);
    usedSpaces.add(p.s);
  }
  return out;
}

/**
 * True when one save would drop 30% of the loaded tabs, or more than 20. `unexplained` counts only
 * tabs that vanished without Tabla seeing them close: tabs a person closes arrive as close events
 * and are never held back, so the threshold needs no minimum size.
 */
export function isMassShrink(loadedBefore: number, unexplained: number): boolean {
  if (unexplained <= 0 || loadedBefore === 0) return false;
  return unexplained / loadedBefore >= MASS_SHRINK_PERCENT || unexplained > MASS_SHRINK_ABS_TABS;
}

export interface LiveTab { chromeId: number; url: string; title: string; pinned: boolean; favIconUrl?: string; tabGroupId?: string; splitViewPairId?: string }
export interface ReconcilePlan {
  /** Browser tab -> saved tab id, or null when a new record is needed. */
  pairs: Array<{ live: LiveTab; recordId: string | null }>;
  /** Saved tabs that were loaded but are no longer in the window. */
  removed: string[];
  /** Loaded tab count before this save (what the shrink guard compares against). */
  loadedBefore: number;
}

/**
 * Lines the window's tabs up with the Space's saved tabs. Known tab ids stay paired; unknown
 * browser tabs first try to claim an unpaired saved tab with the same key, else become new.
 * Saved tabs that are "not loaded yet" (deferred) are never counted as removed.
 */
export function planReconcile(live: LiveTab[], records: TabRecord[], tabMap: Record<string, string>, deferred: Set<string>): ReconcilePlan {
  const byId = new Map(records.map((r) => [r.id, r]));
  const claimed = new Set<string>();
  const pairs: ReconcilePlan['pairs'] = live.map((t) => {
    const rid = tabMap[t.chromeId];
    if (rid && byId.has(rid) && !claimed.has(rid)) { claimed.add(rid); return { live: t, recordId: rid }; }
    return { live: t, recordId: null };
  });
  const free = new Map<string, string[]>();
  for (const r of records) if (!claimed.has(r.id)) {
    const k = tabKey(r.pinned, r.url);
    free.set(k, [...(free.get(k) ?? []), r.id]);
  }
  for (const p of pairs) if (p.recordId === null) {
    const rid = free.get(tabKey(p.live.pinned, p.live.url))?.shift();
    if (rid) { p.recordId = rid; claimed.add(rid); }
  }
  const loaded = records.filter((r) => !deferred.has(r.id));
  return { pairs, removed: loaded.filter((r) => !claimed.has(r.id)).map((r) => r.id), loadedBefore: loaded.length };
}

/**
 * Final order of a Space's tabs after a save: loaded tabs follow the window, and each
 * not-loaded tab stays right after the tab it used to follow.
 */
export function mergeOrder(liveOrder: string[], previousOrder: string[], deferred: Set<string>): string[] {
  const out = [...liveOrder];
  const inOut = new Set(out);
  for (let i = 0; i < previousOrder.length; i++) {
    const id = previousOrder[i]!;
    if (!deferred.has(id) || inOut.has(id)) continue;
    let anchor = -1;
    for (let j = i - 1; j >= 0 && anchor < 0; j--) anchor = out.indexOf(previousOrder[j]!);
    out.splice(anchor + 1, 0, id);
    inOut.add(id);
  }
  return out;
}

export interface MaterializeCandidate { id: string; tabGroupId?: string; splitViewPairId?: string }

/**
 * Which saved tabs to load now for a large Space: the active tab and its neighbours. A tab group
 * or a Split View pair is never cut in two: when the cut-off falls inside one, the rest of it is
 * loaded as well, so the group or the pair comes back whole.
 */
export function pickMaterialized(tabs: MaterializeCandidate[], activeId: string | null, threshold: number, neighbors: number): { load: string[]; defer: string[] } {
  const ids = tabs.map((t) => t.id);
  if (ids.length <= threshold) return { load: ids, defer: [] };
  const at = Math.max(0, activeId ? ids.indexOf(activeId) : 0);
  const half = Math.floor(neighbors / 2);
  let start = Math.max(0, at - half);
  const end = Math.min(ids.length, start + neighbors + 1);
  start = Math.max(0, end - neighbors - 1);
  const set = new Set(ids.slice(start, end));
  // Pull in the rest of every cluster the window touches. A tab can be in a group and in a pair, so
  // this repeats until nothing more joins.
  const clustersOf = (t: MaterializeCandidate) => [t.tabGroupId ? `g:${t.tabGroupId}` : '', t.splitViewPairId ? `s:${t.splitViewPairId}` : ''].filter(Boolean);
  for (let grew = true; grew;) {
    grew = false;
    const touched = new Set(tabs.filter((t) => set.has(t.id)).flatMap(clustersOf));
    for (const t of tabs) if (!set.has(t.id) && clustersOf(t).some((c) => touched.has(c))) { set.add(t.id); grew = true; }
  }
  return { load: ids.filter((id) => set.has(id)), defer: ids.filter((id) => !set.has(id)) };
}

export const TRANSIENT_TAB_ERROR = /cannot be edited right now|user may be dragging/i;
export const SHUTDOWN_ERROR = /browser is shutting down/i;
export const GONE_ERROR = /No tab with id|No window with id|No group with id|No (current|last-focused) window/i;
