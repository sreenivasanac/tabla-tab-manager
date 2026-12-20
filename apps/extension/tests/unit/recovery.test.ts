import { describe, expect, it } from 'vitest';
import { homeTabs, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, unsavedClosed, urls, type World } from './harness';

const saved = async (w: World) => (await w.engine.lib.all('tabs')).filter((t) => t.state === 0).length;
const boundTitles = async (w: World) => {
  const all = await spaces(w.engine);
  return [...w.engine.bindings.values()].map((b) => all.find((s) => s.id === b.spaceId)!.title).sort();
};

/** A and B open in windows, C and D live in the Vault. */
async function withVault() {
  const w = await installed();
  const a = await namedSpace(w, 'A', urls('a', 4));
  const b = await namedSpace(w, 'B', urls('b', 3));
  const c = await namedSpace(w, 'C', urls('c', 3));
  const d = await namedSpace(w, 'D', urls('d', 2));
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
  await w.fx.settle();
  // c's window shows A (C to the Vault), d's window shows B (D to the Vault).
  await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: c.windowId, targetSpaceId: a.spaceId });
  await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: d.windowId, targetSpaceId: b.spaceId });
  await w.fx.settle();
  return { w, a, b, c, d, winA: c.windowId, winB: d.windowId };
}

describe('B2: extension reload or update', () => {
  it('keeps bindings and the Vault with no quiet period and no duplicate tabs', async () => {
    const { w, a, b, c, d, winA, winB } = await withVault();
    const tabIds = w.fx.allTabs().map((t) => t.id).sort();
    w.fx.reloadExtension();
    const t0 = w.fx.clock.t;
    const engine = await startWorker(w.fx, w.db);
    const w2 = { ...w, engine };
    expect(w.fx.clock.t - t0).toBeLessThan(1000); // no 4-10 s restart freeze
    expect(engine.restoring).toBe(false);
    expect(engine.bindings.get(winA)?.spaceId).toBe(a.spaceId);
    expect(engine.bindings.get(winB)?.spaceId).toBe(b.spaceId);
    expect([...engine.vaultTabs.values()].filter((e) => e.spaceId === c.spaceId)).toHaveLength(3);
    expect([...engine.vaultTabs.values()].filter((e) => e.spaceId === d.spaceId)).toHaveLength(2);
    expect(w.fx.allTabs().map((t) => t.id).sort()).toEqual(tabIds); // 0 duplicates, 0 closed
    expect(await saved(w2)).toBe(12);
    // And the Vault still works: C comes back live.
    await rpc(engine, { type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: c.spaceId });
    await w.fx.settle();
    expect(pages(w2, winA)).toEqual(urls('c', 3));
    expect(await saved(w2)).toBe(12);
  });

  it('moves unclaimed pages out of the Vault without closing any, and drops mappings to tabs that are gone', async () => {
    const { w, c, winA } = await withVault();
    w.fx.reloadExtension();
    // While the worker was down: a stray tab landed in the Vault and one Vault tab was closed.
    const vault = w.fx.windows.get(w.engine.vaultWindowId!)!;
    const stray = await w.fx.api.tabs.create({ windowId: vault.id, url: u('stray') });
    const savedStray = await w.fx.api.tabs.create({ windowId: vault.id, url: u('a/0') }); // a copy of a page that is saved
    const gone = vault.tabs.find((t) => t.url === u('c/0'))!;
    vault.tabs = vault.tabs.filter((t) => t !== gone);
    const engine = await startWorker(w.fx, w.db);
    expect(w.fx.tab(savedStray.id)).toBeDefined(); // a copy of a saved page is still not the Vault's to close
    expect(w.fx.tab(savedStray.id)!.windowId).not.toBe(vault.id);
    expect(w.fx.tab(stray.id)).toBeDefined(); // the only copy of that page: kept, in a window of its own
    expect(w.fx.tab(stray.id)!.windowId).not.toBe(vault.id);
    expect(engine.vaultTabs.has(gone.id)).toBe(false);
    expect(await tabUrls(engine, c.spaceId)).toEqual(urls('c', 3)); // the saved tab is untouched
    await rpc(engine, { type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: c.spaceId });
    await w.fx.advance(2000);
    expect(await tabUrls(engine, c.spaceId)).toEqual(urls('c', 3));
  });
});

