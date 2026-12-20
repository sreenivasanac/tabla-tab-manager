import { describe, expect, it } from 'vitest';
import { BackupV1 } from '@tabla/shared-schema';
import { DEFAULT_FILTERS, SearchIndex } from '../../src/search';
import { homeTabs, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, unsavedClosed, urls, type World } from './harness';

// Regression checks for the defects found in review round 1. Each one failed before its fix.
const live = async (w: World) => (await w.engine.lib.all('tabs')).filter((t) => t.state === 0);
async function closedB(mode: 'vault' | 'close' = 'vault') {
  const w = await installed();
  if (mode === 'close') await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
  const a = await namedSpace(w, 'A', urls('a', 3));
  const b = await namedSpace(w, 'B', urls('b', 3));
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
  await w.fx.settle();
  return { w, a, b };
}

describe('window close never loses what was on screen', () => {
  it('a new window closed before the 4 s classification still lands under Unsaved', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('quick/1'), u('quick/2')]);
    await w.fx.advance(2000);
    await w.fx.userCloseWindow(win);
    await w.fx.advance(2000);
    const closed = await unsavedClosed(w.engine);
    expect(closed).toHaveLength(1);
    expect(await tabUrls(w.engine, closed[0]!.id)).toEqual([u('quick/1'), u('quick/2')]);
  });

  it('a tab opened just before its window closes is saved, although the debounced save never ran', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    await namedSpace(w, 'Other', urls('o', 1));
    await w.fx.userOpenTab(a.windowId, u('a/brand-new'));
    await w.fx.advance(800);
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual([...urls('a', 2), u('a/brand-new')]);
  });

  it('a slow quit (windows closing more than 1.5 s apart while another is still open) keeps every Space bound', async () => {
    const w = await installed();
    await w.fx.userCloseWindow(w.win);
    await w.fx.advance(2000);
    const [a, b] = [await namedSpace(w, 'A', urls('a', 2)), await namedSpace(w, 'B', urls('b', 2))];
    await namedSpace(w, 'C', urls('c', 2));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(900);
    await w.fx.userCloseWindow(b.windowId);
    await w.fx.advance(600);
    await w.fx.advance(3000);
    expect(w.engine.bindings.size).toBe(3);
    expect((await spaces(w.engine)).every((s) => !s.closedAt)).toBe(true);
    await w.fx.advance(30_000); // the browser is still running after all: the deadline files both as closed
    expect(w.engine.bindings.size).toBe(1);
  });

  it('two windows closing at the same instant are both recorded', async () => {
    const w = await installed();
    const [a, b] = [await namedSpace(w, 'A', urls('a', 2)), await namedSpace(w, 'B', urls('b', 2))];
    await Promise.all([w.fx.userCloseWindow(a.windowId), w.fx.userCloseWindow(b.windowId)]);
    await w.fx.settle();
    expect((w.fx.session.shutdown as { windows: number[] }).windows.sort()).toEqual([a.windowId, b.windowId].sort());
  });
});

describe('concurrency', () => {
  it('two windows switching to the same Space at once: one gets it, the other is sent to that window', async () => {
    const w = await installed();
    const [a, b, c] = [await namedSpace(w, 'A', urls('a', 2)), await namedSpace(w, 'B', urls('b', 2)), await namedSpace(w, 'C', urls('c', 2))];
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId });
    await w.fx.settle();
    const res = await Promise.all([a, b].map((x) => rpc<{ windowId: number }>(w.engine, { type: 'SWITCH_SPACE', windowId: x.windowId, targetSpaceId: c.spaceId })));
    await w.fx.settle();
    expect([...w.engine.bindings.values()].filter((x) => x.spaceId === c.spaceId)).toHaveLength(1);
    expect(res[0]!.windowId).toBe(res[1]!.windowId);
    expect(w.fx.allTabs().filter((t) => t.url.includes('/c/'))).toHaveLength(2);
  });

  it('two edits of one Space at once both land', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    await Promise.all([rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'changed' } }), rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { color: 'green' } })]);
    expect(await w.engine.lib.get('spaces', spaceId)).toMatchObject({ title: 'changed', color: 'green' });
  });

  it('a failed window creation does not leave the next real window untracked', async () => {
    const { w, b } = await closedB();
    w.fx.failNext('windows.create', 'window failure', 1);
    expect(await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: w.win, targetSpaceId: b.spaceId, openInNewWindow: true })).toMatchObject({ ok: false });
    const win = await w.fx.userOpenWindow([u('real/1')]);
    await w.fx.advance(5000);
    expect(w.engine.bindings.has(win)).toBe(true);
    expect(homeTabs(w, win)).toHaveLength(1);
  });
});

