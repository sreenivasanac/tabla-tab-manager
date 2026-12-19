import { describe, expect, it } from 'vitest';
import { LOCK, PARKED_GROUP_MARKER } from '@tabla/shared-schema';
import { homeTabs, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, urls, type World } from './harness';

/** Two named Spaces: A stays open in its window, B is closed (saved only). */
async function twoSpaces(mode: 'vault' | 'close' = 'vault') {
  const w = await installed();
  if (mode === 'close') await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
  const a = await namedSpace(w, 'A', urls('a', 4));
  const b = await namedSpace(w, 'B', urls('b', 3));
  await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
  await w.fx.settle();
  return { w, a, b };
}
const liveCount = (w: World) => w.fx.allTabs().filter((t) => !t.url.startsWith('chrome-extension://') && t.url !== 'chrome://newtab/').length;
const savedCount = async (w: World) => (await w.engine.lib.all('tabs')).filter((t) => t.state === 0).length;

describe('Vault switch (default)', () => {
  it('moves the outgoing tabs to a minimized Vault window and loses nothing', async () => {
    const { w, a, b } = await twoSpaces();
    const aTabIds = w.fx.windows.get(a.windowId)!.tabs.filter((t) => !t.pinned).map((t) => t.id);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(b.spaceId);
    expect(pages(w, a.windowId)).toEqual(urls('b', 3));
    expect(homeTabs(w, a.windowId)).toMatchObject([{ pinned: true, index: 0 }]);
    const vault = w.fx.windows.get(w.engine.vaultWindowId!)!;
    expect(vault.state).toBe('minimized');
    expect(vault.tabs[0]).toMatchObject({ pinned: true, url: w.engine.vaultUrl });
    // The very same browser tabs (scroll, forms and audio intact) now sit in the Vault.
    expect(vault.tabs.slice(1).map((t) => t.id)).toEqual(aTabIds);
    expect([...w.engine.vaultTabs.values()].every((e) => e.spaceId === a.spaceId)).toBe(true);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 3));
    // Switching back brings the same live tabs home.
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(w.fx.windows.get(a.windowId)!.tabs.filter((t) => !t.pinned).map((t) => t.id)).toEqual(aTabIds);
    expect(await savedCount(w)).toBe(7);
    expect(w.fx.locks.log).toContain(LOCK.win(a.windowId));
    expect(w.fx.locks.log).toContain(LOCK.commit);
  });

  it('the Vault window is never treated as a Space or given a Home Tab', async () => {
    const { w, a, b } = await twoSpaces();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.advance(5000);
    const vaultId = w.engine.vaultWindowId!;
    expect(w.engine.bindings.has(vaultId)).toBe(false);
    expect(homeTabs(w, vaultId)).toHaveLength(0);
    expect((await spaces(w.engine)).map((s) => s.title).sort()).toEqual(['A', 'B']);
  });

  it('closing the Vault window loses zero tabs: the Space reopens from the database', async () => {
    const { w, a, b } = await twoSpaces();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.userCloseWindow(w.engine.vaultWindowId!);
    await w.fx.advance(2000);
    expect(w.engine.vaultWindowId).toBeNull();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(b.spaceId); // the open window is not disturbed
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('a', 4));
    expect(await savedCount(w)).toBe(7);
  });

  it('focuses the other window when the target Space is already open there', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 2));
    const before = w.fx.allTabs().length;
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect(res.windowId).toBe(b.windowId);
    expect(w.fx.windows.get(b.windowId)!.focused).toBe(true);
    expect(w.fx.allTabs().length).toBe(before);
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
  });

  it('switching from an unnamed session opens the target in a new window and leaves the session untouched', async () => {
    const { w, b } = await twoSpaces();
    const temp = await w.fx.userOpenWindow([u('news/1'), u('news/2')]);
    await w.fx.advance(4000);
    const tempSpace = w.engine.bindings.get(temp)!.spaceId;
    const tempTabIds = w.fx.windows.get(temp)!.tabs.map((t) => t.id);
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: temp, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(res.windowId).not.toBe(temp);
    expect(w.fx.windows.get(temp)!.tabs.map((t) => t.id)).toEqual(tempTabIds);
    expect(w.engine.bindings.get(temp)?.spaceId).toBe(tempSpace);
    expect(pages(w, res.windowId)).toEqual(urls('b', 3));
    expect(w.engine.vaultTabs.size).toBe(0); // must never happen: an unnamed session's tabs in the Vault
  });

  it('an engine-created window gets exactly one binding and one Home Tab and no Unsaved session', async () => {
    const { w, b } = await twoSpaces();
    const temp = await w.fx.userOpenWindow([u('news/1')]);
    await w.fx.advance(4000);
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: temp, targetSpaceId: b.spaceId });
    await w.fx.advance(5000);
    expect([...w.engine.bindings.values()].filter((x) => x.windowId === res.windowId)).toHaveLength(1);
    expect(homeTabs(w, res.windowId)).toMatchObject([{ pinned: true, index: 0 }]);
    expect((await spaces(w.engine)).filter((s) => s.isTemporary)).toHaveLength(1); // only the news window
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 3));
  });

  it('switching from an unmanaged window captures it first, so its tabs are saved', async () => {
    const { w, b } = await twoSpaces();
    const stray = await w.fx.userOpenWindow([u('stray/1'), u('stray/2')]);
    w.engine.unmanaged.add(stray);
    w.engine.pendingClass.delete(stray);
    const res = await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: stray, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const captured = w.engine.bindings.get(stray)!;
    expect(await tabUrls(w.engine, captured.spaceId)).toEqual([u('stray/1'), u('stray/2')]);
    expect((await spaces(w.engine)).find((s) => s.id === captured.spaceId)).toMatchObject({ isTemporary: true });
    expect(res.windowId).not.toBe(stray);
  });

  it('two windows switching at the same time do not disturb each other', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const b = await namedSpace(w, 'B', urls('b', 3));
    const c = await namedSpace(w, 'C', urls('c', 2));
    const d = await namedSpace(w, 'D', urls('d', 2));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId });
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: d.spaceId });
    await w.fx.settle();
    await Promise.all([
      rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: c.spaceId }),
      rpc(w.engine, { type: 'SWITCH_SPACE', windowId: b.windowId, targetSpaceId: d.spaceId }),
    ]);
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('c', 2));
    expect(pages(w, b.windowId)).toEqual(urls('d', 2));
    expect(w.engine.fences.size).toBe(0);
    for (const [s, n] of [[a, 3], [b, 3], [c, 2], [d, 2]] as const) expect(await tabUrls(w.engine, s.spaceId)).toHaveLength(n);
    expect(await savedCount(w)).toBe(10);
  });

  it('rapid switches on one window run one after another, never at once', async () => {
    const { w, a, b } = await twoSpaces();
    await Promise.all([
      rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId }),
      rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId }),
    ]);
    await w.fx.settle();
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
    expect(pages(w, a.windowId)).toEqual(urls('a', 4));
    expect(await savedCount(w)).toBe(7);
  });

  it('a tab the person opens during the switch is kept and joins the target Space', async () => {
    const { w, a, b } = await twoSpaces();
    const switching = rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.userOpenTab(a.windowId, u('mid-switch'));
    await switching;
    await w.fx.advance(2000);
    // It is live (in the window, or in the Vault if it arrived before the outgoing save) and saved exactly once.
    expect(w.fx.allTabs().filter((t) => t.url === u('mid-switch'))).toHaveLength(1);
    const all = [...(await tabUrls(w.engine, a.spaceId)), ...(await tabUrls(w.engine, b.spaceId))];
    expect(all.filter((x) => x === u('mid-switch'))).toHaveLength(1);
    expect(all).toHaveLength(8);
    expect(w.engine.fences.size).toBe(0);
  });

  it('keeps tab groups (by stable id) and window-scoped pins across a switch', async () => {
    const w = await installed();
    const win = await w.fx.userOpenWindow([u('pin'), ...urls('a', 3)], { pinned: [true] });
    const byUrl = (url: string) => w.fx.windows.get(win)!.tabs.find((t) => t.url === url)!.id;
    const gid = await w.fx.api.tabs.group({ tabIds: [byUrl(u('a/0')), byUrl(u('a/1'))] });
    await w.fx.api.tabGroups.update(gid, { title: 'Docs', color: 'blue' });
    await w.fx.advance(4000);
    const aSpace = w.engine.bindings.get(win)!.spaceId;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: aSpace, patch: { title: 'A' } });
    const b = await namedSpace(w, 'B', urls('b', 2));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await w.fx.settle();
    const groups = await w.engine.lib.tabGroupsOf(aSpace);
    expect(groups).toMatchObject([{ title: 'Docs', color: 'blue' }]);
    const grouped = (await w.engine.lib.tabsOf(aSpace)).filter((t) => t.tabGroupId === groups[0]!.id);
    expect(grouped.map((t) => t.url)).toEqual([u('a/0'), u('a/1')]);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: win, targetSpaceId: b.spaceId });
    await w.fx.settle();
    // The pin belongs to the window: it stays put instead of travelling to the Vault.
    expect(w.fx.windows.get(win)!.tabs.filter((t) => t.pinned).map((t) => t.url)).toEqual([w.engine.homeUrl, u('pin')]);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 2)); // the pin is not copied into B
    expect(await tabUrls(w.engine, aSpace)).toContain(u('pin')); // and A keeps it
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: win, targetSpaceId: aSpace });
    await w.fx.advance(2000);
    expect(w.fx.windows.get(win)!.tabs.filter((t) => t.url === u('pin'))).toHaveLength(1); // not opened twice
    expect((await tabUrls(w.engine, aSpace)).filter((x) => x === u('pin'))).toHaveLength(1);
    expect(w.fx.windows.get(win)!.tabs.filter((t) => t.groupId === gid).map((t) => t.url)).toEqual([u('a/0'), u('a/1')]);
    expect((await w.engine.lib.tabGroupsOf(aSpace)).map((g) => g.id)).toEqual([groups[0]!.id]);
  });

  it('retries a transient drag lock three times before giving up', async () => {
    const { w, a, b } = await twoSpaces();
    w.fx.failNext('tabs.move', 'Tabs cannot be edited right now (user may be dragging a tab).', 3);
    const t0 = w.fx.clock.t;
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('b', 3));
    expect(w.fx.clock.t - t0).toBeGreaterThanOrEqual(100 + 200 + 300);
    expect(await savedCount(w)).toBe(7);
  });

  it('PartialRecovery: a failed switch puts every tab back and reports it', async () => {
    const { w, a, b } = await twoSpaces();
    const before = w.fx.windows.get(a.windowId)!.tabs.map((t) => t.id);
    // Every move into another window fails for good (not a transient drag lock).
    w.fx.failNext('tabs.move', 'Disk on fire', 2, (args) => (args[1] as { windowId?: number }).windowId !== undefined && (args[1] as { windowId?: number }).windowId !== a.windowId);
    const res = await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect(res).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.settle();
    expect(w.engine.bindings.get(a.windowId)?.spaceId).toBe(a.spaceId);
    expect(w.fx.windows.get(a.windowId)!.tabs.map((t) => t.id)).toEqual(before);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 3));
    expect(w.engine.fences.size).toBe(0);
    expect((await w.engine.lib.db.getAll('wal')).at(-1)).toMatchObject({ status: 'partial' });
  });

  it('tabs.onReplaced during a switch and inside the Vault re-keys every registry', async () => {
    const { w, a, b } = await twoSpaces();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const [vaultTabId, entry] = [...w.engine.vaultTabs][0]!;
    const replaced = await w.fx.replaceTab(vaultTabId);
    await w.fx.settle();
    expect(w.engine.vaultTabs.get(replaced)).toEqual(entry);
    expect(w.engine.vaultTabs.has(vaultTabId)).toBe(false);
    const liveId = Number(Object.keys(w.engine.bindings.get(a.windowId)!.tabMap)[0]);
    const liveRecord = w.engine.bindings.get(a.windowId)!.tabMap[liveId];
    const replaced2 = await w.fx.replaceTab(liveId);
    await w.fx.advance(2000);
    expect(w.engine.bindings.get(a.windowId)!.tabMap[replaced2]).toBe(liveRecord);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('a', 4));
    expect(await savedCount(w)).toBe(7);
  });

  it('evicts the least recently used Vault Space beyond the caps, never an audible tab', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { vaultMaxLiveSpaces: 2 } });
    const main = await namedSpace(w, 'S0', urls('s0', 2));
    const others: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const s = await namedSpace(w, `S${i}`, urls(`s${i}`, 2));
      await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: s.spaceId });
      others.push(s.spaceId);
    }
    await w.fx.settle();
    // Visit S1, S2, S3 in turn in the main window: S0, S1, S2 pile up in the Vault.
    const audible = w.fx.windows.get(main.windowId)!.tabs.find((t) => t.url === u('s0/1'))!;
    await w.fx.setAudible(audible.id, true);
    for (const id of others) { await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: main.windowId, targetSpaceId: id }); await w.fx.settle(); }
    const inVault = (spaceId: string) => [...w.engine.vaultTabs.values()].filter((e) => e.spaceId === spaceId).length;
    expect(inVault(others[0]!)).toBe(2); // S1
    expect(inVault(others[1]!)).toBe(2); // S2
    expect(inVault(main.spaceId)).toBe(1); // S0 was least recent: evicted, except its audible tab
    expect(w.fx.tab(audible.id)).toBeDefined();
    expect(await tabUrls(w.engine, main.spaceId)).toEqual(urls('s0', 2)); // evicted tabs stay saved
    const state = await rpc(w.engine, { type: 'GET_STATE' });
    expect(state.runtime.vault.spaces[main.spaceId]).toMatchObject({ tabCount: 1, audible: true });
    // Hover-mute touches only that Space's Vault tabs.
    await rpc(w.engine, { type: 'MUTE_SPACE_TABS', spaceId: main.spaceId, muted: true });
    expect(w.fx.tab(audible.id)!.mutedInfo.muted).toBe(true);
    expect(w.fx.allTabs().filter((t) => t.mutedInfo.muted)).toHaveLength(1);
  });

  it('never evicts a Vault tab whose saved copy is missing', async () => {
    const { w, a, b } = await twoSpaces();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const [cid, entry] = [...w.engine.vaultTabs][0]!;
    const rec = (await w.engine.lib.get('tabs', entry.tabId))!;
    await w.engine.lib.db.put('tabs', { ...rec, state: 2 }); // simulate a save that never landed
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { vaultMaxLiveSpaces: 0, vaultMaxLiveTabs: 0 } });
    const c = await namedSpace(w, 'C', urls('c', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: c.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: c.spaceId });
    await w.fx.settle();
    expect(w.fx.tab(cid)).toBeDefined(); // the only copy of that page is the live tab: it stays
    expect(w.fx.allTabs().filter((t) => t.url.includes('/a/'))).toHaveLength(1);
  });
});

