import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BackupV1, LOCK } from '@tabla/shared-schema';
import { homeTabs, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, unsavedClosed, urls, type World } from './harness';

// Regression checks for review round 2. Each failed before its fix.
const synthetic = readFileSync(new URL('../../../../tests/fixtures/workona-export.synthetic.json', import.meta.url), 'utf8');
const live = async (w: World) => (await w.engine.lib.all('tabs')).filter((t) => t.state === 0);
const SHARE = 'https://tabla.pragnyalabs.com/s/tok#k=SECRET999';
async function closedB(mode: 'vault' | 'close' = 'vault') {
  const w = await installed();
  if (mode === 'close') await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
  const a = await namedSpace(w, 'A', urls('a', 3));
  const b = await namedSpace(w, 'B', urls('b', 3));
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
  await w.fx.settle();
  return { w, a, b };
}

describe('the window mirror', () => {
  it('is not overwritten by events that arrive while the window is being torn down', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 4));
    await namedSpace(w, 'Other', urls('o', 1));
    await w.fx.advance(2000);
    const win = w.fx.windows.get(a.windowId)!;
    const going = win.tabs.filter((t) => t.url === u('a/2') || t.url === u('a/3'));
    win.tabs = win.tabs.filter((t) => !going.includes(t));
    for (const t of going) await w.fx.ev.tabRemoved.emit(t.id, { windowId: a.windowId, isWindowClosing: true });
    const rest = win.tabs.find((t) => t.url === u('a/0'))!;
    await w.fx.ev.tabUpdated.emit(rest.id, { title: 'x' }, { ...rest });
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
  });

  it('is not touched while a switch is in flight', async () => {
    const { w, a, b } = await closedB();
    const before = w.engine.mirror.get(a.windowId)!.map((t) => t.url ?? '');
    const switching = rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    let mixed = false;
    for (let i = 0; i < 400; i++) { await new Promise((r) => setImmediate(r)); const m = (w.engine.mirror.get(a.windowId) ?? []).map((t) => t.url ?? ''); if (w.engine.fences.has(a.windowId) && m.some((x) => x.includes('/b/')) && m.some((x) => x.includes('/a/'))) mixed = true; if (!w.engine.fences.has(a.windowId) && i > 5) break; }
    await switching;
    expect(before.some((x) => x.includes('/a/'))).toBe(true);
    expect(mixed).toBe(false);
  });

  it('survives the worker dying before the close is finalized', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('quick/1'), u('quick/2')]);
    await w.fx.advance(2000);
    await w.fx.userCloseWindow(win);
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(31_000);
    const closed = await unsavedClosed(engine);
    expect(closed).toHaveLength(1);
    expect(await tabUrls(engine, closed[0]!.id)).toEqual([u('quick/1'), u('quick/2')]);
  });

  it('a new window whose worker died before classification is still classified', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('later/1')]);
    await w.fx.advance(500);
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(8000);
    expect(engine.bindings.has(win)).toBe(true);
  });
});

describe('what may be stored', () => {
  it('Close-on-switch never writes an over-long address or a share key, and keeps a page it cannot save', async () => {
    const { w, a, b } = await closedB('close');
    const tabs = w.fx.windows.get(a.windowId)!.tabs;
    const long = tabs.find((t) => t.url === u('a/0'))!;
    const share = tabs.find((t) => t.url === u('a/1'))!;
    w.fx.tab(long.id)!.url = u('x'.repeat(8300));
    w.fx.tab(share.id)!.url = SHARE;
    w.fx.tab(share.id)!.title = 'tabla.pragnyalabs.com/s/tok#k=SECRET999';
    const res = await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect(res).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(2000);
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
    const payload = await w.engine.backup.payload();
    expect(BackupV1.safeParse(payload).success).toBe(true);
    expect(JSON.stringify(payload)).not.toContain('SECRET999');
    expect(w.fx.tab(long.id)).toBeDefined(); // the only copy of that page is not closed
  });

  it('a share link inside a longer title is redacted before it is saved', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    await w.fx.userOpenTab(a.windowId, SHARE, { title: `Shared: ${SHARE}` });
    await w.fx.advance(2000);
    const dump = JSON.stringify([await w.engine.backup.payload(), await w.engine.snaps.list(a.spaceId)]);
    expect(dump).toContain('/s/tok');
    expect(dump).not.toContain('SECRET999');
  });

  it('nothing about an incognito tab is remembered', async () => {
    const w = await installed();
    const inc = await w.fx.userOpenWindow(['https://example.com/private-title'], { incognito: true });
    const tab = w.fx.windows.get(inc)!.tabs[0]!;
    await w.fx.ev.tabActivated.emit({ tabId: tab.id, windowId: inc });
    await w.fx.settle();
    expect(JSON.stringify([w.fx.session, await w.engine.runtimeView()])).not.toContain('private-title');
  });

  it('a malformed backup file is reported as an invalid file', async () => {
    const w = await installed();
    expect(await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: JSON.stringify({ schemaVersion: 1, app: 'tabla', spaces: 'nope' }) })).toMatchObject({ ok: false, code: 'INVALID_FILE' });
  });

  it('refuses a backup whose tab points at a tab group that does not exist', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 2));
    const file = JSON.parse((await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false })).json);
    file.tabs[0] = { ...file.tabs[0], tabGroupId: '01JNOSUCHGROUP000000000000', hlc: '1999999999999:0000:aaaaaaaa' };
    expect(await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) })).toMatchObject({ ok: false, code: 'INVALID_FILE' });
    expect((await live(w)).every((t) => !t.tabGroupId)).toBe(true);
  });
});

