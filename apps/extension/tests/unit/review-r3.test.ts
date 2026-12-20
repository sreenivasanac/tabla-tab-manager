import { describe, expect, it } from 'vitest';
import { SAVE_DEBOUNCE_MS, createHlcClock, toSyncItem, type TabRecord } from '@tabla/shared-schema';
import { installed, namedSpace, rpc, tabUrls, u, urls, type World } from './harness';
import { connectKosha, fakeKosha, flush, knowledge, view, withCompanion } from './phase2-helpers';

// One test per finding of the third Phase 2 review. Each failed before its fix.

const SHARE = 'https://tabla.pragnyalabs.com/s/tok#k=SENTINEL_SHARE_KEY_99';
const KNOWLEDGE = { spaceKind: 'knowledge', confidence: 0.99, rationale: 'papers', provider: 'apple-intelligence' };

const lastUndo = async (w: World) => (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId as string;
const turn = async (until: () => boolean = () => false) => { for (let i = 0; i < 300 && !until(); i++) await new Promise((r) => setImmediate(r)); };
const allPages = (w: World) => [...w.fx.windows.values()].flatMap((win) => win.tabs.map((t) => ({ windowId: win.id, url: t.url })));
/** A change to one tab as another device would send it, newer than anything here. */
function fromOtherDevice(w: World, tab: TabRecord, patch: Partial<TabRecord>) {
  const hlc = createHlcClock('otherdev', () => w.fx.clock.now() + 1000).tick();
  return toSyncItem('tabs', { ...tab, ...patch, hlc, fieldHlcs: { ...tab.fieldHlcs, ...Object.fromEntries(Object.keys(patch).map((k) => [k, hlc])) } });
}
const chromeTabOf = (w: World, windowId: number, tabId: string) => Number(Object.entries(w.engine.bindings.get(windowId)!.tabMap).find(([, rid]) => rid === tabId)![0]);

describe('a page resting out of sight whose tab changed on another device', () => {
  it('kept running in another Space\'s window, it is moved to a window of its own and never taken in by that Space', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { switchMode: 'close' } });
    const a = await namedSpace(w, 'WorkA', [u('private-work')]);
    const b = await knowledge(w, 'KnowledgeB', 1);
    const t0 = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    w.fx.setAudible(chromeTabOf(w, a.windowId, t0.id), true); // a playing page is kept running when its Space is switched away
    await w.fx.settle();
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect([...w.engine.parked.values()].some((e) => e.tabId === t0.id)).toBe(true);
    kosha.posts.length = 0;
    await w.engine.applyRemoteDelta([fromOtherDevice(w, t0, { url: u('remote'), strictUrlKey: u('remote'), looseUrlKey: 'example.com/remote' })]);
    await w.fx.settle();
    await w.fx.userOpenTab(a.windowId, u('b-next'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 700); await w.fx.settle();
    await w.fx.advance(6_000); await flush(w);
    expect((await tabUrls(w.engine, b.spaceId)).sort()).toEqual([u('b-next'), ...urls('knowledgeb', 1)].sort());
    expect((await w.engine.lib.all('tabGroups')).filter((g) => g.spaceId === b.spaceId && g.state === 0)).toEqual([]);
    expect(JSON.stringify(kosha.posts)).not.toContain('private-work');
    expect((await w.engine.lib.get('tabs', t0.id))!.url).toBe(u('remote'));
    // Not closed: it is open, in a window other than the Knowledge Space's.
    const still = allPages(w).filter((p) => p.url === u('private-work'));
    expect(still.length).toBe(1);
    expect(still[0]!.windowId).not.toBe(a.windowId);
    expect([...w.engine.parked.values()].some((e) => e.tabId === t0.id)).toBe(false);
  });

  it('in the Vault, a tab another device removed is not closed when its Space is brought back', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'Alpha', urls('a', 3));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    const first = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    const cid = chromeTabOf(w, a.windowId, first.id);
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    expect(w.engine.vaultTabs.get(cid)?.tabId).toBe(first.id);
    await w.engine.applyRemoteDelta([fromOtherDevice(w, first, { state: 2 })]);
    await w.fx.settle();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    expect(w.fx.tab(cid)).toBeDefined(); // it may hold unsaved work
    expect(w.fx.tab(cid)!.windowId).not.toBe(w.engine.vaultWindowId);
    expect((await w.engine.lib.get('tabs', first.id))!.state).toBe(2);
    expect(await tabUrls(w.engine, a.spaceId)).not.toContain(u('a/0'));
  });

  it('a change of the fragment alone is a change of address', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'Work', urls('a', 3));
    const first = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    await w.engine.applyRemoteDelta([fromOtherDevice(w, first, { url: `${u('a/0')}#new-section` })]);
    await w.fx.userOpenTab(a.windowId, u('other'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 700); await w.fx.settle();
    expect((await w.engine.lib.get('tabs', first.id))!.url).toBe(`${u('a/0')}#new-section`);
    // The page that was open is kept as a tab of its own, and stays so on later saves.
    await w.fx.userOpenTab(a.windowId, u('another'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 700); await w.fx.settle();
    expect((await w.engine.lib.get('tabs', first.id))!.url).toBe(`${u('a/0')}#new-section`);
    expect((await tabUrls(w.engine, a.spaceId)).filter((x) => x.startsWith(u('a/0'))).sort()).toEqual([u('a/0'), `${u('a/0')}#new-section`]);
  });
});

