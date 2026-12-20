import MiniSearch from 'minisearch';
import { RRF_CANDIDATE_LIMIT, RRF_K, displayTitle, domainOf, looseUrlKey, type LibraryView, type SemanticHit, type Space, type SpaceKind, type TabRecord } from '@tabla/shared-schema';

// Keyword search hosted in the long-lived UI page, so a query never waits for the service worker.
// MiniSearch (BM25, prefix, fuzzy) ranks matches; local "frecency" (how often and how recently a
// page was opened from search) nudges the order. Nothing here writes to the library.

export type DocKind = 'tab' | 'space' | 'snapshot';
export interface SearchDoc {
  id: string; kind: DocKind; title: string; url: string; domain: string; spaceId: string; spaceTitle: string; spaceKind: SpaceKind;
  archived: boolean; looseKey: string; at: number; tabId?: string;
}
export interface SearchFilters { tabs: boolean; snapshots: boolean; archived: boolean; work: boolean; knowledge: boolean }
export const DEFAULT_FILTERS: SearchFilters = { tabs: true, snapshots: true, archived: false, work: false, knowledge: false };
export interface Frecency { looseUrlKey: string; openCount: number; lastOpenedAt: number }
export interface SearchHit extends SearchDoc { score: number; /** Found by meaning only: no word of the query is in it. */ byMeaning?: true }

const STORE: Array<keyof SearchDoc> = ['kind', 'title', 'url', 'domain', 'spaceId', 'spaceTitle', 'spaceKind', 'archived', 'looseKey', 'at', 'tabId'];
const DAY = 86_400_000;

/** 1 for a never-opened page, up to about 3 for one opened often and recently. */
export function frecencyBoost(f: Frecency | undefined, now: number): number {
  if (!f) return 1;
  const recency = Math.exp(-Math.max(0, now - f.lastOpenedAt) / (14 * DAY));
  return 1 + Math.min(1, Math.log2(1 + f.openCount) / 4) + recency;
}

/**
 * The index is not built when the page loads. A pinned Home Tab exists in every window, and most
 * of them never search; so the library is only remembered (`setSource`) and the index is built
 * the first time search is opened in a page, from what the library holds at that moment.
 */
export class SearchIndex {
  private mini = this.fresh();
  private built = false;
  private source: (() => LibraryView) | undefined;
  private spaces = new Map<string, Space>();
  private frecency = new Map<string, Frecency>();
  /** Snapshot document id -> its Space, so the documents can follow that Space. */
  private snapshotIds = new Map<string, string>();

  private fresh() {
    return new MiniSearch<SearchDoc>({
      fields: ['title', 'domain', 'url', 'spaceTitle'],
      storeFields: STORE as string[],
      searchOptions: { boost: { title: 3, spaceTitle: 1.5, domain: 1.5 }, prefix: true, fuzzy: (term) => (term.length > 4 ? 0.2 : false), combineWith: 'AND' },
    });
  }

  private tabDoc(t: TabRecord, space: Space): SearchDoc {
    return { id: `t:${t.id}`, kind: 'tab', tabId: t.id, title: displayTitle(t.title, t.url), url: t.url, domain: domainOf(t.url), spaceId: space.id, spaceTitle: space.title, spaceKind: space.spaceKind, archived: space.state === 1, looseKey: t.looseUrlKey, at: t.lastActiveAt };
  }
  private spaceDoc(s: Space): SearchDoc {
    return { id: `s:${s.id}`, kind: 'space', title: s.title, url: '', domain: '', spaceId: s.id, spaceTitle: s.title, spaceKind: s.spaceKind, archived: s.state === 1, looseKey: '', at: s.lastOpenedAt };
  }

  private upsert(doc: SearchDoc): void {
    if (this.mini.has(doc.id)) this.mini.replace(doc); else this.mini.add(doc);
  }
  private drop(id: string): void {
    if (this.mini.has(id)) this.mini.discard(id);
  }

  /** Where to read the library from when the index is first needed. */
  setSource(source: () => LibraryView): void { this.source = source; }