describe('undo', () => {
  it('undoing the creation of a Space that is open and has gained a page leaves it alone', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'New', openInWindowId: a.windowId });
    await w.fx.settle();
    const create = (await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((j: any) => j.label.startsWith('Create'));
    await w.fx.userOpenTab(a.windowId, u('important/work'));
    await w.fx.advance(3500);
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: create.batchId });
    expect(res.skipped).toBeGreaterThan(0);
    expect((await w.engine.lib.get('spaces', spaceId))!.state).toBe(0);
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(spaceId);
    expect(await tabUrls(w.engine, spaceId)).toEqual([u('important/work')]);
  });

  it('undoing an import keeps a tab that was moved into another Space since', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    const imported = await rpc(w.engine, { type: 'IMPORT_WORKONA', rawJson: synthetic, options: { includeEmptyArchived: false, importLegacyResourcesAsTabs: false } });
    const tab = (await live(w)).find((t) => t.url === 'https://example.com/long')!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [tab.id], fromSpaceId: tab.spaceId, toSpaceId: a.spaceId });
    await w.fx.advance(2000);
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: imported.batchId });
    await w.fx.advance(2000);
    expect(res.skipped).toBeGreaterThan(0);
    expect(await tabUrls(w.engine, a.spaceId)).toContain('https://example.com/long');
    expect(pages(w, a.windowId)).toContain('https://example.com/long');
  });

  it('undoing a sort puts the browser tabs back in their old order too', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', [u('z'), u('b'), u('a')]);
    await w.fx.advance(2000);
    await rpc(w.engine, { type: 'SORT_TABS', spaceId: a.spaceId, by: 'title' });
    await w.fx.advance(2000);
    expect(pages(w, a.windowId)).toEqual([u('a'), u('b'), u('z')]);
    const sort = (await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((j: any) => j.label === 'Sort tabs');
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: sort.batchId });
    await w.fx.advance(2000);
    expect(pages(w, a.windowId)).toEqual([u('z'), u('b'), u('a')]);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual([u('z'), u('b'), u('a')]);
  });

  it('a delete confirmed against an old revision is refused when the Space was edited at the same moment', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const hlc = (await rpc(w.engine, { type: 'GET_STATE' })).runtime.libraryHlc;
    const [, del] = await Promise.all([w.engine.handleMessage({ type: 'UPDATE_SPACE', spaceId, patch: { title: 'Edited' } }), w.engine.handleMessage({ type: 'DELETE_SPACE', spaceId, expectedLibraryHlc: hlc })]);
    expect(del).toMatchObject({ ok: false, code: 'STALE' });
    expect(await w.engine.lib.get('spaces', spaceId)).toMatchObject({ title: 'Edited', state: 0 });
  });

  it('opening a Space does not overwrite an edit that lands at the same moment', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    let release!: () => void;
    const held = w.fx.locks.request(LOCK.commit, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setImmediate(r));
    const edit = w.engine.handleMessage({ type: 'UPDATE_SPACE', spaceId: a.spaceId, patch: { title: 'NewTitle' } });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    const bind = w.engine.bind(a.windowId, a.spaceId, w.engine.bindings.get(a.windowId)!.tabMap);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    w.fx.clock.t += 5000;
    release();
    await Promise.all([held, edit, bind]);
    expect((await w.engine.lib.get('spaces', a.spaceId))!.title).toBe('NewTitle');
  });
});