describe('B1: browser restart', () => {
  it('waits for session restore to go quiet, closes the restored Vault window, re-binds every window', async () => {
    const { w, a, b, c, d } = await withVault();
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    const w2 = { ...w, engine };
    expect(engine.restoring).toBe(true);
    // During the freeze nothing is persisted, even though tabs are "changing".
    const hlcBefore = engine.lib.libraryHlc();
    const anyWin = [...w.fx.windows.values()].find((x) => x.tabs.some((t) => t.url === u('a/0')))!;
    await w.fx.userOpenTab(anyWin.id, u('a/0'));
    await w.fx.userCloseTab(anyWin.tabs.at(-1)!.id);
    await w.fx.advance(2000);
    await engine.saveWindow(anyWin.id, 'forced', true); // even a direct save is refused while frozen
    expect(engine.lib.libraryHlc()).toBe(hlcBefore);
    expect(await rpc(engine, { type: 'GET_STATE' })).toMatchObject({ runtime: { restoring: true } });
    expect((await engine.handleMessage({ type: 'CLOSE_SPACE', spaceId: a.spaceId }))).toMatchObject({ ok: false, code: 'RECOVERING' });
    await w.fx.advance(4000);
    expect(engine.restoring).toBe(false);
    expect(await boundTitles(w2)).toEqual(['A', 'B']);
    // The restored Vault window is gone: IndexedDB is the authority, so there are no orphan tabs.
    expect(w.fx.allTabs().filter((t) => t.url.includes('/vault.html'))).toHaveLength(0);
    expect(w.fx.allTabs().filter((t) => /\/(c|d)\//.test(t.url))).toHaveLength(0);
    expect(engine.vaultTabs.size).toBe(0);
    for (const [s, n] of [[a, 4], [b, 3], [c, 3], [d, 2]] as const) expect(await tabUrls(engine, s.spaceId)).toHaveLength(n);
    for (const b2 of engine.bindings.values()) expect(homeTabs(w2, b2.windowId)).toMatchObject([{ pinned: true, index: 0 }]);
    expect(await unsavedClosed(engine)).toHaveLength(0);
  });

  it('a restart that arrives without onStartup (every known window id is gone) still takes the restart path', async () => {
    const { w, a, b, c } = await withVault();
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db); // no startup event: looks like an extension reload
    expect(engine.restoring).toBe(true);
    expect((await engine.handleMessage({ type: 'CLOSE_SPACE', spaceId: a.spaceId }))).toMatchObject({ ok: false, code: 'RECOVERING' });
    await w.fx.advance(4000);
    expect(engine.restoring).toBe(false);
    expect(await boundTitles({ ...w, engine })).toEqual(['A', 'B']);
    expect(w.fx.allTabs().filter((t) => t.url.includes('/vault.html') || /\/(c|d)\//.test(t.url))).toHaveLength(0);
    expect(await tabUrls(engine, c.spaceId)).toEqual(urls('c', 3));
    expect(await tabUrls(engine, b.spaceId)).toEqual(urls('b', 3));
    expect(await unsavedClosed(engine)).toHaveLength(0);
  });

  it('a restore that is still producing tabs after 10 s shows recoveryPending and stays frozen', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 6));
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    const win = [...w.fx.windows.values()].find((x) => x.tabs.some((t) => t.url === u('a/0')))!;
    for (let i = 0; i < 6; i++) { await w.fx.userNavigate(win.tabs.at(-1)!.id, u(`a/5?load=${i}`)); await w.fx.advance(2000); }
    expect(engine.restoring).toBe(true);
    expect(engine.recoveryPending).toBe(true);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 6)); // not overwritten by the half-restored window
    await w.fx.userNavigate(win.tabs.at(-1)!.id, u('a/5'));
    await w.fx.advance(4000);
    expect(engine.restoring).toBe(false);
    expect(engine.recoveryPending).toBe(false);
    expect(engine.bindings.get(win.id)?.spaceId).toBe(a.spaceId);
  });

  it('the startup deadline is durable: a worker that dies mid-freeze finishes it when it wakes', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 5));
    w.fx.restartBrowser();
    await startWorker(w.fx, w.db, { startup: true });
    expect(w.fx.session.startup).toBeDefined();
    expect(w.fx.alarmsMap.has('tabla:startup-deadline')).toBe(true);
    w.fx.killWorker(); // timers are gone
    const engine = await startWorker(w.fx, w.db);
    expect(engine.restoring).toBe(true);
    await w.fx.advance(10_000); // the alarm fires
    expect(engine.restoring).toBe(false);
    expect([...engine.bindings.values()].map((b) => b.spaceId)).toEqual([a.spaceId]);
  });

  it('one stray tab from a Space never hijacks it after a restart', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 10));
    const dragged = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/3'))!;
    await w.fx.userDragOut(dragged.id);
    // Restart before Tabla has classified the new window.
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(4000);
    const big = [...w.fx.windows.values()].find((x) => x.tabs.length > 5)!;
    const small = [...w.fx.windows.values()].find((x) => x.tabs.some((t) => t.url === u('a/3')))!;
    expect(engine.bindings.get(big.id)?.spaceId).toBe(a.spaceId);
    expect(engine.bindings.get(small.id)?.spaceId).not.toBe(a.spaceId);
  });

  it('lazy restart: a 78-tab Space with 16 tabs loaded re-binds and keeps its 62 waiting tabs', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Big' });
    await w.engine.lib.commit((wr) => { urls('big', 78).forEach((url, i) => wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.t, spaceId, { url, order: i }))); });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: spaceId });
    await w.fx.advance(3000);
    await w.fx.userCloseWindow(w.engine.vaultWindowId!); // keep the restart simple: only the Big window
    await w.fx.advance(2000);
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(4000);
    const b = [...engine.bindings.values()][0]!;
    expect(b.spaceId).toBe(spaceId);
    expect(b.deferredTabIds).toHaveLength(62);
    expect(b.shrink).toBeUndefined();
    expect(await tabUrls(engine, spaceId)).toEqual(urls('big', 78));
  });

  it('windows open before any adoption stay unmanaged across a restart', async () => {
    const { FakeChrome } = await import('../fake-chrome');
    const { freshDb } = await import('./harness');
    const fx = new FakeChrome();
    await fx.userOpenWindow(urls('x', 3));
    const db = freshDb();
    await startWorker(fx, db);
    fx.restartBrowser();
    const engine = await startWorker(fx, db, { startup: true });
    await fx.advance(4000);
    expect(engine.bindings.size).toBe(0);
    expect(await spaces(engine)).toHaveLength(0);
    expect(engine.firstRunOffer?.dismissed).toBe(false);
  });
});

