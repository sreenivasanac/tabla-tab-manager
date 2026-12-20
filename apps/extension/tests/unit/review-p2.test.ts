import { describe, expect, it } from 'vitest';
import { JEV_ENDPOINT, SAVE_DEBOUNCE_MS, createHlcClock, toSyncItem } from '@tabla/shared-schema';
import { installed, namedSpace, rpc, tabUrls, u, urls, type World } from './harness';
import { FakeCompanion, KOSHA, connectKosha, fakeKosha, flush } from './phase2-helpers';

// One test per finding of the first Phase 2 review. Each failed before its fix.
const OTHER = 'https://kosha-two.example.com';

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
const hosts = (posts: Array<{ url: string }>) => [...new Set(posts.map((p) => new URL(p.url).origin))];

describe('a Kosha token belongs to the server it was saved for', () => {
  it('a refused change of address keeps the old address, and the token is never sent to another origin', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    kosha.posts.length = 0;
    // The browser has not been allowed to reach the second server: nothing about the saved server changes.
    expect(await w.engine.handleMessage({ type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'new-token', koshaUrl: OTHER })).toMatchObject({ ok: false, code: 'PERMISSION_MISSING' });
    expect((await view(w)).kosha.url).toBe(KOSHA);
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await flush(w);
    expect(hosts(kosha.posts)).toEqual([KOSHA]);

    // The address alone is changed (allowed site, no new token): the old token is not valid there, and nothing queued follows it.
    const again = await knowledge(w, 'Papers');
    w.fx.grantedOrigins.add(`${OTHER}/*`);
    kosha.posts.length = 0;
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaUrl: OTHER } });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: again.spaceId, patch: { title: 'Papers 2' } });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: again.spaceId, patch: { spaceKind: 'work' } });
    await w.fx.advance(20_000); await flush(w);
    expect(kosha.posts).toEqual([]);
    expect((await view(w)).kosha).toMatchObject({ state: 'unset', tokenSaved: false });
    // A token saved for the new server works there, and only there.
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'second-token', koshaUrl: OTHER });
    await knowledge(w, 'Notes');
    expect(hosts(kosha.posts)).toEqual([OTHER]);
    expect(new Set(kosha.posts.map((p) => p.auth))).toEqual(new Set(['Bearer second-token']));
  });
});

describe('remote changes to a page that is on screen', () => {
  it('another device changing a loaded tab\'s address is kept: the page on screen becomes a tab of its own', async () => {
    const w = await installed();
    const { windowId, spaceId } = await namedSpace(w, 'Read', urls('read', 3));
    const local = (await w.engine.lib.tabsOf(spaceId))[0]!;
    const clock = createHlcClock('otherdev', () => w.fx.clock.now() + 1000);
    const hlc = clock.tick();
    const edited = { ...local, url: u('remote'), strictUrlKey: u('remote'), looseUrlKey: 'example.com/remote', hlc, fieldHlcs: { ...local.fieldHlcs, url: hlc, strictUrlKey: hlc, looseUrlKey: hlc } };
    await w.engine.applyRemoteDelta([toSyncItem('tabs', edited)]);
    await w.fx.userOpenTab(windowId, u('other'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 500);
    await w.fx.settle();
    expect((await w.engine.lib.get('tabs', local.id))!.url).toBe(u('remote'));
    // Nothing was closed, and the page that was showing the old address is still saved.
    expect((await tabUrls(w.engine, spaceId)).sort()).toEqual([u('other'), ...urls('read', 3), u('remote')].sort());
  });
});

describe('the Sync Knowledge spaces switch', () => {
  it('off means nothing is sent on its own; Sync now still works; on again catches up', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    kosha.posts.length = 0;
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaAutoSync: false } });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { title: 'Reading 2' } });
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[0]!.id] });
    await w.fx.advance(30_000); await flush(w);
    expect(kosha.posts).toEqual([]);
    await rpc(w.engine, { type: 'KOSHA_SYNC_SPACE', spaceId: s.spaceId });
    await flush(w);
    expect(kosha.ofKind('space_upsert').length).toBe(1);
    expect(kosha.ofKind('space_upsert')[0]!.body.payload.spaceTitle).toBe('Reading 2');
  });
});