describe('restart with reused ids', () => {
  it('a cold start that reuses window and tab ids does not drop the pages still restoring', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 4));
    await w.fx.advance(2000);
    w.fx.restartBrowser({ restore: true, keepIds: true });
    const win = w.fx.windows.get(a.windowId)!;
    win.tabs = win.tabs.filter((t) => t.url !== u('a/2') && t.url !== u('a/3'));
    const engine = await startWorker(w.fx, w.db); // no onStartup: it looks like a reload
    await w.fx.advance(6000);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 4));
  });

  it('an empty Space is not handed another window that happens to reuse its id', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const { spaceId: empty } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Empty' });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: w.win, targetSpaceId: empty });
    await w.fx.advance(2000);
    w.fx.restartBrowser({ restore: true, keepIds: true });
    // After the restart the id of the empty Space's window belongs to a window showing A's pages.
    const [winEmpty, winA] = [w.fx.windows.get(w.win)!, w.fx.windows.get(a.windowId)!];
    const moved = winA.tabs.filter((t) => t.url.includes('/a/'));
    winA.tabs = winA.tabs.filter((t) => !moved.includes(t));
    winEmpty.tabs.push(...moved);
    moved.forEach((t) => { t.windowId = winEmpty.id; t.id += 5000; });
    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(6000);
    expect(await tabUrls(engine, empty)).toEqual([]);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 3));
  });
});

describe('Home Tab, pins and Vault', () => {
  it('a Home Tab moved off index 0 is put back', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const first = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    await w.fx.api.tabs.update(first.id, { pinned: true });
    await w.fx.settle();
    await w.fx.api.tabs.move(homeTabs(w, a.windowId)[0]!.id, { index: 1 });
    await w.fx.advance(2000);
    expect(homeTabs(w, a.windowId)).toMatchObject([{ index: 0, pinned: true }]);
  });

  it('a page opened inside the Vault window is moved out at once, so closing the Vault cannot lose it', async () => {
    const { w, a, b } = await closedB();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const vaultId = w.engine.vaultWindowId!;
    const stray = await w.fx.userOpenTab(vaultId, u('independent'));
    await w.fx.settle();
    expect(w.fx.tab(stray)!.windowId).not.toBe(vaultId);
    await w.fx.userCloseWindow(vaultId);
    await w.fx.advance(6000);
    expect(w.fx.tab(stray)).toBeDefined();
    expect((await live(w)).some((t) => t.url === u('independent'))).toBe(true);
  });

  it('reload cleanup never closes an unclaimed Vault tab, even a copy of a saved page or a browser page', async () => {
    const { w, a, b } = await closedB();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    w.fx.reloadExtension();
    const vault = w.engine.vaultWindowId!;
    const copy = await w.fx.api.tabs.create({ windowId: vault, url: u('a/0') });
    const bookmarks = await w.fx.api.tabs.create({ windowId: vault, url: 'chrome://bookmarks/' });
    await startWorker(w.fx, w.db);
    await w.fx.advance(1000);
    expect(w.fx.tab(copy.id)).toBeDefined();
    expect(w.fx.tab(bookmarks.id)).toBeDefined();
    expect(w.fx.tab(copy.id)!.windowId).not.toBe(vault);
  });

  it('Close-on-switch: a failed return re-parks the tabs that were kept running', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
    const a = await namedSpace(w, 'A', urls('a', 2));
    const c = await namedSpace(w, 'C', urls('c', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId });
    const music = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    await w.fx.setAudible(music.id, true);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: c.spaceId });
    await w.fx.advance(2000);
    w.fx.failNext('tabs.remove', 'Unexpected failure', 1);
    expect(await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId })).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, c.spaceId)).toEqual(urls('c', 1));
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 2));
    expect(w.engine.parked.get(music.id)).toMatchObject({ spaceId: a.spaceId });
  });

  it('a switch interrupted by the browser shutting down leaves its log pending and touches nothing more', async () => {
    const { w, a, b } = await closedB();
    w.fx.failNext('tabs.move', 'The browser is shutting down.', 1);
    const calls = w.fx.calls.length;
    await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect((await w.engine.lib.db.getAll('wal')).at(-1)).toMatchObject({ status: 'pending' });
    expect(w.fx.calls.slice(calls).filter((c) => c.method === 'tabs.remove')).toHaveLength(0);
  });

  it('a replaced tab id is also replaced in a pending switch log', async () => {
    const { w, a, b } = await closedB();
    const tab = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    await w.engine.lib.db.put('wal', { opId: 'x', op: 'switch', windowId: a.windowId, fromSpaceId: a.spaceId, toSpaceId: b.spaceId, status: 'pending', createdAt: 1, movedInTabIds: [tab.id], createdTabIds: [] });
    const next = await w.fx.replaceTab(tab.id);
    await w.fx.settle();
    expect((await w.engine.lib.db.get('wal', 'x'))!.movedInTabIds).toEqual([next]);
  });
});