  /** True once this page has built its index (the first time search was opened here). */
  get isBuilt(): boolean { return this.built; }

  /** Builds the index if this page has not yet. Returns true when it did the build just now. */
  ensureBuilt(): boolean {
    if (this.built || !this.source) return false;
    this.setLibrary(this.source());
    return true;
  }

  /** The library was replaced wholesale: an index that exists is rebuilt, one that does not stays unbuilt. */
  libraryReplaced(): void { if (this.built && this.source) this.setLibrary(this.source()); }

  /** Full build from a library view. */
  setLibrary(view: LibraryView): void {
    this.built = true;
    this.mini = this.fresh();
    this.snapshotIds = new Map();
    this.spaces = new Map(view.spaces.filter((s) => s.state !== 2).map((s) => [s.id, s]));
    const docs: SearchDoc[] = [...this.spaces.values()].map((s) => this.spaceDoc(s));
    for (const t of view.tabs) { const s = this.spaces.get(t.spaceId); if (s && t.state === 0) docs.push(this.tabDoc(t, s)); }
    this.mini.addAll(docs);
  }

  /** Incremental update from a STATE_PATCH: only the changed entities are re-indexed. */
  applyPatch(changed: Partial<LibraryView>, allTabs: () => Iterable<TabRecord>): void {
    if (!this.built) return; // nothing to keep current yet: the first search builds from the live library
    for (const s of changed.spaces ?? []) {
      const before = this.spaces.get(s.id);
      if (s.state === 2) {
        this.spaces.delete(s.id);
        this.drop(`s:${s.id}`);
        // Its closed-tab history goes with it.
        for (const [docId, spaceId] of this.snapshotIds) if (spaceId === s.id) { this.drop(docId); this.snapshotIds.delete(docId); }
      } else { this.spaces.set(s.id, s); this.upsert(this.spaceDoc(s)); }
      // A rename, type or archive change shows on every tab of the Space.
      if (!before || before.title !== s.title || before.spaceKind !== s.spaceKind || before.state !== s.state) {
        for (const t of allTabs()) if (t.spaceId === s.id) { if (s.state === 2 || t.state !== 0) this.drop(`t:${t.id}`); else this.upsert(this.tabDoc(t, s)); }
      }
    }
    for (const t of changed.tabs ?? []) {
      const s = this.spaces.get(t.spaceId);
      if (!s || t.state !== 0) this.drop(`t:${t.id}`); else this.upsert(this.tabDoc(t, s));
    }
  }

  /** Closed tabs from recent snapshots (already deduplicated by the service worker). */
  setSnapshotTabs(list: Array<{ spaceId: string; url: string; title: string; at: number }>): void {
    if (!this.built) return;
    for (const id of this.snapshotIds.keys()) this.drop(id);
    this.snapshotIds = new Map();
    list.forEach((x, i) => {
      const s = this.spaces.get(x.spaceId);
      if (!s) return;
      const doc: SearchDoc = { id: `h:${i}`, kind: 'snapshot', title: displayTitle(x.title, x.url), url: x.url, domain: domainOf(x.url), spaceId: s.id, spaceTitle: s.title, spaceKind: s.spaceKind, archived: s.state === 1, looseKey: looseUrlKey(x.url), at: x.at };
      this.mini.add(doc);
      this.snapshotIds.set(doc.id, s.id);
    });
  }

  setFrecency(rows: Frecency[]): void {
    this.frecency = new Map(rows.map((r) => [r.looseUrlKey, r]));
  }
  bumpFrecency(looseKey: string, now: number): void {
    const f = this.frecency.get(looseKey) ?? { looseUrlKey: looseKey, openCount: 0, lastOpenedAt: 0 };
    this.frecency.set(looseKey, { ...f, openCount: f.openCount + 1, lastOpenedAt: now });
  }

  private allows(d: SearchDoc, f: SearchFilters): boolean {
    if (d.archived && !f.archived) return false;
    if (d.kind === 'tab' && !f.tabs) return false;
    if (d.kind === 'snapshot' && !f.snapshots) return false;
    if (f.work || f.knowledge) return (f.work && d.spaceKind === 'work') || (f.knowledge && d.spaceKind === 'knowledge');
    return true;
  }