describe('what leaves a Knowledge Space, and when', () => {
  it('a page opened or navigated in the browser reaches Kosha, coalesced into one send', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    kosha.posts.length = 0;
    await w.fx.userOpenTab(s.windowId, u('new-article'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 100);
    await w.fx.advance(10_000); await flush(w);
    const sent = kosha.ofKind('space_upsert');
    expect(sent.length).toBe(1);
    expect(sent[0]!.body.payload.items.map((i: any) => i.url)).toContain(u('new-article'));
    expect(kosha.ofKind('space_archive_items')).toEqual([]);
  });

  it('closing a tab again after an undo starts a fresh 8 s window', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const id = s.tabs[0]!.id;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] }); // t = 0
    await w.fx.advance(2_000);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId }); // t = 2 s
    await w.fx.advance(4_000);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [id] }); // t = 6 s
    await w.fx.advance(6_000); await flush(w); // t = 12 s: the first window would have fired at 8 s
    expect(kosha.ofKind('space_archive_items')).toEqual([]);
    await w.fx.advance(2_500); await flush(w); // t = 14.5 s
    expect(kosha.ofKind('space_archive_items').map((p) => p.body.payload.items.map((i: any) => i.tabId))).toEqual([[id]]);
  });

  it('an archive that failed is not retried after the tab or the Space came back', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    // The Space goes to Work while the server is down, then back to Knowledge once it is up.
    kosha.state.status = 503;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await flush(w);
    kosha.state.status = 200;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    await w.fx.advance(20_000); await flush(w);
    expect(kosha.posts.filter((p) => p.body.payload.spaceId === s.spaceId).at(-1)!.body.kind).toBe('space_upsert');

    // A tab is closed, its archive fails, the close is undone: the archive must not go out later.
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[1]!.id] });
    kosha.state.status = 503;
    await w.fx.advance(8_100); await flush(w);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId });
    kosha.state.status = 200;
    const mark = kosha.posts.length;
    await w.fx.advance(30_000); await flush(w);
    expect(kosha.posts.slice(mark).filter((p) => p.body.kind === 'space_archive_items')).toEqual([]);
  });

  it('a Kosha sync finishing does not move the library revision', async () => {
    const w = await installed();
    fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const first = (await w.engine.lib.get('spaces', s.spaceId))!.koshaLastSyncedAt!;
    const before = w.engine.lib.libraryHlc();
    await w.fx.advance(1_000);
    await w.engine.integrations.kosha.syncSpace(s.spaceId);
    await flush(w);
    expect((await w.engine.lib.get('spaces', s.spaceId))!.koshaLastSyncedAt).toBeGreaterThan(first);
    expect(w.engine.lib.libraryHlc()).toBe(before);
  });

  it('several Spaces mirrored one after another are announced once', async () => {
    const answers: Record<string, unknown> = {};
    const w = await withCompanion((c) => { c.handlers['ai.classifySpace'] = (p) => answers[p.spaceId] ?? { spaceKind: 'work', confidence: 0.9, rationale: '', provider: 'apple-intelligence' }; });
    fakeKosha(w);
    await connectKosha(w);
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    for (const name of ['A', 'B', 'C']) { const s = await namedSpace(w, name, urls(name.toLowerCase(), 2)); answers[s.spaceId] = { spaceKind: 'knowledge', confidence: 0.95, rationale: 'papers', provider: 'apple-intelligence' }; }
    const toasts: any[] = [];
    w.engine.ports.add({ postMessage: (m: any) => { if (m.toast?.action === 'kosha-log') toasts.push(m.toast.message); } });
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: true } });
    for (let i = 0; i < 12; i++) { await w.fx.advance(2_100); await flush(w); }
    expect(toasts).toEqual(['3 spaces synced to Kosha']);
  });

  it('a Space the AI found to be Knowledge before Kosha was set up is mirrored once Kosha is connected', async () => {
    const w = await withCompanion((c) => { c.handlers['ai.classifySpace'] = () => ({ spaceKind: 'knowledge', confidence: 0.95, rationale: 'papers', provider: 'apple-intelligence' }); });
    const s = await namedSpace(w, 'Papers', urls('p', 2));
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_100); await flush(w); }
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'knowledge', koshaSyncEnabled: false });
    const kosha = fakeKosha(w);
    await connectKosha(w);
    expect(await rpc(w.engine, { type: 'KOSHA_TEST_CONNECTION' })).toEqual({ state: 'connected' });
    await w.fx.advance(10_000); await flush(w);
    expect((await w.engine.lib.get('spaces', s.spaceId))!.koshaSyncEnabled).toBe(true);
    expect(kosha.ofKind('space_upsert').map((p) => p.body.payload.spaceId)).toEqual([s.spaceId]);
  });
});