describe('nothing with a share link\'s key crosses to the Mac app', () => {
  it('not in a classification request, a whole-library send, or a delta', async () => {
    const w = await withCompanion();
    w.companion.handlers['ai.classifySpace'] = () => ({ ...KNOWLEDGE, confidence: 0.5 });
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    const s = await namedSpace(w, 'Notes', urls('n', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: `Notes ${SHARE}` } });
    await w.engine.lib.commit(async (wr) => { const t = (await w.engine.lib.tabsOf(s.spaceId))[0]!; wr.patch('tabs', t, { title: `Shared ${SHARE}` }); });
    await w.fx.advance(2_000); await flush(w);
    await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId });
    await rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    await flush(w);
    for (const type of ['ai.classifySpace', 'library.syncSnapshot', 'library.delta']) {
      const sent = JSON.stringify(w.companion.of(type));
      expect(w.companion.of(type).length, type).toBeGreaterThan(0);
      expect(sent, type).not.toContain('SENTINEL_SHARE_KEY_99');
      expect(sent, type).toContain('tabla.pragnyalabs.com/s/tok');
    }
  });
});

describe('what Kosha is told, and when', () => {
  it('an archive on its way when the close is undone is not tried again inside the next undo window', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const id = s.tabs[0]!.id;
    const answer = w.fx.fetchHandler!;
    kosha.state.status = 503;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] });
    await w.fx.advance(8_100); await flush(w); // first try: refused
    // The retry is held on its way while the person undoes the close.
    let release: () => void = () => undefined;
    let held = false;
    w.fx.fetchHandler = (url, init) => { if (held) return answer(url, init); held = true; return new Promise<void>((r) => { release = r; }).then(() => answer(url, init)); };
    const waiting = w.fx.advance(70_000);
    await turn(() => held);
    expect(held).toBe(true);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: await lastUndo(w) });
    await turn();
    release(); // it comes back 503
    await waiting;
    kosha.state.status = 200;
    await flush(w);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] });
    const mark = kosha.posts.length;
    await w.fx.advance(6_000); await flush(w);
    expect(kosha.posts.slice(mark).filter((p) => p.body.kind === 'space_archive_items')).toEqual([]);
    await w.fx.advance(3_000); await flush(w);
    expect(kosha.posts.slice(mark).filter((p) => p.body.kind === 'space_archive_items').length).toBe(1);
  });

  it('a Space that left Kosha is archived under the name Kosha knew, also on a retry after it was renamed', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    kosha.state.status = 503;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await flush(w);
    kosha.state.status = 200;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Private Work Client', color: 'red' } });
    await w.fx.advance(70_000); await flush(w);
    const archives = kosha.ofKind('space_archive');
    expect(archives.length).toBeGreaterThanOrEqual(2);
    expect(new Set(archives.map((p) => p.body.payload.spaceTitle))).toEqual(new Set(['Reading']));
    expect(JSON.stringify(kosha.posts)).not.toContain('Private Work Client');
    expect(new Set(archives.map((p) => p.body.payload.spaceColor)).size).toBe(1);
  });
});

