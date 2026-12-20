import { describe, expect, it } from 'vitest';
import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_ENDPOINT, SAVE_DEBOUNCE_MS, createHlcClock, toSyncItem } from '@tabla/shared-schema';
import { installed, namedSpace, rpc, tabUrls, u, urls, type World } from './harness';
import { FakeCompanion, connectKosha, fakeKosha, flush } from './phase2-helpers';

// One test per finding of the second Phase 2 review. Each failed before its fix.

async function knowledge(w: World, title = 'Reading', n = 3) {
  const s = await namedSpace(w, title, urls(title.toLowerCase(), n));
  await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
  await flush(w);
  return { ...s, tabs: await w.engine.lib.tabsOf(s.spaceId) };
}
async function withCompanion(setup?: (c: FakeCompanion) => void) {
  const w = await installed();
  const companion = new FakeCompanion(w.fx);
  setup?.(companion);
  w.engine.integrations.bridge.start();
  await flush(w);
  return { ...w, companion };
}
const view = async (w: World) => (await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime;
const lastUndo = async (w: World) => (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId as string;
const KNOWLEDGE = { spaceKind: 'knowledge', confidence: 0.95, rationale: 'papers', provider: 'apple-intelligence' };

describe('what Kosha is told about a tab that left a Knowledge Space', () => {
  it('is the page as it was there, never what the tab shows after it moved to a Work Space', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const a = await knowledge(w);
    const b = await namedSpace(w, 'Work', urls('work', 1));
    const moved = a.tabs[0]!;
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [moved.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId });
    await w.fx.advance(2_000);
    // In its new Space the tab goes to another page, before Kosha has been told it left.
    await w.engine.lib.commit(async (wr) => { const cur = await wr.get('tabs', moved.id); wr.patch('tabs', cur!, { url: u('private-work'), strictUrlKey: u('private-work'), title: 'Private work page' }); });
    await w.fx.advance(9_000); await flush(w);
    const archived = kosha.ofKind('space_archive_items').filter((p) => p.body.payload.spaceId === a.spaceId);
    expect(archived.map((p) => p.body.payload.items.map((i: any) => [i.tabId, i.url, i.strictUrlKey]))).toEqual([[[moved.id, moved.url, moved.strictUrlKey]]]);
    expect(JSON.stringify(kosha.posts)).not.toContain('private-work');
    expect(JSON.stringify(kosha.posts)).not.toContain('Private work page');
  });

  it('an archive still waiting to be delivered is withdrawn by undo, so closing the tab again gets its full 8 s', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const id = s.tabs[0]!.id;
    kosha.state.status = 503;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] });
    await w.fx.advance(8_100); await flush(w); // the archive was tried and refused: it waits for a retry
    kosha.state.status = 200;
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: await lastUndo(w) });
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] });
    const mark = kosha.posts.length;
    await w.fx.advance(7_000); await flush(w);
    expect(kosha.posts.slice(mark).filter((p) => p.body.kind === 'space_archive_items')).toEqual([]);
    await w.fx.advance(2_000); await flush(w);
    expect(kosha.posts.slice(mark).filter((p) => p.body.kind === 'space_archive_items').length).toBe(1);
  });

  it('an edit made while a send is on its way gets a send of its own', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const answer = w.fx.fetchHandler!;
    let release: () => void = () => undefined;
    let held = 0;
    // The server takes its time over the next request.
    w.fx.fetchHandler = (url, init) => { if (held++ > 0) return answer(url, init); return new Promise<void>((r) => { release = r; }).then(() => answer(url, init)); };
    const turn = async (until: () => boolean = () => false) => { for (let i = 0; i < 300 && !until(); i++) await new Promise((r) => setImmediate(r)); };
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'First' } });
    await turn(() => held === 1);
    expect(held).toBe(1); // the request for "First" is out and unanswered
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Second' } });
    await turn();
    release();
    await w.fx.advance(10_000); await flush(w);
    expect(kosha.ofKind('space_upsert').at(-1)!.body.payload.spaceTitle).toBe('Second');
    expect((await view(w)).kosha.pending).toBe(0);
  });
});