describe('window close and the OS-shutdown burst', () => {
  it('a normal single-window close is final within 2 s and the Space can be reopened within 5 s', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const b = await namedSpace(w, 'B', urls('b', 2));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(1500);
    expect(w.engine.windowOfSpace(a.spaceId)).toBeUndefined();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 3));
    await w.fx.advance(1000);
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: b.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(pages(w, res.windowId)).toEqual(urls('a', 3));
    expect(await unsavedClosed(w.engine)).toHaveLength(0);
  });

  it('an RPC ends the freeze early when another window is still alive', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const b = await namedSpace(w, 'B', urls('b', 2));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.settle();
    expect(w.engine.windowOfSpace(a.spaceId)).toBe(a.windowId); // still held
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: b.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(res.windowId).toBe(b.windowId);
    expect(pages(w, b.windowId)).toEqual(urls('a', 3));
  });

  it('quitting the browser (3 windows close in a burst) marks nothing closed, and the restart re-binds all 3', async () => {
    const w = await installed();
    await w.fx.userCloseWindow(w.win);
    await w.fx.advance(2000);
    const made = [await namedSpace(w, 'A', urls('a', 3)), await namedSpace(w, 'B', urls('b', 3)), await namedSpace(w, 'C', urls('c', 3))];
    const snapshot = [...w.fx.windows.values()].map((x) => ({ ...x, tabs: x.tabs.map((t) => ({ ...t })) }));
    w.fx.shuttingDown = true;
    for (const s of made) await w.fx.userCloseWindow(s.windowId);
    await w.fx.advance(1500);
    await w.fx.advance(10_000);
    // No normal window is alive: every Space is still bound, none marked closed.
    expect(w.engine.bindings.size).toBe(3);
    expect((await spaces(w.engine)).every((s) => !s.closedAt)).toBe(true);
    expect(w.fx.session.shutdown).toBeDefined();
    // The process dies; next launch restores the three windows.
    w.fx.shuttingDown = false;
    for (const x of snapshot) w.fx.windows.set(x.id, x as never);
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(4000);
    expect(await boundTitles({ ...w, engine })).toEqual(['A', 'B', 'C']);
    expect(await unsavedClosed(engine)).toHaveLength(0);
    expect(await saved({ ...w, engine })).toBe(9);
  });

  it('with every window closed but the browser still running, the freeze ends at its 30 s deadline', async () => {
    const w = await installed();
    await w.fx.userCloseWindow(w.win);
    await w.fx.advance(2000);
    const a = await namedSpace(w, 'A', urls('a', 3));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(20_000);
    expect(w.engine.bindings.size).toBe(1);
    await w.fx.advance(10_000);
    expect(w.engine.bindings.size).toBe(0);
    expect((await spaces(w.engine))[0]!.closedAt).toBeGreaterThan(0);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 3));
  });

  it('the worker dying during the freeze does not lose the pending close', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const temp = await w.fx.userOpenWindow([u('news/1')]);
    await w.fx.advance(4000);
    await w.fx.userCloseWindow(temp);
    await w.fx.settle();
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(2000);
    await w.fx.userOpenTab(a.windowId, u('a/new')); // any later event re-checks the deadline
    await w.fx.settle();
    expect(engine.bindings.has(temp)).toBe(false);
    expect(await unsavedClosed(engine)).toHaveLength(1);
  });
});

