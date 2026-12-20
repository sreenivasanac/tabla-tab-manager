import { describe, expect, it } from 'vitest';
import { FakeChrome } from '../fake-chrome';
import { freshDb, homeTabs, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, unsavedClosed, urls, world } from './harness';

describe('first run', () => {
  it('is keyed on the missing device id: offers to adopt, opens one unpinned Tabla tab, touches nothing else', async () => {
    const fx = new FakeChrome();
    const w1 = await fx.userOpenWindow(urls('a', 3));
    const w2 = await fx.userOpenWindow(urls('b', 2));
    const engine = await startWorker(fx, freshDb());
    const deviceId = await engine.lib.getMeta<string>('deviceId');
    expect(deviceId).toMatch(/^[0-9A-Z]{26}$/);
    expect(engine.firstRunOffer).toMatchObject({ dismissed: false });
    expect(await engine.snaps.globalRows()).toMatchObject([{ reason: 'first-run' }]);
    const home = fx.allTabs().filter((t) => t.url.includes('/home.html'));
    expect(home).toHaveLength(1);
    expect(home[0]).toMatchObject({ pinned: false, windowId: w2 }); // the focused window
    expect(fx.allTabs().filter((t) => t.pinned)).toHaveLength(0);
    expect(engine.bindings.size).toBe(0);
    expect(await spaces(engine)).toHaveLength(0);
    // Pre-existing windows stay unmanaged: activity in them saves nothing.
    await fx.userOpenTab(w1, u('later'));
    await fx.advance(5000);
    expect(await spaces(engine)).toHaveLength(0);
    const state = await rpc(engine, { type: 'GET_STATE' });
    expect(state.runtime.firstRunOffer.windows.map((x: any) => x.tabCount).sort()).toEqual([2, 4]);
    expect(fx.calls.some((c) => c.method === 'storage.session.setAccessLevel')).toBe(true);
  });

  it('a later spurious onInstalled{install} does not repeat first run', async () => {
    const { fx, db, engine } = await world();
    const deviceId = await engine.lib.getMeta('deviceId');
    await rpc(engine, { type: 'DISMISS_FIRST_RUN' });
    fx.killWorker();
    const again = await startWorker(fx, db);
    await fx.ev.installed.emit({ reason: 'install' });
    await fx.settle();
    expect(await again.lib.getMeta('deviceId')).toBe(deviceId);
    expect(again.firstRunOffer?.dismissed).toBe(true);
    expect(await again.snaps.globalRows()).toHaveLength(1);
  });

  it('survives the worker dying between minting the device id and the adoption', async () => {
    const fx = new FakeChrome();
    const w1 = await fx.userOpenWindow(urls('a', 3));
    const db = freshDb();
    await startWorker(fx, db);
    fx.killWorker();
    const engine = await startWorker(fx, db);
    expect(engine.firstRunOffer?.dismissed).toBe(false);
    expect(fx.allTabs().filter((t) => t.url.includes('/home.html'))).toHaveLength(1); // not opened twice
    const { spaceId } = await rpc(engine, { type: 'ADOPT_WINDOW', windowId: w1, title: 'Project A' });
    await fx.settle();
    expect(await tabUrls(engine, spaceId)).toEqual(urls('a', 3));
    expect((await spaces(engine))[0]).toMatchObject({ title: 'Project A', isTemporary: false });
    expect(homeTabs({ fx, db, engine }, w1)).toMatchObject([{ pinned: true, index: 0 }]);
  });

  it('adopting can be undone for 7 days and leaves the window alone again', async () => {
    const fx = new FakeChrome();
    const w1 = await fx.userOpenWindow(urls('a', 3));
    const engine = await startWorker(fx, freshDb());
    const { batchId } = await rpc(engine, { type: 'ADOPT_WINDOW', windowId: w1 });
    await fx.advance(6 * 86_400_000);
    await rpc(engine, { type: 'UNDO_BATCH', batchId });
    expect(await spaces(engine)).toHaveLength(0);
    expect(engine.bindings.size).toBe(0);
    expect(pages({ fx, db: '', engine }, w1)).toEqual(urls('a', 3)); // undo never closes the person's tabs
    await fx.advance(2 * 86_400_000);
    const journal = await rpc(engine, { type: 'LIST_UNDO_JOURNAL' });
    expect(journal).toHaveLength(0); // older than 7 days
  });

  it('after Dismiss the toolbar button still opens Tabla in an unmanaged window', async () => {
    const fx = new FakeChrome();
    const w1 = await fx.userOpenWindow(urls('a', 2));
    const engine = await startWorker(fx, freshDb());
    await rpc(engine, { type: 'DISMISS_FIRST_RUN' });
    const home = fx.allTabs().find((t) => t.url.includes('/home.html'))!;
    await fx.userCloseTab(home.id);
    await fx.settle();
    await fx.ev.actionClicked.emit({ id: fx.windows.get(w1)!.tabs[0]!.id, windowId: w1 });
    await fx.settle();
    expect(homeTabs({ fx, db: '', engine }, w1)).toMatchObject([{ pinned: false, active: true }]);
    expect(engine.bindings.size).toBe(0);
  });
});