describe('binding and the tab-loss guard', () => {
  it('two windows reopened at once cannot both claim the same Space', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    await namedSpace(w, 'Keep', urls('k', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
    await w.fx.settle();
    await Promise.all([w.fx.userOpenWindow(urls('a', 3)), w.fx.userOpenWindow(urls('a', 3))]);
    await w.fx.advance(5000);
    expect([...w.engine.bindings.values()].filter((b) => b.spaceId === a.spaceId)).toHaveLength(1);
  });

  it('a reopened window with one page missing keeps that page as not loaded', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 5));
    await namedSpace(w, 'Keep', urls('k', 1));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(2000);
    const win = await w.fx.userOpenWindow(urls('a', 4));
    await w.fx.advance(4500);
    expect(w.engine.bindings.get(win)?.spaceId).toBe(a.spaceId);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 5));
  });

  it('tabs that vanish without a close event trip the guard at 30%, however small the Space', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 4));
    await w.fx.advance(2000);
    const win = w.fx.windows.get(a.windowId)!;
    win.tabs = win.tabs.filter((t) => t.url !== u('a/2') && t.url !== u('a/3'));
    await w.fx.userOpenTab(a.windowId, u('trigger'));
    await w.fx.advance(2000);
    expect(w.engine.bindings.get(a.windowId)!.shrink).toEqual({ from: 4, to: 3 });
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(5);
  });

  it('tabs a person closes are never held back, even most of a Space', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 8));
    for (const t of w.fx.windows.get(a.windowId)!.tabs.filter((x) => !x.pinned).slice(0, 6)) await w.fx.userCloseTab(t.id);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(2);
    expect(w.engine.bindings.get(a.windowId)!.shrink).toBeUndefined();
  });
});