describe('library clock and settings', () => {
  it('keeps its watermark across worker restarts and a restore, so confirmations stay valid', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const before = w.engine.lib.libraryHlc();
    const { json } = await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false });
    w.fx.killWorker();
    const awake = await startWorker(w.fx, w.db);
    expect(awake.lib.libraryHlc()).toBe(before);
    const fresh = await installed();
    await rpc(fresh.engine, { type: 'RESTORE_BACKUP', rawJson: json });
    expect(await fresh.engine.lib.getMeta<string>('libraryHlc')).toMatch(/^\d{13}:/);
  });

  it('a backup with a future clock cannot beat a later local edit after a worker restart', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const file = JSON.parse((await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false })).json);
    const future = '1999999999999:0000:aaaaaaaa';
    file.spaces[0] = { ...file.spaces[0], title: 'From backup', hlc: future, fieldHlcs: { ...file.spaces[0].fieldHlcs, title: future } };
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    await rpc(engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'Local, later' } });
    await rpc(engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    expect((await engine.lib.get('spaces', spaceId))!.title).toBe('Local, later');
  });

  it('a save that changes nothing, and focusing a tab, do not move the library clock', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    await w.fx.advance(2000);
    const hlc = w.engine.lib.libraryHlc();
    await w.engine.saveWindow(a.windowId);
    const second = (await w.engine.lib.tabsOf(a.spaceId))[1]!;
    await rpc(w.engine, { type: 'FOCUS_TAB', spaceId: a.spaceId, tabId: second.id, windowId: a.windowId });
    await w.fx.settle();
    expect(w.engine.lib.libraryHlc()).toBe(hlc);
  });

  it('changing one setting leaves the others as they were', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { hostMode: 'sidePanel', switchMode: 'close', backupEnabled: false, vaultMaxLiveSpaces: 9 } });
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
    expect(w.engine.settings).toMatchObject({ hostMode: 'sidePanel', switchMode: 'close', backupEnabled: false, vaultMaxLiveSpaces: 9, appearance: 'light' });
  });
});

describe('private and ineligible windows', () => {
  it('refuses to switch from an incognito window and saves none of its pages', async () => {
    const w = await installed();
    const inc = await w.fx.userOpenWindow([u('secret/1'), u('secret/2')], { incognito: true });
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Target' });
    expect(await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: inc, targetSpaceId: spaceId })).toMatchObject({ ok: false });
    await w.fx.advance(5000);
    expect(JSON.stringify(await w.engine.backup.payload())).not.toContain('secret');
    expect(w.engine.bindings.has(inc)).toBe(false);
  });

  it('a Tabla share link is stored without its decryption key', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', ['https://tabla.pragnyalabs.com/s/test-token#k=MARKERKEY123', u('a/1')]);
    await w.fx.advance(2000);
    const dump = JSON.stringify([await w.engine.backup.payload(), await w.engine.snaps.list(a.spaceId)]);
    expect(dump).toContain('/s/test-token');
    expect(dump).not.toContain('MARKERKEY123');
  });

  it('an over-long address never makes the backup unreadable', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const tab = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    await w.fx.userNavigate(tab.id, u('x'.repeat(8300)));
    await w.fx.advance(2000);
    expect(BackupV1.safeParse(await w.engine.backup.payload()).success).toBe(true);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 2)); // the last address that fits is kept
  });
});