describe('new windows and Unsaved', () => {
  it('pins the Home Tab at once and tracks the window as an unnamed session after 4 s', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('news/front'), u('news/ask')]);
    await w.fx.settle();
    expect(homeTabs(w, win)).toMatchObject([{ pinned: true, index: 0 }]);
    await w.fx.advance(1000);
    expect(w.engine.bindings.has(win)).toBe(false);
    await w.fx.advance(3000);
    const b = w.engine.bindings.get(win)!;
    const space = (await spaces(w.engine)).find((s) => s.id === b.spaceId)!;
    expect(space).toMatchObject({ isTemporary: true, title: 'example.com + 1', color: 'neutral' });
    expect(await tabUrls(w.engine, space.id)).toEqual([u('news/front'), u('news/ask')]); // the Home Tab is a fixture, not a saved tab
  });

  it('ignores an empty new-tab window until it shows a real page', async () => {
    const w = await installed();
    await w.fx.advance(4000);
    expect(w.engine.bindings.has(w.win)).toBe(false);
    expect(await spaces(w.engine)).toHaveLength(0);
    await w.fx.userNavigate(w.fx.windows.get(w.win)!.tabs.find((t) => !t.pinned)!.id, u('docs/start'));
    await w.fx.settle();
    expect((await spaces(w.engine))[0]).toMatchObject({ isTemporary: true, title: 'example.com' });
  });

  it('naming an unnamed session keeps it as a Space', async () => {
    const w = await installed();
    const { spaceId } = await namedSpace(w, 'Morning news', [u('news/front')]);
    expect((await spaces(w.engine)).find((s) => s.id === spaceId)).toMatchObject({ title: 'Morning news', isTemporary: false });
  });

  it('closing an unnamed window with a real page files it under Unsaved within about 2 s', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('docs/a'), u('docs/b')]);
    await w.fx.advance(4000);
    await w.fx.userCloseWindow(win);
    await w.fx.advance(1500);
    const closed = await unsavedClosed(w.engine);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ title: 'example.com + 1' });
    expect(closed[0]!.closedAt).toBeGreaterThan(0);
    expect(await tabUrls(w.engine, closed[0]!.id)).toEqual([u('docs/a'), u('docs/b')]);
  });

  it('closing an empty new-tab window creates no Unsaved entry', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([]);
    await w.fx.advance(4000);
    await w.fx.userCloseWindow(win);
    await w.fx.advance(1500);
    expect(await unsavedClosed(w.engine)).toHaveLength(0);
  });

  it('two identical accidental windows dedupe to one Unsaved entry', async () => {
    const w = await installed();
    const first = await w.fx.userOpenWindow([u('shop/cart'), u('shop/item')]);
    const second = await w.fx.userOpenWindow([u('shop/cart'), u('shop/item')]);
    await w.fx.advance(4000);
    expect(w.engine.bindings.get(first)!.spaceId).not.toBe(w.engine.bindings.get(second)!.spaceId);
    await w.fx.userCloseWindow(first);
    await w.fx.advance(1500);
    w.fx.clock.t += 60_000;
    await w.fx.userCloseWindow(second);
    await w.fx.advance(1500);
    const closed = await unsavedClosed(w.engine);
    expect(closed).toHaveLength(1);
    expect(w.fx.clock.t - closed[0]!.closedAt!).toBeLessThan(5000); // the kept entry carries the latest close time
  });

  it('an unnamed session that ends up with no real page leaves nothing behind', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('docs/a')]);
    await w.fx.advance(4000);
    const tab = w.fx.windows.get(win)!.tabs.find((t) => t.url === u('docs/a'))!;
    await w.fx.userNavigate(tab.id, 'chrome://extensions/');
    await w.fx.advance(2000);
    await w.fx.userCloseWindow(win);
    await w.fx.advance(1500);
    expect(await unsavedClosed(w.engine)).toHaveLength(0);
  });

  it('Ctrl+Shift+T: a reopened window re-binds to its Space and creates no Unsaved session', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'Research', urls('r', 5));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(1500);
    expect(w.engine.windowOfSpace(a.spaceId)).toBeUndefined();
    const reopened = await w.fx.userOpenWindow(urls('r', 5));
    await w.fx.advance(1000);
    expect(w.engine.bindings.get(reopened)?.spaceId).toBe(a.spaceId);
    await w.fx.advance(3000);
    expect((await spaces(w.engine)).map((s) => s.title)).toEqual(['Research']);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('r', 5));
  });

  it('a tab dragged out of a Space becomes one unnamed session and leaves the Space', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'Research', urls('r', 5));
    const dragged = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('r/2'))!;
    const win = await w.fx.userDragOut(dragged.id);
    await w.fx.advance(4000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual([u('r/0'), u('r/1'), u('r/3'), u('r/4')]);
    const b = w.engine.bindings.get(win)!;
    expect(b.spaceId).not.toBe(a.spaceId); // one tab can never claim the Space it came from
    expect(await tabUrls(w.engine, b.spaceId)).toEqual([u('r/2')]);
    expect((await spaces(w.engine)).filter((s) => s.isTemporary)).toHaveLength(1);
  });

  it('never tracks incognito or popup windows', async () => {
    const w = await installed();
    const inc = await w.fx.userOpenWindow(urls('secret', 3), { incognito: true });
    const pop = await w.fx.userOpenWindow(urls('popup', 2), { type: 'popup' });
    await w.fx.advance(5000);
    expect(w.engine.bindings.has(inc)).toBe(false);
    expect(w.engine.bindings.has(pop)).toBe(false);
    expect(homeTabs(w, inc)).toHaveLength(0);
    expect(homeTabs(w, pop)).toHaveLength(0);
    expect((await w.engine.lib.all('tabs')).some((t) => /secret|popup/.test(t.url))).toBe(false);
  });
});