describe('Close-on-switch (opt-in)', () => {
  it('opens the target first, then closes the outgoing tabs one by one', async () => {
    const { w, a, b } = await twoSpaces('close');
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(pages(w, a.windowId)).toEqual(urls('b', 3));
    expect(w.engine.vaultWindowId).toBeNull();
    expect(liveCount(w)).toBe(3);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
    const order = w.fx.calls.filter((c) => c.method === 'tabs.create' || c.method === 'tabs.remove').map((c) => c.method);
    expect(order.lastIndexOf('tabs.create')).toBeLessThan(order.indexOf('tabs.remove', order.lastIndexOf('tabs.create')));
    expect(w.fx.calls.filter((c) => c.method === 'tabs.remove' && Array.isArray(c.args[0]))).toHaveLength(0); // never one array call
    expect(w.fx.calls.some((c) => c.method === 'tabs.discard')).toBe(false);
  });

  it('parks audible tabs in a collapsed, marked group and lets them go 5 minutes after the sound stops', async () => {
    const { w, a, b } = await twoSpaces('close');
    const music = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/2'))!;
    await w.fx.setAudible(music.id, true);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const parked = w.fx.tab(music.id)!;
    expect(parked.windowId).toBe(a.windowId);
    expect(parked.autoDiscardable).toBe(false);
    const group = w.fx.groups.get(parked.groupId)!;
    expect(group.collapsed).toBe(true);
    expect(group.title.endsWith(PARKED_GROUP_MARKER)).toBe(true);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 3)); // a parked tab is a fixture of the window, not part of B
    await w.fx.advance(6 * 60_000);
    expect(w.fx.tab(music.id)).toBeDefined(); // still playing
    await w.fx.setAudible(music.id, false);
    await w.fx.advance(60_000);
    expect(w.fx.tab(music.id)).toBeDefined();
    await w.fx.advance(5 * 60_000);
    expect(w.fx.tab(music.id)).toBeUndefined();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
  });

  it('a page navigated just before the switch is saved as it is now, then closed', async () => {
    const { w, a, b } = await twoSpaces('close');
    const t = w.fx.windows.get(a.windowId)!.tabs.find((x) => x.url === u('a/1'))!;
    w.fx.tab(t.id)!.url = u('a/1-just-navigated'); // no event delivered yet
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('a/1-just-navigated'));
  });

  it('partial tabs.remove failure is reported and no saved tab is dropped', async () => {
    const { w, a, b } = await twoSpaces('close');
    w.fx.failNext('tabs.remove', 'Unexpected failure', 1);
    const res = await w.engine.handleMessage({ type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    expect(res).toMatchObject({ ok: false, code: 'PARTIAL' });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 4));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('b', 3));
    // The outgoing tabs that were already closed wait as "not loaded yet" instead of being dropped.
    expect(w.engine.bindings.get(a.windowId)).toMatchObject({ spaceId: a.spaceId });
    expect(w.engine.bindings.get(a.windowId)!.deferredTabIds).toHaveLength(3);
  });
});

