import { describe, expect, it } from 'vitest';
import { SAVE_DEBOUNCE_MS, createHlcClock, stampNew, toSyncItem, type TabRecord } from '@tabla/shared-schema';
import { tabFields } from '../../src/storage/fields';
import type { CommitEvent } from '../../src/storage/library';
import { installed, namedSpace, pages, rpc, tabUrls, u, urls } from './harness';

// Changes from another device arrive through the Mac app's sync folder as sync items. These tests
// build such items the way another device would: with its own device id and clock.
const other = createHlcClock('otherdev', () => 1_900_000_000_000);
const remoteTab = (spaceId: string, url: string, title: string, id?: string): TabRecord => {
  const fields = tabFields(1_900_000_000_000, spaceId, { url, title, order: 99 });
  return stampNew<TabRecord>(id ? { ...fields, id } : fields, other.tick());
};
const asRemote = (t: TabRecord) => toSyncItem('tabs', t);

describe('remote delta on a Space that is open in a window', () => {
  it('a tab another device adds to an open Space survives the next autosave, and no tombstone goes back out', async () => {
    const w = await installed();
    const { windowId, spaceId } = await namedSpace(w, 'Research', urls('paper', 3));
    const commits: CommitEvent[] = [];
    w.engine.lib.commitListeners.push((e) => commits.push(e));
    const added = remoteTab(spaceId, u('from-phone'), 'Saved on the phone');

    expect(await w.engine.applyRemoteDelta([asRemote(added)])).toMatchObject({ applied: 1 });
    // It is saved-but-not-loaded for this window: nothing was opened in the browser.
    expect(w.engine.bindings.get(windowId)!.deferredTabIds).toContain(added.id);
    expect(pages(w, windowId)).toEqual(urls('paper', 3));

    // The window autosaves (a tab event, then the debounce) and is saved explicitly as well.
    await w.fx.userOpenTab(windowId, u('local-new'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 100);
    await w.engine.saveWindow(windowId, 'test', true);
    await w.fx.settle();

    const saved = await w.engine.lib.get('tabs', added.id);
    expect(saved?.state).toBe(0);
    expect(await tabUrls(w.engine, spaceId)).toContain(u('from-phone'));
    // What would be pushed to other devices holds no deletion of the remote tab.
    const outgoing = commits.filter((c) => c.origin !== 'sync').flatMap((c) => c.ops);
    expect(outgoing.some((op) => op.post.id === added.id && op.post.state === 2)).toBe(false);
    // The binding survived a worker restart's worth of persistence too.
    expect(((await w.engine.lib.getMeta<Record<string, { deferredTabIds: string[] }>>('windowBindings'))![windowId])!.deferredTabIds).toContain(added.id);
  });

  it('a tab another device deletes is let go of without closing the page that is on screen', async () => {
    const w = await installed();
    const { windowId, spaceId } = await namedSpace(w, 'Research', urls('paper', 3));
    const local = (await w.engine.lib.tabsOf(spaceId))[0]!;
    const deleted = { ...local, state: 2 as const, hlc: other.tick(), fieldHlcs: { ...local.fieldHlcs } };
    deleted.fieldHlcs.state = deleted.hlc;
    await w.engine.applyRemoteDelta([asRemote(deleted)]);
    expect((await w.engine.lib.get('tabs', local.id))?.state).toBe(2);
    expect(Object.values(w.engine.bindings.get(windowId)!.tabMap)).not.toContain(local.id);
    // The live page is still open: Tabla never closes a browser tab because of a remote change.
    expect(pages(w, windowId)).toEqual(urls('paper', 3));
  });

  it('a tab moved to another Space on the other device leaves this window\'s list and joins the other open Space as not loaded', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 2));
    const b = await namedSpace(w, 'B', urls('b', 2));
    const added = remoteTab(a.spaceId, u('roaming'), 'Roaming');
    await w.engine.applyRemoteDelta([asRemote(added)]);
    const moved = { ...added, spaceId: b.spaceId, hlc: other.tick(), fieldHlcs: { ...added.fieldHlcs } };
    moved.fieldHlcs.spaceId = moved.hlc;
    await w.engine.applyRemoteDelta([asRemote(moved)]);
    expect(w.engine.bindings.get(a.windowId)!.deferredTabIds).not.toContain(added.id);
    expect(w.engine.bindings.get(b.windowId)!.deferredTabIds).toContain(added.id);
    await w.engine.saveWindow(a.windowId, 'test', true);
    await w.engine.saveWindow(b.windowId, 'test', true);
    expect((await w.engine.lib.get('tabs', added.id))).toMatchObject({ state: 0, spaceId: b.spaceId });
  });

  it('two devices with the same Space open end with the same tabs', async () => {
    // Device 1 has the Space open and adds a tab locally; device 2 adds a different one remotely.
    const one = await installed();
    const { windowId, spaceId } = await namedSpace(one, 'Shared', urls('s', 2));
    await one.fx.userOpenTab(windowId, u('from-one'));
    await one.fx.advance(SAVE_DEBOUNCE_MS + 100);
    const fromTwo = remoteTab(spaceId, u('from-two'), 'From device two');
    await one.engine.applyRemoteDelta([asRemote(fromTwo)]);
    await one.engine.saveWindow(windowId, 'test', true);
    await one.fx.settle();

    // Device 2: a second profile that made `fromTwo` itself and then receives all device 1 holds
    // (what the sync folder's snapshot carries), tombstones included.
    const two = await installed();
    const everything = [...(await one.engine.lib.all('spaces')).map((s) => toSyncItem('spaces', s)), ...(await one.engine.lib.all('tabs')).map((t) => toSyncItem('tabs', t))];
    await two.engine.applyRemoteDelta([asRemote(fromTwo), ...everything]);
    const live = async (e: typeof one.engine) => (await e.lib.all('tabs')).filter((t) => t.spaceId === spaceId && t.state === 0).map((t) => t.url).sort();
    expect(await live(one.engine)).toEqual([u('from-one'), u('from-two'), ...urls('s', 2)].sort());
    expect(await live(two.engine)).toEqual(await live(one.engine));
  });

  it('skips items that are damaged, and applying the same change twice changes nothing', async () => {
    const w = await installed();
    const { spaceId } = await namedSpace(w, 'Research', urls('paper', 1));
    const added = remoteTab(spaceId, u('x'), 'X');
    const before = w.engine.lib.libraryHlc();
    expect(await w.engine.applyRemoteDelta(['garbage', { ...asRemote(added), hlc: 'bad' }, { ...asRemote(added), payload: { url: 5 } }])).toMatchObject({ applied: 0 });
    expect(w.engine.lib.libraryHlc()).toBe(before);
    expect(await w.engine.applyRemoteDelta([asRemote(added)])).toMatchObject({ applied: 1 });
    expect(await w.engine.applyRemoteDelta([asRemote(added)])).toMatchObject({ applied: 0 });
    // The library clock moved past the remote change, so later local edits sort after it.
    expect(w.engine.lib.libraryHlc() >= added.hlc).toBe(true);
    expect(await rpc(w.engine, { type: 'GET_STATE' })).toMatchObject({ runtime: { libraryHlc: w.engine.lib.libraryHlc() } });
  });
});
