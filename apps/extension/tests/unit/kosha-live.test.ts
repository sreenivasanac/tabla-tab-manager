import { describe, expect, it } from 'vitest';
import { installed, namedSpace, rpc, urls, type World } from './harness';
import { flush } from './phase2-helpers';

// The one check that uses a real Kosha server: the extension's own mirror posts to it and the
// result is read back through Kosha's API. It runs only when a server is named:
//   KOSHA_LIVE_URL=http://127.0.0.1:8765 KOSHA_LIVE_TOKEN=<api token> pnpm vitest run tests/unit/kosha-live.test.ts
// Point it at a throwaway server (Kosha's own test database), never at a library that is in use.
const LIVE = process.env.KOSHA_LIVE_URL;
const TOKEN = process.env.KOSHA_LIVE_TOKEN ?? '';

describe.skipIf(!LIVE)('Tabla to a real Kosha server', () => {
  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${LIVE}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(init?.headers ?? {}) } });
    return res.status === 204 ? undefined : res.json();
  };
  const titles = async (archived = false) => ((await api(`/api/items?archived=${archived}&limit=100`)).items as Array<{ id: number; title: string }>);
  /** The mirror's timers run on the test clock; its requests are real. Wait for both. */
  async function until(w: World, done: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
      await flush(w);
      if (await done()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the Kosha server did not reach the expected state');
  }

  it('a Knowledge Space is mirrored, its closed tab and then the whole Space archived, and a manual archive in Kosha survives', async () => {
    const w = await installed();
    w.fx.fetchHandler = (url, init) => fetch(url, init); // the real network, for this test only
    const origin = new URL(LIVE!);
    w.fx.grantedOrigins.add(`${origin.protocol}//${origin.hostname}/*`);
    const name = `Live ${Date.now()}`;
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: TOKEN, koshaUrl: LIVE! });
    expect(await rpc(w.engine, { type: 'KOSHA_TEST_CONNECTION' })).toEqual({ state: 'connected' });

    const s = await namedSpace(w, name, urls(name.replace(' ', '-').toLowerCase(), 3));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    const tabs = await w.engine.lib.tabsOf(s.spaceId);
    const mine = (list: Array<{ id: number; title: string }>) => list.filter((i) => tabs.some((t) => t.title === i.title));
    await until(w, async () => mine(await titles()).length === 3);

    // A tab closed in Tabla is archived in Kosha once the undo window has passed.
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [tabs[0]!.id] });
    await w.fx.advance(8_200);
    await until(w, async () => mine(await titles(true)).length === 1);
    expect(mine(await titles(true)).map((i) => i.title)).toEqual([tabs[0]!.title]);

    // The person archives another one in Kosha itself.
    const byHand = mine(await titles()).find((i) => i.title === tabs[1]!.title)!;
    await api(`/api/items/${byHand.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) });

    // Back to Work: the whole Space leaves Kosha.
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await until(w, async () => mine(await titles()).length === 0);
    // Knowledge again: what Tabla archived returns (the two tabs still open); the one archived by hand stays archived.
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    await until(w, async () => mine(await titles()).length === 1);
    expect(mine(await titles()).map((i) => i.title)).toEqual([tabs[2]!.title]);
    expect(mine(await titles(true)).map((i) => i.title).sort()).toEqual([tabs[0]!.title, tabs[1]!.title].sort());
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha).toMatchObject({ state: 'connected', pending: 0 });
  }, 30_000);
});