describe('an approval is for what was approved', () => {
  it('a change approved in the Mac app is refused when saving the window shows the tab went elsewhere since', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    await w.fx.advance(2_000); await flush(w);
    const tab = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    const approved = w.engine.lib.libraryHlc();
    // The page goes somewhere else, and the change arrives before the autosave has run.
    await w.fx.userNavigate(chromeTabOf(w, a.windowId, tab.id), u('private'));
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: approved, ops: [{ op: 'close_tabs', spaceId: a.spaceId, tabIds: [tab.id] }] })).toMatchObject({ ok: false, code: 'STALE' });
    expect(await w.engine.lib.get('tabs', tab.id)).toMatchObject({ state: 0, url: u('private') });
    expect(allPages(w).map((p) => p.url)).toContain(u('private'));
    // The same for an approved undo.
    const renamed = await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'Renamed' }] });
    await w.fx.advance(2_000); await flush(w);
    const again = w.engine.lib.libraryHlc();
    await w.fx.userOpenTab(a.windowId, u('new'));
    expect(await w.companion.ask('mcp.request', { action: 'undo', batchId: renamed.data.batchId, expectedLibraryHlc: again })).toMatchObject({ ok: false, code: 'STALE' });
    expect((await w.engine.lib.get('spaces', a.spaceId))!.title).toBe('Renamed');
    // With the revision as it is now, both go through.
    expect(await w.companion.ask('mcp.request', { action: 'undo', batchId: renamed.data.batchId, expectedLibraryHlc: w.engine.lib.libraryHlc() })).toMatchObject({ ok: true });
  });

  it('a verdict is dropped when a title or a fragment changed while the model was thinking', async () => {
    const w = await withCompanion();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    const s = await namedSpace(w, 'Public', urls('public', 2));
    await flush(w);
    kosha.posts.length = 0;
    const before = (await w.engine.lib.tabsOf(s.spaceId))[0]!;
    w.companion.handlers['ai.classifySpace'] = () => {
      void w.engine.lib.commit(async (wr) => { const cur = await wr.get('tabs', before.id); wr.patch('tabs', cur!, { url: `${before.url}#confidential`, title: 'Confidential draft' }); });
      return KNOWLEDGE;
    };
    await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId });
    await w.fx.advance(10_000); await flush(w);
    const after = (await w.engine.lib.get('tabs', before.id))!;
    expect(after.looseUrlKey).toBe(before.looseUrlKey); // the coarse fingerprint cannot tell the two apart
    expect(after.title).toBe('Confidential draft');
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'work' });
    expect(JSON.stringify(kosha.posts)).not.toContain('onfidential');
  });
});

