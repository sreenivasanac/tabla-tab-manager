import { describe, expect, it } from 'vitest';
import { pickMaterialized } from '../../src/engine/pure';
import { duplicateRows, findDuplicates } from '../../src/importer/duplicates';
import { installed, namedSpace, rpc, startWorker, tabUrls, u, urls } from './harness';

// Regression checks for review round 3 and the approved design-review tweaks.
const SHARE = 'https://tabla.pragnyalabs.com/s/tok#k=SECRET777';

async function closedB(mode: 'vault' | 'close' = 'vault') {
  const w = await installed();
  if (mode === 'close') await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
  const a = await namedSpace(w, 'A', urls('a', 3));
  const b = await namedSpace(w, 'B', urls('b', 3));
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
  await w.fx.settle();
  return { w, a, b };
}

describe('review round 3 regressions', () => {
  it('previousTab in Vault mode keeps its real Space, redacts share keys, and switches back without focusing the Vault', async () => {
    const { w, a, b } = await closedB('vault');
    const tabA0 = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/0'))!;
    w.fx.tab(tabA0.id)!.title = `Shared: ${SHARE}`;
    await w.fx.ev.tabActivated.emit({ tabId: tabA0.id, windowId: a.windowId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    const tabB0 = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('b/0'))!;
    await w.fx.ev.tabActivated.emit({ tabId: tabB0.id, windowId: a.windowId });
    await w.fx.settle();

    const view = await w.engine.runtimeView();
    expect(view.previousTab?.spaceId).toBe(a.spaceId);
    expect(view.previousTab?.title).not.toContain('SECRET777');
    expect(view.previousTab?.title).toContain('/s/tok');

    const vaultWin = w.engine.vaultWindowId !== null ? w.fx.windows.get(w.engine.vaultWindowId) : undefined;
    await rpc(w.engine, { type: 'FOCUS_CHROME_TAB', chromeTabId: tabA0.id, windowId: a.windowId });
    await w.fx.settle();
    if (vaultWin) expect(vaultWin.focused).toBe(false);
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
  });

  it('concurrent Vault switches keep rollback state per call so a failed switch never mixes Spaces', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 2));
    const c = await namedSpace(w, 'C', urls('c', 2));
    const d = await namedSpace(w, 'D', urls('d', 2));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: d.spaceId });
    await w.fx.settle();

    let injected = false;
    w.fx.failNext('tabs.move', 'Injected outgoing move failure', 1, (args) => {
      const target = args[1] as { windowId?: number } | undefined;
      const inA = w.fx.windows.get(a.windowId)?.tabs.some((t) => t.url.includes('/b/'));
      const hit = !!inA && target?.windowId === w.engine.vaultWindowId;
      if (hit) injected = true;
      return hit;
    });

    const [r1, r2] = await Promise.all([
      w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId }),
      w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: c.windowId, targetSpaceId: d.spaceId }),
    ]);
    await w.fx.advance(1000);
    expect(r2.ok).toBe(true);
    // The failure must really have been injected into A's switch, or nothing below tests a rollback.
    expect(injected).toBe(true);
    expect(r1).toMatchObject({ ok: false, code: 'PARTIAL' });
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 2));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 2));
    expect(await tabUrls(w.engine, d.spaceId)).toEqual(urls('d', 2));
  });

  it('undoing ADOPT_WINDOW leaves the Space active when one of its tabs was edited', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('adopt/old')]);
    const adopted = await rpc<{ spaceId: string; batchId: string }>(w.engine, { type: 'ADOPT_WINDOW', windowId: win });
    const t = w.fx.windows.get(win)!.tabs.find((x) => x.url === u('adopt/old'))!;
    await w.fx.userNavigate(t.id, u('adopt/edited'));
    await w.fx.advance(2000);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: adopted.batchId });
    await w.fx.settle();
    const sp = await w.engine.lib.get('spaces', adopted.spaceId);
    expect(sp?.state).toBe(0);
    expect(await tabUrls(w.engine, adopted.spaceId)).toEqual([u('adopt/edited')]);
  });

  it('DELETE_SPACE rejects stale HLC before closing the window and protects concurrent MOVE_TABS', async () => {
    const { w, a, b } = await closedB();
    const staleHlc = w.engine.lib.libraryHlc();
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: a.spaceId, patch: { title: 'A renamed' } });
    const staleRes = await w.engine.handleMessage({ type: 'DELETE_SPACE', spaceId: a.spaceId, expectedLibraryHlc: staleHlc });
    expect(staleRes).toMatchObject({ ok: false, code: 'STALE' });
    expect(w.fx.windows.has(a.windowId)).toBe(true);
    expect((await w.engine.lib.get('spaces', a.spaceId))?.state).toBe(0);

    const hlc2 = w.engine.lib.libraryHlc();
    const bTab = (await w.engine.lib.tabsOf(b.spaceId))[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [bTab.id], fromSpaceId: b.spaceId, toSpaceId: a.spaceId });
    const raceRes = await w.engine.handleMessage({ type: 'DELETE_SPACE', spaceId: a.spaceId, expectedLibraryHlc: hlc2 });
    expect(raceRes).toMatchObject({ ok: false, code: 'STALE' });
    expect((await w.engine.lib.get('spaces', a.spaceId))?.state).toBe(0);
    expect((await w.engine.lib.tabsOf(a.spaceId)).some((t) => t.url === bTab.url)).toBe(true);
  });

  it('cold restart without onStartup with an empty Space open alongside a populated Space still takes B1', async () => {
    const w = await installed();
    const emptyWin = await w.fx.userOpenWindow([]);
    const { spaceId: emptyId } = await rpc<{ spaceId: string }>(w.engine, { type: 'CREATE_SPACE', title: 'Empty' });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: emptyWin, targetSpaceId: emptyId });
    const work = await namedSpace(w, 'Work', urls('work', 4));
    await w.fx.advance(2000);

    w.fx.restartBrowser({ restore: true, keepIds: true });
    // Partial restore (3 of 4 tabs, meeting min(3, |M|)) in a fresh window ID while Empty's window ID holds no real pages.
    const ew = w.fx.windows.get(emptyWin)!;
    ew.tabs = ew.tabs.filter((t) => t.url.includes('/home.html'));
    const ww = w.fx.windows.get(work.windowId)!;
    const partial = ww.tabs.filter((t) => t.url !== u('work/3'));
    w.fx.windows.delete(work.windowId);
    const newId = 9901;
    w.fx.windows.set(newId, { ...ww, id: newId, tabs: partial.map((t) => ({ ...t, windowId: newId, id: t.id + 1000 })) });

    const engine = await startWorker(w.fx, w.db);
    await w.fx.advance(6000);
    expect(await tabUrls(engine, work.spaceId)).toEqual(urls('work', 4));
    expect((await engine.lib.all('spaces')).filter((s) => s.isTemporary && s.state === 0)).toHaveLength(0);
  });

  it('openInNewWindow serializes with classifyWindow so a Space is never bound to two windows', async () => {
    const { w, b } = await closedB();
    const reopened = await w.fx.userOpenWindow(urls('b', 3));
    const [r1] = await Promise.all([
      rpc(w.engine, { type: 'SWITCH_SPACE', windowId: w.win, targetSpaceId: b.spaceId, openInNewWindow: true }),
      w.engine.classifyWindow(reopened, true),
    ]);
    await w.fx.advance(1000);
    expect(r1).toBeDefined();
    const owners = [...w.engine.bindings.values()].filter((x) => x.spaceId === b.spaceId);
    expect(owners).toHaveLength(1);
  });

  it('RESTORE_BACKUP refuses malformed JSON without writing a snapshot and rejects cross-Space tabGroupId', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    const b = await namedSpace(w, 'B', urls('b', 1));
    const before = (await w.engine.snaps.list('global')).length;
    const bad = await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: '{"not":"a backup"}', expectedLibraryHlc: w.engine.lib.libraryHlc() });
    expect(bad).toMatchObject({ ok: false, code: 'INVALID_FILE' });
    expect((await w.engine.snaps.list('global')).length).toBe(before);

    const payload = await w.engine.backup.payload();
    const gId = '01JGROUP000000000000000001';
    const hlc = w.engine.lib.libraryHlc();
    payload.tabGroups.push({ id: gId, spaceId: a.spaceId, title: 'Group A', color: 'blue', collapsed: false, state: 0, hlc, fieldHlcs: { title: hlc, color: hlc, collapsed: hlc, state: hlc } });
    const tabB = payload.tabs.find((t) => t.spaceId === b.spaceId)!;
    tabB.tabGroupId = gId;
    const cross = await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: JSON.stringify(payload), expectedLibraryHlc: w.engine.lib.libraryHlc() });
    expect(cross).toMatchObject({ ok: false, code: 'INVALID_FILE' });
  });

  it('duplicateRows in Same page mode never puts one tab in two rows', () => {
    const groups = findDuplicates([
      { id: 't1', spaceId: 's', strictUrlKey: 'https://a.example.com/', looseUrlKey: 'a.example.com/', title: 'A', url: 'https://a.example.com/', order: 0 },
      { id: 't2', spaceId: 's', strictUrlKey: 'https://a.example.com/', looseUrlKey: 'a.example.com/', title: 'A', url: 'https://a.example.com/', order: 1 },
      { id: 't3', spaceId: 's', strictUrlKey: 'https://a.example.com/?utm_source=x', looseUrlKey: 'a.example.com/', title: 'A', url: 'https://a.example.com/?utm_source=x', order: 2 },
    ]);
    const rows = duplicateRows(groups, 'loose');
    const seen = rows.flatMap((r) => r.tabs.map((t) => t.id));
    expect(rows).toHaveLength(1);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('pickMaterialized keeps tabGroupId and splitViewPairId clusters atomic across the threshold', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `t${i}`,
      ...(i >= 10 && i <= 14 ? { tabGroupId: 'grp1' } : {}),
      ...(i === 24 || i === 25 ? { splitViewPairId: 'pair1' } : {}),
    }));
    const { load } = pickMaterialized(items, 't18', 30, 10); // window roughly t13..t23 -> touches grp1
    for (const id of ['t10', 't11', 't12', 't13', 't14']) expect(load).toContain(id);
    const { load: load2 } = pickMaterialized(items, 't20', 30, 8); // touches pair1 at t24
    if (load2.includes('t24')) expect(load2).toContain('t25');
  });

  it('never calls downloads.setUiOptions and never stores customBackupDirHandle in IDB', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 1));
    await w.engine.backup.run(true);
    expect(w.fx.calls.filter((c) => c.method === 'downloads.setUiOptions')).toHaveLength(0);
    expect(await w.engine.lib.getMeta('customBackupDirHandle')).toBeUndefined();
  });

  it('REORDER_TABS persists the new order', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    const reversed = [...tabs].reverse().map((t) => t.id);
    await rpc(w.engine, { type: 'REORDER_TABS', spaceId: a.spaceId, orderedIds: reversed });
    expect((await w.engine.lib.tabsOf(a.spaceId)).map((t) => t.id)).toEqual(reversed);
  });

  it('Split View updates trigger save, restore via createSplit, and degrade cleanly when createSplit is absent', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
    const a = await namedSpace(w, 'A', urls('a', 3));
    const winTabs = w.fx.windows.get(a.windowId)!.tabs;
    const t0 = winTabs.find((t) => t.url === u('a/0'))!;
    const t1 = winTabs.find((t) => t.url === u('a/1'))!;
    await w.fx.userSplit(t0.id, t1.id);
    await w.fx.advance(2500);
    const saved = await w.engine.lib.tabsOf(a.spaceId);
    const p0 = saved.find((t) => t.url === u('a/0'))?.splitViewPairId;
    const p1 = saved.find((t) => t.url === u('a/1'))?.splitViewPairId;
    expect(p0).toBeTruthy();
    expect(p0).toBe(p1);

    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: w.win, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(w.fx.calls.some((c) => c.method === 'tabs.createSplit')).toBe(true);

    // Without Chrome 155+ createSplit support, reopening still succeeds with all tabs intact.
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: a.spaceId });
    delete (w.fx.platform(w.db).chrome.tabs as { createSplit?: unknown }).createSplit;
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: w.win, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 3));
  });

  it('concurrent Snapshots.record calls assign unique seq values and honor the per-Space cap', async () => {
    const w = await installed();
    const spaceId = '01JCONCURRENTSNAPSHOT00001';
    for (let i = 0; i < 499; i++) {
      await w.engine.snaps.record(spaceId, { tabs: [{ id: `t${i}`, url: u(`s/${i}`), title: `T${i}`, pinned: false }] }, 'seed', 1_000_000 + i, true);
    }
    await Promise.all([
      w.engine.snaps.record(spaceId, { tabs: [{ id: 'ta', url: u('s/a'), title: 'A', pinned: false }] }, 'a', 2_000_001, true),
      w.engine.snaps.record(spaceId, { tabs: [{ id: 'tb', url: u('s/b'), title: 'B', pinned: false }] }, 'b', 2_000_002, true),
    ]);
    const rows = await w.engine.lib.db.getAllFromIndex('versions', 'bySpaceSeq', IDBKeyRange.bound([spaceId, 0], [spaceId, Number.MAX_SAFE_INTEGER]));
    // Exactly the cap, both new snapshots kept (no sequence collision), and an old seed pruned instead.
    expect(rows).toHaveLength(500);
    const ids = rows.flatMap((r) => r.tabs.map((t) => t.id));
    expect(ids).toEqual(expect.arrayContaining(['ta', 'tb']));
    expect(ids).not.toContain('t0');
    const seqs = rows.map((r) => r.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('cancels a stalled backup download on the 60 s timeout', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 1));
    await w.fx.settle();
    w.fx.manualDownloads = true;
    const runPromise = w.engine.backup.run(true);
    for (let i = 0; i < 50 && !w.fx.downloadsLog.some((d) => d.state === 'in_progress'); i++) await new Promise((r) => setImmediate(r));
    await w.fx.advance(61_000);
    const status = await runPromise;
    expect(status.state).toBe('interrupted');
    expect(w.fx.calls.some((c) => c.method === 'downloads.cancel')).toBe(true);
  });
});