describe('copies, cleanup, restore and saving', () => {
  it('a duplicated Space keeps the legacy-resource mark and keep-running flag of its tabs', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'IMPORT_WORKONA', rawJson: synthetic, options: { includeEmptyArchived: false, importLegacyResourcesAsTabs: true } });
    const res = (await live(w)).find((t) => t.importedFrom === 'workona-resource')!;
    const { spaceId } = await rpc(w.engine, { type: 'DUPLICATE_SPACE', spaceId: res.spaceId });
    expect((await w.engine.lib.tabsOf(spaceId)).filter((t) => t.importedFrom === 'workona-resource').length).toBeGreaterThan(0);
  });

  it('an exact-address cleanup leaves a tab that moved on to a different address', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', [u('same'), u('same'), u('other')]);
    await w.fx.advance(2000);
    const removals = (await rpc(w.engine, { type: 'LIST_DUPLICATES', spaceId: a.spaceId })).filter((g: any) => g.match === 'strict').flatMap((g: any) => g.remove);
    const dup = w.fx.windows.get(a.windowId)!.tabs.filter((t) => t.url === u('same'))[1]!;
    await w.fx.userNavigate(dup.id, `${u('same')}?utm_source=changed`);
    await rpc(w.engine, { type: 'APPLY_DUPLICATE_CLEANUP', removals, match: 'strict', expectedLibraryHlc: w.engine.lib.libraryHlc() });
    await w.fx.advance(2000);
    expect(pages(w, a.windowId)).toContain(`${u('same')}?utm_source=changed`);
  });

  it('a restore that changes the address of an open tab keeps both pages', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    await w.fx.advance(2000);
    const file = JSON.parse((await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false })).json);
    const future = '1999999999999:0000:aaaaaaaa';
    const i = file.tabs.findIndex((t: any) => t.url === u('a/0'));
    file.tabs[i] = { ...file.tabs[i], url: u('from-backup'), strictUrlKey: u('from-backup'), looseUrlKey: 'example.com/from-backup', hlc: future, fieldHlcs: { ...file.tabs[i].fieldHlcs, url: future, strictUrlKey: future, looseUrlKey: future } };
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    await w.fx.advance(2000);
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual([u('a/0'), u('a/1'), u('from-backup')].sort());
    expect(pages(w, a.windowId).sort()).toEqual([u('a/0'), u('a/1'), u('from-backup')].sort());
  });

  it('a save that fails is shown as not saved and is tried again', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    await w.fx.advance(2000);
    await w.fx.userOpenTab(a.windowId, u('new'));
    await w.fx.advance(600);
    w.fx.failNext('windows.get', 'Unexpected failure', 1, (args) => args[0] === a.windowId);
    await w.fx.advance(1500);
    expect((await w.engine.runtimeView()).bindings[a.windowId]).toMatchObject({ saveFailed: true });
    await w.fx.advance(4000);
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('new'));
    expect((await w.engine.runtimeView()).bindings[a.windowId]!.saveFailed).toBeUndefined();
  });

  it('a Space created and filled directly gets its first backup without waiting an hour', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Direct', openInWindowId: w.win });
    await w.fx.settle();
    expect(w.fx.downloadsLog).toHaveLength(0); // nothing worth backing up yet
    await w.fx.userOpenTab(w.win, u('brand-new'));
    await w.fx.advance(5000);
    expect(w.fx.downloadsLog.length).toBeGreaterThan(0);
  });

  it('the previous tab is remembered across windows and can be focused again', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 1));
    const ta = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/1'))!;
    const tb = w.fx.windows.get(b.windowId)!.tabs.find((t) => t.url === u('b/0'))!;
    await w.fx.api.tabs.update(ta.id, { active: true });
    await w.fx.settle();
    await w.fx.api.tabs.update(tb.id, { active: true });
    await w.fx.settle();
    const rt = await w.engine.runtimeView();
    expect(rt.previousTab).toMatchObject({ chromeTabId: ta.id, windowId: a.windowId, spaceId: a.spaceId });
    const hlc = w.engine.lib.libraryHlc();
    await rpc(w.engine, { type: 'FOCUS_CHROME_TAB', chromeTabId: ta.id });
    expect(w.fx.windows.get(a.windowId)!.focused).toBe(true);
    expect(w.fx.tab(ta.id)!.active).toBe(true);
    expect(w.engine.lib.libraryHlc()).toBe(hlc);
  });
});

describe('quit and restart with a Vault', () => {
  it('pages the Vault held when the browser quit are closed after the restart, and only those', async () => {
    const { w, a, b } = await closedB();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId }); // A rests in the Vault
    await w.fx.settle();
    const snapshot = [...w.fx.windows.values()].map((x) => ({ ...x, tabs: x.tabs.map((t) => ({ ...t })) }));
    // The quit: every window closes, the Vault included, and the worker hears about it.
    for (const win of [...w.fx.windows.keys()]) await w.fx.userCloseWindow(win);
    await w.fx.settle();
    for (const x of snapshot) w.fx.windows.set(x.id, x as never);
    w.fx.windows.get(w.engine.vaultWindowId ?? snapshot.find((x) => x.tabs.some((t) => t.url.includes('/vault.html')))!.id)!.tabs.push({ ...snapshot[0]!.tabs[0]!, id: 9001, url: u('opened-in-vault'), title: 'x', pinned: false, active: false });
    w.fx.restartBrowser();
    const engine = await startWorker(w.fx, w.db, { startup: true });
    await w.fx.advance(9000);
    expect(w.fx.allTabs().filter((t) => t.url.includes('/a/'))).toHaveLength(0);
    expect(w.fx.allTabs().filter((t) => t.url.includes('/vault.html'))).toHaveLength(0);
    expect(w.fx.allTabs().some((t) => t.url === u('opened-in-vault'))).toBe(true);
    expect(await tabUrls(engine, a.spaceId)).toEqual(urls('a', 3));
    expect((await spaces(engine)).filter((s) => s.isTemporary).map((s) => s.title)).toEqual(['example.com']);
  });
});