  /** `spaceId` limits the search to one Space before the limit is applied, so other Spaces cannot crowd it out. */
  search(query: string, filters: SearchFilters, now: number, limit = 30, spaceId?: string): SearchHit[] {
    this.ensureBuilt();
    const q = query.trim();
    if (!q) return this.mru(filters, now, limit, spaceId);
    const results = this.mini.search(q, {
      filter: (r) => this.allows(r as unknown as SearchDoc, filters) && (!spaceId || (r as unknown as SearchDoc).spaceId === spaceId),
      boostDocument: (_id, _term, stored) => frecencyBoost(this.frecency.get((stored as unknown as SearchDoc).looseKey), now) * ((stored as unknown as SearchDoc).kind === 'snapshot' ? 0.6 : 1),
    });
    return results.slice(0, limit).map((r) => ({ ...(r as unknown as SearchDoc), score: r.score }));
  }

  /** Empty query: the pages and Spaces opened most recently and most often. */
  private mru(filters: SearchFilters, now: number, limit: number, spaceId?: string): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const r of this.mini.search(MiniSearch.wildcard, { filter: (x) => (x as unknown as SearchDoc).kind !== 'snapshot' && this.allows(x as unknown as SearchDoc, filters) && (!spaceId || (x as unknown as SearchDoc).spaceId === spaceId) })) {
      const d = r as unknown as SearchDoc;
      const f = this.frecency.get(d.looseKey);
      const score = (d.kind === 'space' ? d.at : Math.max(d.at, f?.lastOpenedAt ?? 0)) / 1e12 + (frecencyBoost(f, now) - 1);
      if (score > 0) hits.push({ ...d, score });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  get size(): number { return this.mini.documentCount; }

  /** The indexed document of a saved tab, for a match the Mac app found by meaning. */
  tabHit(tabId: string, filters: SearchFilters, spaceId?: string): SearchDoc | undefined {
    if (!this.built || !this.mini.has(`t:${tabId}`)) return undefined;
    const doc = { id: `t:${tabId}`, ...(this.mini.getStoredFields(`t:${tabId}`) as Omit<SearchDoc, 'id'>) };
    return this.allows(doc, filters) && (!spaceId || doc.spaceId === spaceId) ? doc : undefined;
  }
}

/**
 * Keyword results and the Mac app's matches by meaning, fused by reciprocal rank: each list gives a
 * result 1 / (k + rank), and the sums decide the order. A result in both lists rises; one found only
 * by meaning is marked so. `docFor` supplies the document of a meaning match (and may refuse it,
 * for a tab the filters hide or one that is gone). With no meaning matches the keyword list comes
 * back untouched, in its own order.
 */
export function mergeSemanticHits(keyword: SearchHit[], semantic: SemanticHit[], docFor: (tabId: string) => SearchDoc | undefined, limit = 40, rrfK = RRF_K): SearchHit[] {
  if (semantic.length === 0) return keyword;
  const fused = new Map<string, { hit: SearchHit; score: number; first: number }>();
  keyword.slice(0, RRF_CANDIDATE_LIMIT).forEach((hit, rank) => fused.set(hit.id, { hit, score: 1 / (rrfK + rank + 1), first: rank }));
  let rank = 0;
  for (const s of semantic.slice(0, RRF_CANDIDATE_LIMIT)) {
    const id = `t:${s.tabId}`;
    const known = fused.get(id);
    if (known) { known.score += 1 / (rrfK + ++rank); continue; }
    const doc = docFor(s.tabId);
    if (!doc) continue; // not counted, so a hidden tab does not push the ones after it down
    fused.set(id, { hit: { ...doc, score: 0, byMeaning: true }, score: 1 / (rrfK + ++rank), first: keyword.length + rank });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || a.first - b.first).slice(0, limit).map((x) => ({ ...x.hit, score: x.score }));
}
