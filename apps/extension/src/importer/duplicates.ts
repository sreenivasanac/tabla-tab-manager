import type { DuplicateGroup, TabRecord } from '@tabla/shared-schema';

type TabLike = Pick<TabRecord, 'id' | 'spaceId' | 'strictUrlKey' | 'looseUrlKey' | 'title' | 'url' | 'order'>;

function groupBy(tabs: TabLike[], key: (t: TabLike) => string): TabLike[][] {
  const m = new Map<string, TabLike[]>();
  for (const t of tabs) { const k = `${t.spaceId}\u0000${key(t)}`; const g = m.get(k); if (g) g.push(t); else m.set(k, [t]); }
  return [...m.values()].filter((g) => g.length > 1);
}

/**
 * Duplicates inside each Space. "strict" = the exact same address; "loose" = the same page once
 * scheme, www, tracking parameters and fragments are ignored. The first copy in tab order is
 * kept; the rest are suggested for removal. The same address in two Spaces is not a duplicate.
 */
export function findDuplicates(tabs: TabLike[], spaceId?: string): DuplicateGroup[] {
  const scoped = (spaceId ? tabs.filter((t) => t.spaceId === spaceId) : tabs).slice().sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  const out: DuplicateGroup[] = [];
  const toGroup = (g: TabLike[], match: 'strict' | 'loose', key: string): DuplicateGroup => ({ key, match, spaceId: g[0]!.spaceId, tabs: g.map((t) => ({ id: t.id, title: t.title, url: t.url })), remove: g.slice(1).map((t) => t.id) });
  const strictGroups = groupBy(scoped, (t) => t.strictUrlKey);
  for (const g of strictGroups) out.push(toGroup(g, 'strict', g[0]!.strictUrlKey));
  for (const g of groupBy(scoped, (t) => t.looseUrlKey)) {
    // A loose group that is one strict group was already listed; list it only if it adds copies.
    if (new Set(g.map((t) => t.strictUrlKey)).size > 1) out.push(toGroup(g, 'loose', g[0]!.looseUrlKey));
  }
  return out;
}

/** How many tabs each cleanup level would remove. */
export function countDuplicates(tabs: TabLike[]): { strict: number; loose: number } {
  const extra = (groups: TabLike[][]) => groups.reduce((n, g) => n + g.length - 1, 0);
  return { strict: extra(groupBy(tabs, (t) => t.strictUrlKey)), loose: extra(groupBy(tabs, (t) => t.looseUrlKey)) };
}
