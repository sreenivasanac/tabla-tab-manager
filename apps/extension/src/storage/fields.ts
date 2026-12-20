import { monotonicFactory } from 'ulid';
import { MAX_TITLE_LENGTH, MAX_URL_LENGTH, looseUrlKey, redactShareKey, strictUrlKey, type Space, type SpaceColor, type SpaceGroup, type TabRecord } from '@tabla/shared-schema';

// Field builders for new entities. ULIDs are monotonic, so ids minted in the same millisecond
// still sort in creation order.
const nextUlid = monotonicFactory();
export const newId = (now: number) => nextUlid(now);

type New<T> = Omit<T, 'hlc' | 'fieldHlcs'>;

export function spaceFields(now: number, f: { title: string; groupId?: string | null; color?: SpaceColor; isTemporary?: boolean; spaceKind?: Space['spaceKind']; spaceKindSource?: Space['spaceKindSource']; order?: number; state?: 0 | 1 }): New<Space> {
  return {
    id: newId(now), state: f.state ?? 0, groupId: f.groupId ?? null, title: f.title, color: f.color ?? 'neutral', order: f.order ?? now,
    // Every Space starts as Work. Until a person (or, later, the AI) picks a kind, the source says so.
    isTemporary: f.isTemporary ?? false, spaceKind: f.spaceKind ?? 'work', spaceKindSource: f.spaceKindSource ?? (f.spaceKind ? 'user' : 'default'),
    koshaSyncEnabled: false, activeTabId: null, lastOpenedAt: now, createdAt: now,
  };
}

export function tabFields(now: number, spaceId: string, f: { url: string; title?: string; order: number; pinned?: boolean; pinnedScope?: 'window' | 'space'; tabGroupId?: string; splitViewPairId?: string; favIconUrl?: string; keepRunning?: boolean; importedFrom?: 'workona-resource' }): New<TabRecord> {
  // Inline data: favicons are never stored; the UI renders icons through /_favicon/.
  const fav = f.favIconUrl && !f.favIconUrl.startsWith('data:') && f.favIconUrl.length < 2048 ? f.favIconUrl : undefined;
  // An over-long address is never cut (that would save a different address): callers skip those tabs.
  if (f.url.length > MAX_URL_LENGTH) throw new RangeError('address too long to save');
  const url = redactShareKey(f.url);
  return {
    id: newId(now), state: 0, spaceId, url, strictUrlKey: strictUrlKey(url), looseUrlKey: looseUrlKey(url), title: redactShareKey(f.title ?? '').slice(0, MAX_TITLE_LENGTH),
    order: f.order, pinned: f.pinned ?? false, pinnedScope: f.pinnedScope ?? 'window', keepRunning: f.keepRunning ?? false, lastActiveAt: 0,
    ...(f.tabGroupId ? { tabGroupId: f.tabGroupId } : {}), ...(f.splitViewPairId ? { splitViewPairId: f.splitViewPairId } : {}), ...(fav ? { favIconUrl: fav } : {}), ...(f.importedFrom ? { importedFrom: f.importedFrom } : {}),
  };
}

export function groupFields(now: number, title: string, order: number): New<SpaceGroup> {
  return { id: newId(now), state: 0, title, order, collapsed: false };
}