describe('tabs that change while out of sight', () => {
  it('a Vault tab that navigates is saved at its new address, and survives eviction and a closed Vault', async () => {
    const { w, a, b } = await closedB();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const [cid] = [...w.engine.vaultTabs.keys()];
    await w.fx.userNavigate(cid!, u('a/redirected'));
    await w.fx.settle();
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('a/redirected'));
    // Even when the navigation event was missed, eviction re-reads the tab before closing it.
    const [cid2] = [...w.engine.vaultTabs.keys()].filter((x) => x !== cid);
    w.fx.tab(cid2!)!.url = u('a/silent');
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { vaultMaxLiveSpaces: 0 } });
    const c = await namedSpace(w, 'C', urls('c', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: c.spaceId });
    await w.fx.settle();
    expect(w.fx.tab(cid2!)).toBeUndefined();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(expect.arrayContaining([u('a/redirected'), u('a/silent')]));
  });

  it('a parked tab that navigates after its sound stops is saved before it is let go', async () => {
    const { w, a, b } = await closedB('close');
    const music = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/1'))!;
    await w.fx.setAudible(music.id, true);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    await w.fx.setAudible(music.id, false);
    w.fx.tab(music.id)!.url = u('a/next-track');
    await w.fx.advance(61_000);
    await w.fx.advance(301_000);
    expect(w.fx.tab(music.id)).toBeUndefined();
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('a/next-track'));
  });

  it('moving a tab right after it navigated moves the page that is on screen', async () => {
    const { w, a, b } = await closedB();
    const rec = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    const tab = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    await w.fx.userNavigate(tab.id, u('fresh'));
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [rec.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, b.spaceId)).toContain(u('fresh'));
    expect((await live(w)).map((t) => t.url)).not.toContain(u('a/0'));
  });

  it('duplicate cleanup skips a tab that stopped being a duplicate after the preview', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', [u('same'), u('same'), u('other')]);
    await w.fx.advance(2000);
    const groups = await rpc(w.engine, { type: 'LIST_DUPLICATES', spaceId: a.spaceId });
    const removals = groups.flatMap((g: any) => g.remove);
    expect(removals).toHaveLength(1);
    const dupTab = w.fx.windows.get(a.windowId)!.tabs.filter((t) => t.url === u('same'))[1]!;
    await w.fx.userNavigate(dupTab.id, u('unique'));
    await rpc(w.engine, { type: 'APPLY_DUPLICATE_CLEANUP', removals, expectedLibraryHlc: w.engine.lib.libraryHlc() });
    await w.fx.advance(2000);
    expect(pages(w, a.windowId)).toContain(u('unique'));
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('unique'));
  });

  it('History can bring back the page a tab showed before it navigated', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    await w.fx.advance(2000);
    const rec = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    const snap = (await rpc(w.engine, { type: 'LIST_SNAPSHOTS', spaceId: a.spaceId }))[0];
    await w.fx.userNavigate(w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!.id, u('new'));
    await w.fx.advance(2000);
    const res = await rpc(w.engine, { type: 'RESTORE_SNAPSHOT', spaceId: a.spaceId, snapshotId: snap.id, tabIds: [rec.id] });
    await w.fx.advance(2000);
    expect(res.restored).toBe(1);
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual([u('a/0'), u('a/1'), u('new')].sort());
  });
});