describe('materializing', () => {
  it('a 78-tab Space loads its active tab and 15 neighbours; the rest wait and are never counted as lost', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Big' });
    const big = urls('big', 78);
    await w.engine.lib.commit((wr) => { big.forEach((url, i) => wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.t, spaceId, { url, title: url, order: i }))); });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: spaceId });
    await w.fx.advance(3000);
    expect(pages(w, a.windowId)).toEqual(big.slice(0, 16));
    const binding = w.engine.bindings.get(a.windowId)!;
    expect(binding.deferredTabIds).toHaveLength(62);
    expect(binding.shrink).toBeUndefined();
    expect(await tabUrls(w.engine, spaceId)).toEqual(big);
    // One click loads a waiting tab.
    const lazy = (await w.engine.lib.tabsOf(spaceId))[40]!;
    await rpc(w.engine, { type: 'LOAD_DEFERRED_TAB', spaceId, tabId: lazy.id });
    await w.fx.advance(2000);
    expect(w.fx.urls(a.windowId)).toContain(u('big/40'));
    expect(w.engine.bindings.get(a.windowId)!.deferredTabIds).toHaveLength(61);
    expect(await tabUrls(w.engine, spaceId)).toEqual(big); // order survives
  });

  it('never opens chrome://quit, javascript: or data: addresses, and keeps them saved', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 1));
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Risky' });
    const bad = ['chrome://quit', 'chrome://restart', 'javascript:alert(1)', 'data:text/html,hi'];
    await w.engine.lib.commit((wr) => { [...bad, u('ok')].forEach((url, i) => wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.t, spaceId, { url, order: i }))); });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: spaceId });
    await w.fx.advance(3000);
    expect(pages(w, a.windowId)).toEqual([u('ok')]);
    expect(w.fx.calls.filter((c) => c.method === 'tabs.create').some((c) => bad.includes((c.args[0] as { url?: string }).url ?? ''))).toBe(false);
    expect(await tabUrls(w.engine, spaceId)).toEqual([...bad, u('ok')]);
  });
});