describe('the connection to the Mac app', () => {
  it('what the Mac app can do is asked again during searches and when Settings opens, also once search by meaning works', async () => {
    const w = await withCompanion((c) => { c.capabilities = { ...c.capabilities, foundationModels: false, localEmbeddings: true }; });
    await w.fx.advance(2_000); await flush(w);
    expect((await view(w)).ai.providers).toMatchObject({ localEmbeddings: true, anthropic: false });
    w.companion.handlers['search.semantic'] = () => ({ hits: [], mode: 'hybrid' });
    w.companion.capabilities = { ...w.companion.capabilities, byoLlmConfigured: true }; // a key is saved in the Mac app
    const asked = w.companion.of('status.get').length;
    await w.fx.advance(120_000);
    await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'clock papers', limit: 5 });
    await flush(w);
    expect(w.companion.of('status.get').length).toBe(asked + 1);
    expect((await view(w)).ai).toMatchObject({ providers: { anthropic: true }, keysInMacApp: { anthropic: true } });
    // Removed again in the Mac app; Settings is opened a few seconds later.
    w.companion.capabilities = { ...w.companion.capabilities, byoLlmConfigured: false };
    await w.fx.advance(6_000);
    await rpc(w.engine, { type: 'GET_SECRET_STATUS' });
    await flush(w);
    expect((await view(w)).ai.providers.anthropic).toBe(false);
  });

  it('"Back up now" waits until the Mac app has the latest edits', async () => {
    const w = await withCompanion((c) => { c.handlers['backup.write'] = () => ({ at: 1, path: '/tmp/x/latest.json', bytes: 10 }); });
    const s = await namedSpace(w, 'Old', urls('o', 1));
    await w.fx.advance(2_000); await flush(w);
    const mark = w.companion.received.length;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Changed' } });
    await rpc(w.engine, { type: 'COMPANION_BACKUP_NOW' });
    const after = w.companion.received.slice(mark).map((m) => m.type).filter((t) => t === 'library.delta' || t === 'backup.write');
    expect(after).toEqual(['library.delta', 'backup.write']);
    expect(JSON.stringify(w.companion.received.slice(mark).find((m) => m.type === 'library.delta'))).toContain('Changed');
    // If the Mac app does not take the edits, the backup is not reported as done.
    w.companion.handlers['library.delta'] = () => { throw new Error('disk full'); };
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Changed again' } });
    const writes = w.companion.of('backup.write').length;
    expect(await w.engine.handleMessage({ type: 'COMPANION_BACKUP_NOW' })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(w.companion.of('backup.write').length).toBe(writes);
  });

  it('a second hello answer on the same connection does not send the whole library again', async () => {
    const w = await withCompanion();
    await namedSpace(w, 'Work', urls('w', 1));
    await w.fx.advance(2_000); await flush(w);
    const sent = w.companion.of('library.syncSnapshot').length;
    w.companion.capabilities = { ...w.companion.capabilities, jevConfigured: true };
    w.companion.helloAgain();
    await w.fx.advance(2_000); await flush(w);
    expect(w.companion.of('library.syncSnapshot').length).toBe(sent);
    expect((await view(w)).ai.providers.jev).toBe(true); // what it says it can do is still taken in
  });

  it('two whole-library sends never overlap: the newer one is the last the Mac app receives', async () => {
    const w = await withCompanion();
    const s = await namedSpace(w, 'Work', urls('w', 1));
    await w.fx.advance(2_000); await flush(w);
    const mark = w.companion.of('library.syncSnapshot').length;
    const payload = w.engine.backup.payload.bind(w.engine.backup);
    let release: () => void = () => undefined;
    let calls = 0;
    // The first send has read the library and is slow to finish putting it together.
    w.engine.backup.payload = async () => { const built = await payload(); if (calls++ === 0) await new Promise<void>((r) => { release = r; }); return built; };
    const first = rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    await turn(() => calls === 1);
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'new' } });
    const second = rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    await turn();
    release();
    await Promise.all([first, second]);
    w.engine.backup.payload = payload;
    await w.fx.advance(6_000); await flush(w);
    const titles = w.companion.of('library.syncSnapshot').slice(mark).map((m) => m.payload.backup.spaces.find((x: any) => x.id === s.spaceId).title);
    expect(titles.at(-1)).toBe('new');
  });
});

describe('the library revision', () => {
  it('goes back when the database does not take the transaction', async () => {
    const w = await installed();
    const s = await namedSpace(w, 'Original', urls('o', 1));
    await w.fx.settle();
    const before = w.engine.lib.libraryHlc();
    const db = w.engine.lib.db;
    const transaction = db.transaction.bind(db);
    // Reads still work; the write transaction (the one over several stores) is what the database refuses.
    (db as any).transaction = (stores: unknown, ...rest: unknown[]) => { if (Array.isArray(stores)) throw new DOMException('The database connection is closing.', 'InvalidStateError'); return (transaction as any)(stores, ...rest); };
    await expect(w.engine.lib.commit(async (wr) => { const cur = await wr.get('spaces', s.spaceId); wr.patch('spaces', cur!, { title: 'Never written' }); })).rejects.toThrow();
    (db as any).transaction = transaction;
    expect((await w.engine.lib.get('spaces', s.spaceId))!.title).toBe('Original');
    expect(w.engine.lib.libraryHlc()).toBe(before);
  });
});

describe('a backup file never holds a share link\'s key', () => {
  it('not from a Space name, a group name, a tab title or the kept history', async () => {
    const w = await installed();
    const s = await namedSpace(w, 'Notes', urls('n', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: `Notes ${SHARE}` } });
    await rpc(w.engine, { type: 'CREATE_SPACE', title: `Made ${SHARE}` });
    await w.engine.lib.commit(async (wr) => { const t = (await w.engine.lib.tabsOf(s.spaceId))[0]!; wr.patch('tabs', t, { title: `Shared ${SHARE}` }); });
    await w.fx.settle();
    for (const includeHistory of [false, true]) {
      const text = JSON.stringify(await w.engine.backup.payload({ includeHistory }));
      expect(text).not.toContain('SENTINEL_SHARE_KEY_99');
      expect(text).toContain('Notes https://tabla.pragnyalabs.com/s/tok');
    }
  });
});