describe('AI verdicts are for the tabs the model saw', () => {
  it('a verdict that arrives after the Space\'s tabs changed is thrown away, and nothing the model never saw is uploaded', async () => {
    const w = await withCompanion();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    let asked = 0;
    let spaceId = '';
    // While the model is answering the first time, a page is added to the Space: that write is queued ahead of the verdict's.
    w.companion.handlers['ai.classifySpace'] = () => {
      asked += 1;
      if (asked === 1) void w.engine.lib.commit((wr) => { wr.create('tabs', w.engine.lib.tabFields(w.fx.clock.now(), spaceId, { url: u('private'), title: 'Private page', order: 9 })); });
      return { spaceKind: 'knowledge', confidence: 0.95, rationale: 'papers', provider: 'apple-intelligence' };
    };
    spaceId = (await namedSpace(w, 'Mixed', urls('m', 2))).spaceId;
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_100); await flush(w); }
    // The first verdict was about two tabs and was dropped; the Space was looked at again with all three.
    expect(asked).toBe(2);
    expect(await w.engine.lib.get('spaces', spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'ai' });
    const sent = kosha.ofKind('space_upsert').filter((p) => p.body.payload.spaceId === spaceId);
    expect(sent.length).toBeGreaterThan(0);
    for (const p of sent) expect(p.body.payload.items.length).toBe(3);
  });

  it('asking for a classification yourself applies it, names who made it, and says so', async () => {
    const w = await installed();
    w.fx.grantedOrigins.add(`${new URL(JEV_ENDPOINT).origin}/*`);
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'jev', value: 'k' });
    const s = await namedSpace(w, 'Reading', urls('r', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } }); // the person's own choice
    w.fx.fetchHandler = () => new Response(JSON.stringify({ answers: { kind: { choice: 'knowledge', confidence: 0.9 } } }));
    const toasts: string[] = [];
    w.engine.ports.add({ postMessage: (m: any) => { if (m.toast) toasts.push(m.toast.message); } });
    await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId });
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'ai', spaceKindProvider: 'jev' });
    expect(toasts.at(-1)).toBe('Classified as Knowledge by Jev');
  });
});

