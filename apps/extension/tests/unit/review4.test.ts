import { describe, expect, it } from 'vitest';
import { homeTabs, installed, namedSpace, pages, rpc, tabUrls, u, urls, type World } from './harness';

// Regression checks for the CodeRabbit review of PR #1.

const journal = async (w: World, prefix: string) => (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((j) => j.label.startsWith(prefix));

describe('PR #1 review regressions', () => {
  it('a switch whose log entry cannot be written gives its reservation back', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 2));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await w.fx.settle();
    const db = w.engine.lib.db;
    const put = db.put.bind(db);
    let failed = false;
    (db as any).put = (store: string, ...rest: unknown[]) => {
      if (store === 'wal' && !failed) { failed = true; return Promise.reject(new Error('disk full')); }
      return (put as any)(store, ...rest);
    };
    const first = await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect(failed).toBe(true);
    expect(first.ok).toBe(false);
    expect(w.engine.reserved.has(b.spaceId)).toBe(false);
    // Storage recovered: the same switch now goes through instead of answering BUSY forever.
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('b', 2));
  });

  it('a window pin the target Space reuses stays saved in the target Space', async () => {
    const w = await installed();
    const pin = u('mail');
    const winA = await w.fx.userOpenWindow([pin, ...urls('a', 4)], { pinned: [true] });
    await w.fx.advance(4000);
    const aSpace = w.engine.bindings.get(winA)!.spaceId;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: aSpace, patch: { title: 'A' } });
    const winB = await w.fx.userOpenWindow([pin, ...urls('b', 4)], { pinned: [true] });
    await w.fx.advance(4000);
    const bSpace = w.engine.bindings.get(winB)!.spaceId;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: bSpace, patch: { title: 'B' } });
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: bSpace });
    await w.fx.settle();
    expect(await tabUrls(w.engine, bSpace)).toEqual([pin, ...urls('b', 4)]);

    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: bSpace });
    await w.fx.advance(2000);
    // One pinned copy of the page in the window, now B's, and B's saved pin survives B's saves.
    expect(w.fx.windows.get(winA)!.tabs.filter((t) => t.url === pin)).toHaveLength(1);
    const pinTab = w.fx.windows.get(winA)!.tabs.find((t) => t.url === pin)!;
    expect(w.engine.parked.has(pinTab.id)).toBe(false);
    expect(await tabUrls(w.engine, bSpace)).toEqual([pin, ...urls('b', 4)]);
    expect(await tabUrls(w.engine, aSpace)).toContain(pin);
  });

  it('a Home Tab taken to a website keeps the page and gets a new Home Tab', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const home = homeTabs(w, a.windowId)[0]!;
    await w.fx.userNavigate(home.id, u('typed'));
    await w.fx.advance(2000);
    const homes = homeTabs(w, a.windowId);
    expect(homes).toHaveLength(1);
    expect(homes[0]).toMatchObject({ pinned: true, index: 0 });
    expect(homes[0]!.id).not.toBe(home.id);
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('typed'));
  });

  it('a failed final save keeps the closed window bound so it can be saved later', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    await w.fx.advance(2000);
    // A page visited just before the window closes, never saved by the debounced save.
    const t1 = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/1'))!;
    await w.fx.userNavigate(t1.id, u('late'));
    const apply = (w.engine as any).applyTabs.bind(w.engine);
    let fail = true;
    (w.engine as any).applyTabs = (...args: unknown[]) => (args[2] === 'window-closed' && fail ? Promise.reject(new Error('disk full')) : apply(...args));
    await w.fx.userCloseWindow(a.windowId);
    await w.fx.advance(5000);
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
    expect(await tabUrls(w.engine, a.spaceId)).not.toContain(u('late'));
    // Storage is back: the next pass finds the binding and its last-seen tabs, and saves them.
    fail = false;
    await w.engine.finalizeWindowClosed(a.windowId);
    expect(w.engine.bindings.has(a.windowId)).toBe(false);
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('late'));
  });

  it('two switches that need the Vault at the same moment share one Vault window', async () => {
    const w = await installed();
    expect(w.engine.vaultWindowId).toBeNull();
    // What two first switches in two windows do at once, without the timing luck of a full switch.
    const ensure = () => (w.engine as any).ensureVault() as Promise<number>;
    const [x, y] = await Promise.all([ensure(), ensure()]);
    await w.fx.settle();
    expect(x).toBe(y);
    const vaults = [...w.fx.windows.values()].filter((win) => win.tabs.some((t) => t.url.includes('/vault.html')));
    expect(vaults.map((v) => v.id)).toEqual([w.engine.vaultWindowId]);
  });

  it('undo leaves a field that was edited back to the same value (B -> C -> B)', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'B' } });
    const first = await journal(w, 'Edit');
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'C' } });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'B' } });
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: first.batchId });
    expect((await w.engine.lib.get('spaces', spaceId))!.title).toBe('B');
    expect(res.skipped).toBeGreaterThanOrEqual(1);
  });

  it('undoing a tab move never puts the tab back into a deleted Space', async () => {
    const w = await installed();
    const { spaceId: a } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const { spaceId: b } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'B' });
    await w.engine.lib.commit((wr) => { wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.t, a, { url: u('t'), order: 0 })); });
    const tab = (await w.engine.lib.tabsOf(a))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [tab.id], fromSpaceId: a, toSpaceId: b });
    const move = await journal(w, 'Move');
    await rpc(w.engine, { type: 'DELETE_SPACE', spaceId: a, expectedLibraryHlc: w.engine.lib.libraryHlc() });
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: move.batchId });
    expect((await w.engine.lib.get('tabs', tab.id))).toMatchObject({ spaceId: b, state: 0 });
    expect(await tabUrls(w.engine, b)).toEqual([u('t')]);
    expect(res.skipped).toBeGreaterThanOrEqual(1);
  });

  it('undoing a tab move never gives the tab back a group from a Space it is no longer in', async () => {
    const w = await installed();
    const { spaceId: a } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const { spaceId: b } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'B' });
    const { spaceId: c } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'C' });
    await w.engine.lib.commit((wr) => { wr.create('tabs', { ...w.engine.lib.tabFields(w.fx.clock.t, a, { url: u('t'), order: 0 }), tabGroupId: 'g-a' } as never); });
    const tab = (await w.engine.lib.tabsOf(a))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [tab.id], fromSpaceId: a, toSpaceId: b });
    const move = await journal(w, 'Move');
    // Dragged B -> C -> B: each drag patches only spaceId, so the tabGroupId clock is untouched.
    for (const to of [c, b]) {
      const cur = (await w.engine.lib.get('tabs', tab.id))!;
      await w.engine.lib.commit((wr) => { wr.patch('tabs', cur as never, { spaceId: to } as never); });
    }
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: move.batchId });
    const after = (await w.engine.lib.get('tabs', tab.id))!;
    expect(after.spaceId).toBe(b);
    expect(after.tabGroupId).toBeUndefined();
  });

  it('undoing a tab move drops a group the tab joined in the other Space after the move', async () => {
    const w = await installed();
    const { spaceId: a } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'A' });
    const { spaceId: b } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'B' });
    await w.engine.lib.commit((wr) => { wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.t, a, { url: u('t'), order: 0 })); });
    const tab = (await w.engine.lib.tabsOf(a))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [tab.id], fromSpaceId: a, toSpaceId: b });
    const move = await journal(w, 'Move');
    const cur = (await w.engine.lib.get('tabs', tab.id))!;
    await w.engine.lib.commit((wr) => {
      wr.create('tabGroups', { id: 'g-b', state: 0, spaceId: b, title: 'In B', color: 'blue', collapsed: false } as never);
      wr.patch('tabs', cur as never, { tabGroupId: 'g-b' } as never);
    });
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: move.batchId });
    const after = (await w.engine.lib.get('tabs', tab.id))!;
    expect(after.spaceId).toBe(a);
    expect(after.tabGroupId).toBeUndefined();
  });

  it('undo of an adoption that is still saving its tabs waits and reverts all of them', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow(urls('adopt', 3));
    const adopting = rpc<{ spaceId: string; batchId: string }>(w.engine, { type: 'ADOPT_WINDOW', windowId: win });
    // The record is listed as soon as the first commit lands, before the tabs are appended to it.
    let entry: any;
    for (let i = 0; i < 200 && !entry; i++) { entry = await journal(w, 'Adopt'); if (!entry) await new Promise((r) => setImmediate(r)); }
    expect(entry).toBeDefined();
    const undoing = rpc(w.engine, { type: 'UNDO_BATCH', batchId: entry.batchId });
    const [adopted] = await Promise.all([adopting, undoing]);
    await w.fx.settle();
    const row = await w.engine.lib.db.get('undoJournal', entry.batchId);
    expect(row!.ops.filter((o) => o.store === 'tabs')).toHaveLength(3); // the appended tab ops were kept
    expect((await w.engine.lib.get('spaces', adopted.spaceId))?.state).toBe(2);
    expect(await tabUrls(w.engine, adopted.spaceId)).toEqual([]);
  });

  it('a restore never leaves a tab in a tab group of another Space', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 1));
    const ids = w.fx.windows.get(a.windowId)!.tabs.filter((t) => t.url.startsWith(u('a/'))).map((t) => t.id);
    const gid = await w.fx.api.tabs.group({ tabIds: ids });
    await w.fx.api.tabGroups.update(gid, { title: 'Docs' });
    await w.fx.ev.tabUpdated.emit(ids[0]!, { groupId: gid }, { ...w.fx.tab(ids[0]!)! });
    await w.fx.advance(2000);
    const [t0] = await w.engine.lib.tabsOf(a.spaceId);
    expect(t0!.tabGroupId).toBeDefined();
    const file = JSON.parse((await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false })).json);
    // The tab moves to B here (its group is cleared with a fresh clock)...
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [t0!.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId });
    await w.fx.settle();
    // Both Spaces closed: no live window save can tidy up after the restore.
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await w.fx.settle();
    // ...while the backup's copy has a newer clock on its group membership only.
    const future = '1999999999999:0000:aaaaaaaa';
    const ft = file.tabs.find((t: any) => t.id === t0!.id);
    ft.hlc = future;
    ft.fieldHlcs = { ...ft.fieldHlcs, tabGroupId: future };
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    const after = (await w.engine.lib.get('tabs', t0!.id))!;
    expect(after.spaceId).toBe(b.spaceId);
    expect(after.tabGroupId).toBeUndefined();
  });

  it('snapshot import counts only the snapshots it kept', async () => {
    const w = await installed();
    const spaceId = '01JIMPORTCOUNT000000000001';
    for (let i = 0; i < 500; i++) await w.engine.snaps.record(spaceId, { tabs: [{ id: `t${i}`, url: u(`s/${i}`), title: `T${i}`, pinned: false }] }, 'seed', 2_000_000 + i, true);
    const older = { id: '01JOLDSNAPSHOT000000000001', spaceId, createdAt: 1_000_000, reason: 'switch', activeTabId: null, tabGroups: [], tabs: [{ id: 'old', url: u('old'), title: 'Old', pinned: false }] };
    expect(await w.engine.snaps.importAll([older])).toBe(0);
    expect(await w.engine.snaps.count(spaceId)).toBe(500);
  });

  it('a tab group rename alone is a new snapshot', async () => {
    const w = await installed();
    const spaceId = '01JGROUPRENAMESNAPSHOT0001';
    const tabs = [{ id: 't', url: u('g'), title: 'G', pinned: false, tabGroupId: 'g1' }];
    expect(await w.engine.snaps.record(spaceId, { tabs, tabGroups: [{ id: 'g1', title: 'Docs', color: 'blue', collapsed: false }] }, 'save', 1_000, true)).not.toBeNull();
    expect(await w.engine.snaps.record(spaceId, { tabs, tabGroups: [{ id: 'g1', title: 'Docs', color: 'blue', collapsed: false }] }, 'save', 2_000, true)).toBeNull();
    expect(await w.engine.snaps.record(spaceId, { tabs, tabGroups: [{ id: 'g1', title: 'Reading', color: 'blue', collapsed: false }] }, 'save', 3_000, true)).not.toBeNull();
    expect((await w.engine.snaps.list(spaceId))[0]!.tabGroups[0]!.title).toBe('Reading');
  });
});