describe('an AI verdict is about known tabs and a known choice', () => {
  it('the Mac app is sent the tabs to judge, including a page it has not been told about yet', async () => {
    const w = await withCompanion();
    const asked: any[] = [];
    w.companion.handlers['ai.classifySpace'] = (p) => { asked.push(p); return { ...KNOWLEDGE, confidence: 0.5 }; };
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    const s = await namedSpace(w, 'Mixed', urls('m', 2));
    await w.fx.advance(2_000); await flush(w);
    const deltas = w.companion.of('library.delta').length;
    await w.engine.lib.commit((wr) => { wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.now(), s.spaceId, { url: u('salary'), title: 'Salary', order: 9 })); });
    await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId });
    expect(w.companion.of('library.delta').length).toBe(deltas); // the Mac app's own copy is still a page behind
    expect(asked.length).toBe(1);
    expect(asked[0].title).toBe('Mixed');
    expect(asked[0].tabs.map((t: any) => t.url).sort()).toEqual([...urls('m', 2), u('salary')].sort());
    expect(asked[0].tabs.map((t: any) => t.id).sort()).toEqual((await w.engine.lib.tabsOf(s.spaceId)).map((t) => t.id).sort());
  });

  it('a classification the person asked for does not undo a type they set while it was running', async () => {
    const w = await withCompanion();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    const s = await namedSpace(w, 'Mixed', urls('m', 2));
    await flush(w);
    kosha.posts.length = 0;
    // While the model answers, the person sets the Space to Work: that write is queued ahead of the verdict's.
    w.companion.handlers['ai.classifySpace'] = () => {
      void w.engine.lib.commit(async (wr) => { const cur = await wr.get('spaces', s.spaceId); wr.patch('spaces', cur!, { spaceKind: 'work', spaceKindSource: 'user', koshaSyncEnabled: false }); }, { origin: 'user' });
      return KNOWLEDGE;
    };
    const toasts: string[] = [];
    w.engine.ports.add({ postMessage: (m: any) => { if (m.toast) toasts.push(m.toast.message); } });
    await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId });
    await w.fx.advance(10_000); await flush(w);
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'user', koshaSyncEnabled: false });
    expect(kosha.ofKind('space_upsert')).toEqual([]);
    expect(toasts.at(-1)).toMatch(/^Not classified/);
  });

  for (const [name, pause] of [
    ['a reorganize preview is opened', (w: World) => { void w.engine.integrations.rpc({ type: 'AI_PREVIEW_OPEN', open: true }); }],
    ['automatic classification is switched off', (w: World) => { w.engine.settings = { ...w.engine.settings, autoClassifySpaces: false }; }],
  ] as const) {
    it(`a background verdict that arrives after ${name} is not applied`, async () => {
      const w = await withCompanion();
      const kosha = fakeKosha(w);
      await connectKosha(w);
      let asked = 0;
      w.companion.handlers['ai.classifySpace'] = () => { asked += 1; pause(w); return KNOWLEDGE; };
      const s = await namedSpace(w, 'Mixed', urls('m', 2));
      kosha.posts.length = 0;
      for (let i = 0; i < 3; i++) { await w.fx.advance(2_100); await flush(w); }
      expect(asked).toBe(1);
      expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'default' });
      expect(kosha.ofKind('space_upsert')).toEqual([]);
    });
  }
});

describe('changes from another device', () => {
  it('a remote change of address is kept when the old page is resting in the Vault', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'Alpha', urls('a', 3));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: b.spaceId });
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: b.spaceId });
    await w.fx.settle();
    const local = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    expect([...w.engine.vaultTabs.values()].some((e) => e.tabId === local.id)).toBe(true);
    const hlc = createHlcClock('otherdev', () => w.fx.clock.now() + 1000).tick();
    await w.engine.applyRemoteDelta([toSyncItem('tabs', { ...local, url: u('remote'), strictUrlKey: u('remote'), looseUrlKey: 'example.com/remote', hlc, fieldHlcs: { ...local.fieldHlcs, url: hlc, strictUrlKey: hlc, looseUrlKey: hlc } })]);
    await w.fx.settle();
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: a.windowId, targetSpaceId: a.spaceId });
    await w.fx.settle();
    await w.fx.userOpenTab(a.windowId, u('next'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 700); await w.fx.settle();
    expect((await w.engine.lib.get('tabs', local.id))!.url).toBe(u('remote'));
    expect(await tabUrls(w.engine, a.spaceId)).toContain(u('remote'));
    // The page that was showing the old address was not closed: it is still open in some window.
    expect([...w.fx.windows.values()].flatMap((win) => win.tabs.map((t) => t.url))).toContain(u('a/0'));
  });

  it('an accepted change older than this browser\'s newest clock still moves the revision, so an approval given before it is stale', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    const tab = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    await w.fx.advance(50);
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: b.spaceId, patch: { title: 'Beta 2' } });
    await w.fx.settle();
    const approved = w.engine.lib.libraryHlc();
    // Newer than the tab's own clock, older than the rename just made.
    const hlc = createHlcClock('otherdev', () => w.fx.clock.now() - 1).tick();
    const reply = await w.engine.applyRemoteDelta([toSyncItem('tabs', { ...tab, url: u('remote'), strictUrlKey: u('remote'), looseUrlKey: 'example.com/remote', hlc, fieldHlcs: { ...tab.fieldHlcs, url: hlc, strictUrlKey: hlc, looseUrlKey: hlc } })]);
    expect((await w.engine.lib.get('tabs', tab.id))!.url).toBe(u('remote'));
    expect(w.engine.lib.libraryHlc()).not.toBe(approved);
    expect(reply).toEqual({ applied: 1, libraryHlc: w.engine.lib.libraryHlc() });
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: approved, ops: [{ op: 'close_tabs', spaceId: a.spaceId, tabIds: [tab.id] }] })).toMatchObject({ ok: false, code: 'STALE' });
    expect((await w.engine.lib.get('tabs', tab.id))!.state).toBe(0);
  });
});