describe('switch internals', () => {
  it('a failed switch sends a whole incoming tab group back to the Vault', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const bWin = await w.fx.userOpenWindow(urls('b', 3));
    const ids = w.fx.windows.get(bWin)!.tabs.filter((t) => t.url.includes('/b/')).map((t) => t.id);
    await w.fx.api.tabs.group({ tabIds: ids });
    await w.fx.advance(4000);
    const b = w.engine.bindings.get(bWin)!.spaceId;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: b, patch: { title: 'B' } });
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: bWin, targetSpaceId: a.spaceId }); // B (grouped) rests in the Vault
    await w.fx.settle();
    const vaultId = w.engine.vaultWindowId!;
    w.fx.failNext('tabs.move', 'Disk on fire', 1, (args) => (args[1] as { windowId?: number }).windowId === vaultId);
    expect(await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: bWin, targetSpaceId: b })).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 2));
    expect(await tabUrls(w.engine, b)).toEqual(urls('b', 3));
    expect(pages(w, bWin).filter((x) => x.includes('/b/'))).toHaveLength(0);
  });

  it('WAL recovery keeps a tab the person opened that merely shares an address with the target Space', async () => {
    const { w, a, b } = await closedB();
    await w.engine.lib.db.put('wal', { opId: 'x', op: 'switch', windowId: a.windowId, fromSpaceId: a.spaceId, toSpaceId: b.spaceId, status: 'pending', createdAt: w.fx.clock.t });
    const mine = await w.fx.userOpenTab(a.windowId, u('b/0'));
    w.fx.killWorker();
    await startWorker(w.fx, w.db);
    await w.fx.advance(2000);
    expect(w.fx.tab(mine)).toBeDefined();
  });

  it('a window-scoped pin stays in its window when its Space is opened in another window', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('pin'), u('a/1')], { pinned: [true] });
    await w.fx.advance(4000);
    const a = w.engine.bindings.get(win)!.spaceId;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: a, patch: { title: 'A' } });
    const b = await namedSpace(w, 'B', urls('b', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: win, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const pinId = w.fx.windows.get(win)!.tabs.find((t) => t.url === u('pin'))!.id;
    const res = await rpc<{ windowId: number }>(w.engine, { type: 'SWITCH_SPACE', windowId: win, targetSpaceId: a, openInNewWindow: true });
    await w.fx.settle();
    expect(w.fx.tab(pinId)!.windowId).toBe(win);
    expect(pages(w, res.windowId)).toEqual(expect.arrayContaining([u('pin'), u('a/1')]));
  });

  it('moving the last tab out of a window in Side Panel mode keeps the window open', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { hostMode: 'sidePanel' } });
    const a = await namedSpace(w, 'A', urls('a', 1));
    const b = await namedSpace(w, 'B', urls('b', 1));
    const rec = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [rec.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId });
    await w.fx.settle();
    expect(w.fx.windows.has(a.windowId)).toBe(true);
    expect(pages(w, b.windowId)).toEqual(expect.arrayContaining([u('a/0'), u('b/0')]));
  });

  it('a tab that could not be closed is reported and stays saved', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const rec = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    w.fx.failNext('tabs.remove', 'Unexpected failure', 1);
    expect(await w.engine.handleMessage({ type: 'CLOSE_TABS', spaceId: a.spaceId, tabIds: [rec.id] })).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(2000);
    expect((await w.engine.lib.tabsOf(a.spaceId)).map((t) => t.id)).toContain(rec.id); // same record, not a re-saved copy
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(2);
  });
});