describe('WAL: worker death in the middle of a switch', () => {
  it('rolls the switch back on the next wake with zero saved tabs lost', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 4));
    const b = await namedSpace(w, 'B', urls('b', 3));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await w.fx.settle();
    // Die after two of A's tabs have been moved to the Vault.
    let moves = 0;
    const realMove = w.fx.api.tabs.move;
    w.fx.api.tabs.move = (async (...args: Parameters<typeof realMove>) => { if (++moves === 3) { w.fx.killWorker(); return new Promise(() => undefined) as never; } return realMove(...args); }) as typeof realMove;
    void w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    for (let i = 0; i < 300 && moves < 3; i++) await new Promise((r) => setImmediate(r));
    expect(moves).toBe(3);
    w.fx.api.tabs.move = realMove;
    expect((await w.engine.lib.db.getAll('wal')).filter((r) => r.status === 'pending')).toHaveLength(1);
    w.fx.locks = new (w.fx.locks.constructor as new () => typeof w.fx.locks)(); // the dead worker's locks are released
    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(2000);
    expect((await engine.lib.db.getAll('wal')).filter((r) => r.status === 'pending')).toHaveLength(0);
    expect(engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 4));
    expect(await tabUrls(engine, b.spaceId)).toEqual(urls('b', 3));
    // B's half-arrived tabs were closed; A's two missing tabs wait as "not loaded yet".
    expect(pages({ ...w, engine }, a.windowId).filter((x) => x.includes('/b/'))).toHaveLength(0);
    expect(engine.bindings.get(a.windowId)!.deferredTabIds).toHaveLength(2);
    expect(engine.fences.size).toBe(0);
  });
});