describe('mass-shrink guard', () => {
  it('refuses to overwrite a Space when its window suddenly loses most tabs', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 22));
    const tabs = w.fx.windows.get(a.windowId)!.tabs.filter((t) => !t.pinned);
    // 21 tabs vanish without Tabla being asked (a crash, another extension, a bad restore).
    for (const t of tabs.slice(1)) { const win = w.fx.windows.get(a.windowId)!; win.tabs = win.tabs.filter((x) => x.id !== t.id); }
    await w.fx.userOpenTab(a.windowId, u('trigger'));
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(23); // 22 kept + the new one
    const state = await rpc(w.engine, { type: 'GET_STATE' });
    expect(state.runtime.bindings[a.windowId].shrinkPending).toEqual({ from: 22, to: 2 });
    expect((await rpc(w.engine, { type: 'LIST_SNAPSHOTS', spaceId: a.spaceId }))[0].reason).toBe('mass-shrink-guard');
    await rpc(w.engine, { type: 'RESOLVE_SHRINK', windowId: a.windowId, action: 'restore' });
    await w.fx.advance(2000);
    expect(pages(w, a.windowId).sort()).toEqual([...urls('a', 22), u('trigger')].sort());
  });

  it('"Keep" applies the smaller window and can be undone', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 10));
    const win = w.fx.windows.get(a.windowId)!;
    win.tabs = win.tabs.filter((t) => t.pinned || t.url === u('a/0'));
    await w.fx.userOpenTab(a.windowId, u('trigger'));
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(11);
    await rpc(w.engine, { type: 'RESOLVE_SHRINK', windowId: a.windowId, action: 'keep' });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual([u('a/0'), u('trigger')]);
  });

  it('does not trip when a person closes a couple of tabs', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 10));
    const tabs = w.fx.windows.get(a.windowId)!.tabs.filter((t) => !t.pinned);
    await w.fx.userCloseTab(tabs[0]!.id);
    await w.fx.userCloseTab(tabs[1]!.id);
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toHaveLength(8);
    expect(w.engine.bindings.get(a.windowId)!.shrink).toBeUndefined();
  });
});