describe('keys saved in the Mac app', () => {
  it('with no Apple Intelligence, a Claude or Jev key in the Mac app\'s Keychain enables the actions it can do, through the Mac app', async () => {
    const w = await withCompanion((c) => {
      c.capabilities = { foundationModels: false, localEmbeddings: false, jevConfigured: true, byoLlmConfigured: true, icloudAvailable: false };
      c.handlers['ai.suggestSpaceName'] = () => ({ title: 'From the Mac', provider: 'anthropic' });
    });
    const s = await namedSpace(w, 'X', urls('x', 2));
    expect((await view(w)).ai.can).toEqual({ suggestName: 'anthropic', classify: 'anthropic', moves: 'anthropic', reorganize: 'anthropic' });
    expect(await rpc(w.engine, { type: 'AI_SUGGEST_NAME', spaceId: s.spaceId })).toEqual({ title: 'From the Mac', provider: 'anthropic' });
    expect(w.fx.fetchLog).toEqual([]); // the extension has no key of its own to send
    // A paid key in the Mac app is never used in the background.
    for (let i = 0; i < 4; i++) { await w.fx.advance(61_000); await flush(w); }
    expect(w.companion.of('ai.classifySpace')).toEqual([]);
  });

  it('what the Mac app can do is re-read with its status, so search by meaning turns on when its model arrives', async () => {
    const w = await withCompanion((c) => { c.capabilities = { ...c.capabilities, localEmbeddings: false }; c.handlers['search.semantic'] = () => ({ hits: [], mode: 'hybrid' }); });
    expect((await view(w)).ai.providers.localEmbeddings).toBe(false);
    w.companion.capabilities = { ...w.companion.capabilities, localEmbeddings: true };
    await rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    expect((await view(w)).ai.providers.localEmbeddings).toBe(true);
    expect(await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'clocks' })).toMatchObject({ mode: 'hybrid' });
  });
});

describe('the bridge', () => {
  it('a delta the Mac app refused is made up for with a whole-library send on the same connection', async () => {
    const w = await withCompanion((c) => { c.handlers['library.delta'] = () => { throw new Error('disk full'); }; });
    await namedSpace(w, 'New', urls('n', 1));
    for (let i = 0; i < 8; i++) { await w.fx.advance(2_000); await flush(w); }
    expect(w.companion.of('library.syncSnapshot').length).toBeGreaterThanOrEqual(2);
    expect((await view(w)).companion.state).toBe('connected');
  });

  it('a refused MCP batch leaves the library revision where it was, so the next valid call still applies', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 2));
    await w.fx.advance(1_000); await flush(w);
    const hlc = w.engine.lib.libraryHlc();
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: hlc, ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'Renamed' }, { op: 'rename_space', spaceId: 'missing', title: 'X' }] })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(w.engine.lib.libraryHlc()).toBe(hlc);
    expect(await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: hlc, ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'Renamed' }] })).toMatchObject({ ok: true });
  });

  it('describes what undoing a batch would do, so the Mac app can ask before a big or destructive undo', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 7));
    const b = await namedSpace(w, 'Research', urls('re', 1));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    const moved = await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'move_tabs', tabIds: tabs.slice(0, 6).map((t) => t.id), fromSpaceId: a.spaceId, toSpaceId: b.spaceId }] });
    expect(await w.companion.ask('mcp.request', { action: 'describe_undo', batchId: moved.data.batchId })).toMatchObject({ ok: true, data: { tabs: 6, destructive: false, label: 'Move 6 tabs' } });
    const renamed = await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'In' }] });
    expect((await w.companion.ask('mcp.request', { action: 'describe_undo', batchId: renamed.data.batchId })).data).toMatchObject({ tabs: 0, destructive: false });
    // Undoing "create" removes what was created: that is destructive.
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Made' });
    const made = (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId;
    expect((await w.companion.ask('mcp.request', { action: 'describe_undo', batchId: made })).data).toMatchObject({ destructive: true });
    expect(await w.companion.ask('mcp.request', { action: 'describe_undo', batchId: 'nope' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    // An undo approved against one revision is refused once the library has moved on.
    expect(await w.companion.ask('mcp.request', { action: 'undo', batchId: moved.data.batchId, expectedLibraryHlc: '1000000000000:0000:aaaaaaaa' })).toMatchObject({ ok: false, code: 'STALE' });
  });
});
