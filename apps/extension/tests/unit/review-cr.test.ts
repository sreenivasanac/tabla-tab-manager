import { describe, expect, it } from 'vitest';
import { namedSpace, pages, rpc, u, urls } from './harness';
import { connectKosha, fakeKosha, flush, knowledge, withCompanion } from './phase2-helpers';
import { installed } from './harness';

// Checks for defects found by the CodeRabbit review of Phase 2. Each failed before its fix.
const OTHER = 'https://kosha-two.example.com';
const turn = async (until: () => boolean = () => false) => { for (let i = 0; i < 300 && !until(); i++) await new Promise((r) => setImmediate(r)); };

describe('one batch that moves tabs between several open Spaces', () => {
  it('moves each live page once: a tab coming into a window is not also opened there afresh', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    const b = await namedSpace(w, 'Beta', urls('b', 2));
    const c = await namedSpace(w, 'Gamma', urls('c', 2));
    await w.fx.advance(2_000); await flush(w);
    const [fromA, fromC] = [(await w.engine.lib.tabsOf(a.spaceId))[0]!, (await w.engine.lib.tabsOf(c.spaceId))[0]!];
    const tabsBefore = [...w.fx.windows.values()].flatMap((win) => win.tabs).length;
    // Alpha gives a tab to Beta and gets one from Gamma, in one change.
    expect(await w.companion.ask('mcp.request', { action: 'apply', ops: [
      { op: 'move_tabs', tabIds: [fromA.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId },
      { op: 'move_tabs', tabIds: [fromC.id], fromSpaceId: c.spaceId, toSpaceId: a.spaceId },
    ] })).toMatchObject({ ok: true });
    await w.fx.advance(2_000); await flush(w);
    expect(pages(w, a.windowId).sort()).toEqual([u('a/1'), u('c/0')].sort());
    expect(pages(w, b.windowId).sort()).toEqual([u('a/0'), ...urls('b', 2)].sort());
    expect(pages(w, c.windowId)).toEqual([u('c/1')]);
    expect([...w.fx.windows.values()].flatMap((win) => win.tabs).length).toBe(tabsBefore); // moved, none opened or closed
    expect((await w.engine.lib.tabsOf(a.spaceId)).map((t) => t.url).sort()).toEqual([u('a/1'), u('c/0')].sort());
  });
});

describe('a batch in which one tab will not close', () => {
  it('still brings every other Space in line: a tab moved to a Space that is not open is not lost', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    const c = await namedSpace(w, 'Gamma', urls('c', 2));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId }); // Gamma's tabs are saved, not open
    await w.fx.advance(2_000); await flush(w);
    const [closing, moving] = [(await w.engine.lib.tabsOf(a.spaceId))[0]!, (await w.engine.lib.tabsOf(c.spaceId))[0]!];
    w.fx.failNext('tabs.remove', 'Unexpected failure', 1);
    // Alpha closes a tab (the browser refuses), and Beta is given a tab from Gamma.
    const res = await w.companion.ask('mcp.request', { action: 'apply', ops: [
      { op: 'close_tabs', spaceId: a.spaceId, tabIds: [closing.id] },
      { op: 'move_tabs', tabIds: [moving.id], fromSpaceId: c.spaceId, toSpaceId: b.spaceId },
    ] });
    expect(res).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(3_000); await flush(w);
    // The tab that would not close is still saved; the moved tab is in Beta, saved and open.
    expect((await w.engine.lib.get('tabs', closing.id))!.state).toBe(0);
    expect(await w.engine.lib.get('tabs', moving.id)).toMatchObject({ state: 0, spaceId: b.spaceId });
    expect(pages(w, b.windowId).sort()).toEqual([u('b/0'), u('c/0')].sort());
  });
});

describe('the Kosha mirror', () => {
  it('a tab closed just before syncing was paused is still archived once syncing is on again', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[0]!.id] });
    await w.fx.advance(2_000);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaAutoSync: false } });
    await w.fx.advance(30_000); await flush(w);
    expect(kosha.ofKind('space_archive_items')).toEqual([]); // paused: nothing goes out
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaAutoSync: true } });
    await w.fx.advance(40_000); await flush(w);
    expect(kosha.ofKind('space_archive_items').map((p) => p.body.payload.items.map((i: any) => i.tabId))).toEqual([[s.tabs[0]!.id]]);
  });

  it('a send being put together when the server is changed is never posted to the new server', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    w.fx.grantedOrigins.add(`${OTHER}/*`);
    kosha.posts.length = 0;
    // The rename's send is building its envelope (an atomic read of spaces+tabs) when the address and token change.
    const txOrig = w.engine.lib.db.transaction.bind(w.engine.lib.db);
    let release: () => void = () => undefined;
    let held = false;
    (w.engine.lib.db as any).transaction = (stores: unknown, mode: unknown) => {
      const tx = txOrig(stores as never, mode as never);
      if (mode === 'readonly' && Array.isArray(stores) && stores.includes('spaces') && stores.includes('tabs') && armed && !held && kosha.posts.length === 0) {
        const objOrig = tx.objectStore.bind(tx);
        (tx as any).objectStore = (name: string) => {
          const os = objOrig(name as never);
          if (name !== 'spaces') return os;
          const getOrig = os.get.bind(os);
          (os as any).get = async (key: string) => {
            if (key === s.spaceId && !held) { held = true; await new Promise<void>((r) => { release = r; }); }
            return getOrig(key as never);
          };
          return os;
        };
      }
      return tx;
    };
    let armed = false;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'For the old server' } });
    armed = true;
    void w.engine.integrations.kosha.sweep();
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Still the old server' } });
    await turn(() => held);
    expect(held).toBe(true);
    (w.engine.lib.db as any).transaction = txOrig;
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'second-token', koshaUrl: OTHER });
    release();
    await w.fx.advance(20_000); await flush(w);
    const toNew = kosha.posts.filter((p) => p.url.startsWith(OTHER));
    expect(toNew.filter((p) => p.body.payload.spaceId === s.spaceId && /old server/.test(p.body.payload.spaceTitle) && p.auth === 'Bearer second-token')).toEqual([]);
  });
});

describe('"Back up now" after the Mac app missed a change', () => {
  it('sends the whole library first, and is refused if the Mac app still does not take it', async () => {
    const w = await withCompanion((c) => { c.handlers['backup.write'] = () => ({ at: 1, path: '/tmp/x/latest.json', bytes: 10 }); });
    const s = await namedSpace(w, 'Old', urls('o', 1));
    await w.fx.advance(2_000); await flush(w);
    const taken = w.companion.handlers['library.delta']!;
    w.companion.handlers['library.delta'] = () => { throw new Error('disk full'); };
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Changed' } });
    await w.fx.advance(700); await flush(w); // the delta went out and was refused; nothing is waiting to be sent
    w.companion.handlers['library.delta'] = taken;
    const mark = w.companion.received.length;
    await rpc(w.engine, { type: 'COMPANION_BACKUP_NOW' });
    const after = w.companion.received.slice(mark).filter((m) => m.type === 'library.syncSnapshot' || m.type === 'backup.write');
    expect(after.map((m) => m.type)).toEqual(['library.syncSnapshot', 'backup.write']);
    expect(after[0]!.payload.backup.spaces.find((x: any) => x.id === s.spaceId).title).toBe('Changed');
  });
});