describe('restart and worker wake', () => {
  it('the close-space shortcut does nothing while windows are being restored', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    await w.engine.onStartup(); // the restart freeze begins while this window is still bound
    await w.fx.userOpenTab(a.windowId, u('a/new'));
    await w.fx.ev.command.emit('close-space', { id: 1, windowId: a.windowId });
    await w.fx.settle();
    expect(w.engine.restoring).toBe(true);
    expect(w.fx.windows.has(a.windowId)).toBe(true);
    expect(await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId })).toMatchObject({ ok: false, code: 'RECOVERING' });
  });

  it('a partial session restore keeps the pages that did not come back, as not-loaded tabs', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 6));
    w.fx.restartBrowser();
    const win = [...w.fx.windows.values()].find((x) => x.tabs.some((t) => t.url === u('a/0')))!;
    win.tabs = win.tabs.filter((t) => t.url !== u('a/4') && t.url !== u('a/5'));
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(5000);
    const b = engine.bindings.get(win.id)!;
    expect(b.spaceId).toBe(a.spaceId);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 6));
    expect(b.deferredTabIds).toHaveLength(2);
  });

  it('a page that is only in the restored Vault window is kept when that window is cleaned up', async () => {
    const { w, a, b } = await closedB();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    await w.fx.api.tabs.create({ windowId: w.engine.vaultWindowId!, url: u('only-here') });
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(9000);
    expect(w.fx.allTabs().some((t) => t.url === u('only-here'))).toBe(true);
    expect(w.fx.allTabs().some((t) => t.url.includes('/vault.html'))).toBe(false);
    expect(w.fx.allTabs().filter((t) => t.url.includes('/a/'))).toHaveLength(0); // saved Vault tabs are closed as before
    expect((await engine.lib.all('tabs')).some((t) => t.url === u('only-here') && t.state === 0)).toBe(true);
  });

  it('after a worker restart a closed Home Tab is put back, a second one is removed, and a renamed tab group keeps its id', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow(urls('a', 3));
    const gid = await w.fx.api.tabs.group({ tabIds: w.fx.windows.get(win)!.tabs.filter((t) => t.url.includes('/a/')).slice(0, 2).map((t) => t.id) });
    await w.fx.api.tabGroups.update(gid, { title: 'Docs', color: 'blue' });
    await w.fx.advance(4000);
    const spaceId = w.engine.bindings.get(win)!.spaceId;
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    const w2 = { ...w, engine };
    await w.fx.api.tabGroups.update(gid, { title: 'Specs' });
    await w.fx.settle();
    await w.fx.advance(2000);
    expect((await engine.lib.tabGroupsOf(spaceId)).map((g) => g.title)).toEqual(['Specs']);
    await w.fx.userCloseTab(homeTabs(w2, win)[0]!.id);
    await w.fx.settle();
    expect(homeTabs(w2, win)).toHaveLength(1);
    await w.fx.userOpenTab(win, engine.homeUrl, { pinned: true });
    await w.fx.advance(2000);
    expect(homeTabs(w2, win)).toHaveLength(1);
  });

  it('the hourly backup alarm is not pushed back by worker restarts, and a failed write is reported', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 1));
    const start = w.fx.downloadsLog.length;
    for (let i = 0; i < 3; i++) { await w.fx.advance(30 * 60_000); w.fx.killWorker(); w.engine = await startWorker(w.fx, w.db); }
    expect(w.fx.downloadsLog.length).toBeGreaterThan(start);
    w.fx.failNext('downloads.download', 'Invalid filename', 1);
    await expect(w.engine.backup.run(true)).resolves.toMatchObject({ state: 'interrupted' });
    expect(w.engine.backupStatus.state).toBe('interrupted');
  });
});

describe('undo, restore and search', () => {
  it('undoing the creation of a Space that has since been filled and closed leaves it in place', async () => {
    const { w, a } = await closedB();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Later filled' });
    const create = (await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0];
    const rec = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [rec.id], fromSpaceId: a.spaceId, toSpaceId: spaceId });
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: create.batchId });
    expect(res.skipped).toBeGreaterThan(0);
    expect((await w.engine.lib.get('spaces', spaceId))!.state).toBe(0);
    expect(await tabUrls(w.engine, spaceId)).toEqual([u('a/0')]);
  });

  it('refuses a backup whose tabs point at a Space that does not exist', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 2));
    const file = JSON.parse((await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false })).json);
    const future = '1999999999999:0000:aaaaaaaa';
    file.tabs[0] = { ...file.tabs[0], spaceId: '01JNOSUCHSPACE000000000000', hlc: future, fieldHlcs: { ...file.tabs[0].fieldHlcs, spaceId: future } };
    expect(await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) })).toMatchObject({ ok: false });
    expect(await live(w)).toHaveLength(2);
    expect((await live(w)).every((t) => t.spaceId !== '01JNOSUCHSPACE000000000000')).toBe(true);
  });

  it('a restore keeps a copy of the library as it was just before', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Before' });
    const { json } = await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false });
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: json });
    const row = (await w.engine.snaps.globalRows()).find((r) => r.reason === 'restore-backup')!;
    expect((row.payload as { before: { spaces: Array<{ title: string }> } }).before.spaces.map((s) => s.title)).toEqual(['Before']);
  });

  it('snapshot search hits disappear with their Space', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Gone soon' });
    const index = new SearchIndex();
    const state = await rpc(w.engine, { type: 'GET_STATE' });
    index.setLibrary(state);
    index.setSnapshotTabs([{ spaceId, url: u('zebrafish'), title: 'Zebrafish atlas', at: 1 }]);
    expect(index.search('zebrafish', DEFAULT_FILTERS, 2)).toHaveLength(1);
    index.applyPatch({ spaces: [{ ...state.spaces[0], state: 2 }] }, () => []);
    expect(index.search('zebrafish', DEFAULT_FILTERS, 2)).toHaveLength(0);
  });
});
