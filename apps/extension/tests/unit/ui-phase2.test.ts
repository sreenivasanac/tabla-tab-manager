import { describe, expect, it } from 'vitest';
import type { LibraryView, SemanticHit, Space, TabRecord } from '@tabla/shared-schema';
import { DEFAULT_FILTERS, SearchIndex, mergeSemanticHits, type SearchHit } from '../../src/search';
import { saveSecret, type SaveDeps } from '../../src/ui/phase2/secrets';
import { ANTHROPIC_ENDPOINT, JEV_ENDPOINT } from '@tabla/shared-schema';
// The two provider sites, as the origin patterns the browser is asked for.
const CLAUDE_SITE = `${new URL(ANTHROPIC_ENDPOINT).origin}/*`;
const JEV_SITE = `${new URL(JEV_ENDPOINT).origin}/*`;
void CLAUDE_SITE; void JEV_SITE;

describe('saving a key asks for the site first', () => {
  function deps(granted: boolean | 'throws', sendFails?: string) {
    const calls: string[] = [];
    const d: SaveDeps = {
      request: (origins) => { calls.push(`request:${origins.join(',')}`); return granted === 'throws' ? Promise.reject(new Error('This function must be called during a user gesture')) : Promise.resolve(granted); },
      send: async (req) => { calls.push(`send:${req.type}:${(req as { name: string }).name}`); if (sendFails) throw new Error(sendFails); return { anthropic: true, jev: false, kosha: false }; },
    };
    return { d, calls };
  }

  it('the permission prompt is requested synchronously, before anything is sent to the service worker', async () => {
    const { d, calls } = deps(true);
    const pending = saveSecret(d, 'anthropic', 'sk-ant-x');
    // Still inside the click: the request has been made, and nothing else has happened yet.
    expect(calls).toEqual([`request:${CLAUDE_SITE}`]);
    expect(await pending).toEqual({ ok: true, status: { anthropic: true, jev: false, kosha: false } });
    expect(calls).toEqual([`request:${CLAUDE_SITE}`, 'send:SAVE_SECRET_CONFIG:anthropic']);
  });

  it('asks for exactly the site the key is for: the Kosha address the person typed, as an origin pattern', async () => {
    for (const [name, url, origin] of [['jev', undefined, JEV_SITE], ['kosha', ' https://kosha.example.com/app?x=1 ', 'https://kosha.example.com/*'], ['kosha', 'http://localhost:8000', 'http://localhost/*']] as const) {
      const { d, calls } = deps(true);
      await saveSecret(d, name, 'v', url);
      expect(calls[0]).toBe(`request:${origin}`);
    }
  });

  it('when the person says no, nothing is sent and nothing is saved', async () => {
    const { d, calls } = deps(false);
    expect(await saveSecret(d, 'kosha', 'tok', 'https://kosha.example.com')).toMatchObject({ ok: false, reason: 'denied' });
    expect(calls).toEqual(['request:https://kosha.example.com/*']);
    const thrown = deps('throws');
    expect(await saveSecret(thrown.d, 'anthropic', 'k')).toMatchObject({ ok: false, reason: 'denied' });
    expect(thrown.calls.length).toBe(1);
  });

  it('an address that is not https (or local http) never reaches the prompt', async () => {
    for (const url of ['http://kosha.example.com', 'kosha', '', undefined]) {
      const { d, calls } = deps(true);
      expect(await saveSecret(d, 'kosha', 'tok', url)).toMatchObject({ ok: false, reason: 'bad-address' });
      expect(calls).toEqual([]);
    }
  });

  it('a refusal from the service worker (the permission is missing after all) is reported, not swallowed', async () => {
    const { d } = deps(true, 'Tabla needs your permission to reach api.anthropic.com.');
    expect(await saveSecret(d, 'anthropic', 'k')).toEqual({ ok: false, reason: 'failed', message: 'Tabla needs your permission to reach api.anthropic.com.' });
  });
});

describe('hybrid search merge', () => {
  const hit = (id: string, kind: SearchHit['kind'] = 'tab'): SearchHit => ({ id: kind === 'tab' ? `t:${id}` : `s:${id}`, kind, tabId: kind === 'tab' ? id : undefined, title: id, url: '', domain: '', spaceId: 's', spaceTitle: 'S', spaceKind: 'work', archived: false, looseKey: id, at: 0, score: 1 });
  const sem = (tabId: string): SemanticHit => ({ tabId, spaceId: 's', score: 0.03 });
  const docFor = (tabId: string) => (tabId === 'hidden' ? undefined : hit(tabId));

  it('with k = 60, a result in both lists outranks one that tops a single list', () => {
    // Keyword: a, b, c. Meaning: c, d. c scores 1/63 + 1/61; a 1/61; b and d 1/62 each (keyword first on a tie).
    const merged = mergeSemanticHits([hit('a'), hit('b'), hit('c')], [sem('c'), sem('d')], docFor);
    expect(merged.map((h) => h.id)).toEqual(['t:c', 't:a', 't:b', 't:d']);
    expect(merged[0]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(merged[1]!.score).toBeCloseTo(1 / 61, 12);
    expect(merged.map((h) => !!h.byMeaning)).toEqual([false, false, false, true]);
  });

  it('finds a tab by meaning when no word matches, and marks it', () => {
    const merged = mergeSemanticHits([], [sem('lamport-hlc')], docFor);
    expect(merged).toMatchObject([{ id: 't:lamport-hlc', byMeaning: true }]);
  });

  it('with the Mac app offline (no meaning matches) the keyword list is returned as it was', () => {
    const keyword = [hit('a'), hit('space1', 'space'), hit('b')];
    expect(mergeSemanticHits(keyword, [], docFor)).toBe(keyword);
  });

  it('keeps spaces and snapshots from the keyword list, skips tabs the filters hide, and respects the limit', () => {
    const merged = mergeSemanticHits([hit('space1', 'space'), hit('a')], [sem('hidden'), sem('z')], docFor, 3);
    expect(merged.map((h) => h.id)).toEqual(['s:space1', 't:z', 't:a']); // z is first by meaning (the hidden tab took no rank), a second by keyword
    expect(mergeSemanticHits(Array.from({ length: 50 }, (_, i) => hit(`k${i}`)), [sem('z')], docFor, 10).length).toBe(10);
  });

  it('the index hands out a tab\'s document only while the filters allow it', () => {
    const space = { id: 's1', state: 1, title: 'Archive', spaceKind: 'work', lastOpenedAt: 0 } as Space;
    const tab = { id: 't1', state: 0, spaceId: 's1', title: 'Lamport timestamps & HLC', url: 'https://papers.example.org/a', looseUrlKey: 'k', lastActiveAt: 0 } as TabRecord;
    const index = new SearchIndex();
    index.setLibrary({ spaceGroups: [], spaces: [space], tabs: [tab], tabGroups: [] } as LibraryView);
    expect(index.tabHit('t1', DEFAULT_FILTERS)).toBeUndefined(); // archived, and Archived is off
    expect(index.tabHit('t1', { ...DEFAULT_FILTERS, archived: true })).toMatchObject({ id: 't:t1', title: 'Lamport timestamps & HLC', spaceTitle: 'Archive' });
    expect(index.tabHit('t1', { ...DEFAULT_FILTERS, archived: true }, 'other')).toBeUndefined();
    expect(index.tabHit('gone', DEFAULT_FILTERS)).toBeUndefined();
  });
});