describe('Home Tab guard', () => {
  it('re-pins a closed Home Tab once, then respects a second close within 10 s', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    for (let i = 0; i < 2; i++) {
      await w.fx.userCloseTab(homeTabs(w, a.windowId)[0]!.id);
      await w.fx.settle();
      expect(homeTabs(w, a.windowId)).toHaveLength(1);
    }
    await w.fx.userCloseTab(homeTabs(w, a.windowId)[0]!.id);
    await w.fx.settle();
    expect(homeTabs(w, a.windowId)).toHaveLength(0); // loop guard: stop fighting the person
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 2));
  });

  it('restores pinned + index 0, keeps the oldest of duplicates, reloads a frozen Home Tab', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const home = homeTabs(w, a.windowId)[0]!;
    // Unpinned by the person.
    const live = w.fx.tab(home.id)!;
    live.pinned = false;
    await w.fx.ev.tabUpdated.emit(home.id, { pinned: false }, { ...live });
    await w.fx.settle();
    expect(homeTabs(w, a.windowId)).toMatchObject([{ id: home.id, pinned: true, index: 0 }]);
    // A duplicate appears (some Chromium forks resurrect pinned tabs).
    await w.fx.userOpenTab(a.windowId, w.engine.homeUrl, { pinned: true });
    await w.engine.ensureHomeTab(a.windowId);
    await w.fx.settle();
    expect(homeTabs(w, a.windowId).map((t) => t.id)).toEqual([home.id]);
    // Frozen by Chrome's Memory Saver.
    w.fx.tab(home.id)!.frozen = true;
    await w.engine.ensureHomeTab(a.windowId);
    expect(w.fx.tab(home.id)!.frozen).toBe(false);
    expect(w.fx.calls.filter((c) => c.method === 'tabs.reload')).toHaveLength(1);
  });

  it('switching host mode removes every Home Tab, and switching back pins them again', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 2));
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { hostMode: 'sidePanel' } });
    await w.fx.settle();
    expect(w.fx.allTabs().filter((t) => t.url.includes('/home.html'))).toHaveLength(0);
    expect(w.fx.sidePanelEnabled).toBe(true);
    expect(w.fx.windows.has(w.win)).toBe(true); // a window that only held the Home Tab keeps a tab
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { hostMode: 'homeTab' } });
    await w.fx.settle();
    expect(homeTabs(w, a.windowId)).toMatchObject([{ pinned: true, index: 0 }]);
    expect(homeTabs(w, b.windowId)).toMatchObject([{ pinned: true, index: 0 }]);
    expect(w.fx.sidePanelEnabled).toBe(false);
  });
});
