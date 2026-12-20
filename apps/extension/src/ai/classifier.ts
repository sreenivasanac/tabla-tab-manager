import type { Space, TabRecord } from '@tabla/shared-schema';

/** A short fingerprint of a Space's tabs: the AI looks again only when this changes. */
export function tabsKey(tabs: Array<Pick<TabRecord, 'looseUrlKey'>>): string {
  let h = 5381;
  for (const key of tabs.map((t) => t.looseUrlKey).sort()) for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  return `${tabs.length}:${(h >>> 0).toString(36)}`;
}

/**
 * The next Space the free on-Mac AI should sort into Work or Knowledge: active, named, never typed
 * by a person or the AI, with tabs, and not already looked at as it is now. Unsaved windows and
 * archived Spaces are never classified.
 */
export function nextToClassify(spaces: Space[], tabsOf: (spaceId: string) => TabRecord[]): Space | undefined {
  return spaces.find((s) => {
    if (s.state !== 0 || s.isTemporary || s.spaceKindSource !== 'default') return false;
    const tabs = tabsOf(s.id);
    return tabs.length > 0 && s.spaceKindCheckedKey !== tabsKey(tabs);
  });
}