describe('approved changes and the library revision', () => {
  it('a batch refused part-way leaves the revision where it was', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    await w.fx.advance(1_000); await flush(w);
    const tab = (await w.engine.lib.tabsOf(a.spaceId))[0]!;
    const hlc = w.engine.lib.libraryHlc();
    const move = { op: 'move_tabs', tabIds: [tab.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId };
    // Each move is fine on its own; the second one fails only after the first was applied.
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: hlc, ops: [move, move] })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(w.engine.lib.libraryHlc()).toBe(hlc);
    expect((await w.engine.lib.get('tabs', tab.id))!.spaceId).toBe(a.spaceId);
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: hlc, ops: [move] })).toMatchObject({ ok: true });
  });

  it('an approved undo is refused when the library changes between its check and its commit', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Alpha', urls('a', 2));
    const b = await namedSpace(w, 'Beta', urls('b', 1));
    const renamed = await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'Renamed' }] });
    await w.fx.advance(1_000); await flush(w);
    const approved = w.engine.lib.libraryHlc();
    // Another change lands just before the undo takes the commit lock.
    const undo = w.engine.lib.undo.bind(w.engine.lib);
    w.engine.lib.undo = async (...args) => {
      await w.engine.lib.commit(async (wr) => { const cur = await wr.get('spaces', b.spaceId); wr.patch('spaces', cur!, { title: 'Changed meanwhile' }); }, { origin: 'user' });
      return undo(...args);
    };
    expect(await w.companion.ask('mcp.request', { action: 'undo', batchId: renamed.data.batchId, expectedLibraryHlc: approved })).toMatchObject({ ok: false, code: 'STALE' });
    expect((await w.engine.lib.get('spaces', a.spaceId))!.title).toBe('Renamed');
    // Without a revision (the person's own Undo) nothing is checked.
    w.engine.lib.undo = undo;
    expect(await rpc(w.engine, { type: 'UNDO_BATCH', batchId: renamed.data.batchId })).toMatchObject({ reverted: 1 });
  });
});

describe('the connection to the Mac app', () => {
  it('a first library send the Mac app refuses is tried again on the same connection, and its status is read', async () => {
    let refuse = true;
    const w = await withCompanion((c) => {
      const accept = c.handlers['library.syncSnapshot']!;
      c.handlers['library.syncSnapshot'] = (p) => { if (refuse) throw new Error('not ready'); return accept(p); };
    });
    expect(w.companion.of('status.get').length).toBe(0);
    refuse = false;
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_000); await flush(w); }
    expect(w.companion.of('library.syncSnapshot').length).toBe(2);
    expect(w.companion.of('status.get').length).toBe(1);
    expect((await view(w)).companion).toMatchObject({ state: 'connected', snapshot: { verified: true } });
  });

  it('an edit made while the whole library is being sent follows it, never overtakes it', async () => {
    const w = await withCompanion();
    await namedSpace(w, 'Alpha', urls('a', 2));
    await w.fx.advance(2_000); await flush(w);
    const mark = w.companion.received.length;
    const payload = w.engine.backup.payload.bind(w.engine.backup);
    let spaceId = '';
    // While the library is being put together, a Space is created and the delta timer runs out.
    w.engine.backup.payload = async () => {
      const built = await payload();
      spaceId = (await rpc<any>(w.engine, { type: 'CREATE_SPACE', title: 'Made meanwhile' })).spaceId;
      await w.fx.advance(1_000);
      return built;
    };
    await rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    w.engine.backup.payload = payload;
    await w.fx.advance(2_000); await flush(w);
    const after = w.companion.received.slice(mark).filter((m) => m.type === 'library.syncSnapshot' || m.type === 'library.delta');
    expect(after[0]!.type).toBe('library.syncSnapshot');
    const delta = after.find((m) => m.type === 'library.delta' && m.payload.items.some((i: any) => i.entityId === spaceId));
    expect(delta).toBeDefined();
    expect(after.indexOf(delta!)).toBeGreaterThan(0);
  });

  it('a Claude key kept only by the Mac app is shown as such, with the model the Mac app uses', async () => {
    const w = await withCompanion((c) => { c.capabilities = { ...c.capabilities, foundationModels: false, byoLlmConfigured: true }; });
    await w.fx.advance(2_000); await flush(w);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { anthropicModel: 'claude-sonnet-5-5' } });
    expect((await view(w)).ai).toMatchObject({ providers: { anthropic: true }, keysInMacApp: { anthropic: true, jev: false }, anthropicModel: ANTHROPIC_DEFAULT_MODEL });
    // With a key of its own, the browser uses that one, with the chosen model.
    w.fx.grantedOrigins.add(`${new URL(ANTHROPIC_ENDPOINT).origin}/*`);
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: 'k' });
    expect((await view(w)).ai).toMatchObject({ keysInMacApp: { anthropic: false }, anthropicModel: 'claude-sonnet-5-5' });
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: null });
    expect((await view(w)).ai).toMatchObject({ providers: { anthropic: true }, keysInMacApp: { anthropic: true }, anthropicModel: ANTHROPIC_DEFAULT_MODEL });
  });
});
