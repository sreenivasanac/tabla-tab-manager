import { describe, expect, it } from 'vitest';
import { installed, namedSpace, pages, rpc, tabUrls, urls, type World } from './harness';
import { FakeCompanion, KOSHA, connectKosha, fakeKosha, flush } from './phase2-helpers';
import { ANTHROPIC_ENDPOINT, JEV_ENDPOINT } from '@tabla/shared-schema';
// The two provider sites, as the origin patterns the browser is asked for.
const CLAUDE_SITE = `${new URL(ANTHROPIC_ENDPOINT).origin}/*`;
const JEV_SITE = `${new URL(JEV_ENDPOINT).origin}/*`;
void CLAUDE_SITE; void JEV_SITE;

/** A browser whose Mac app is running: the worker is restarted so it connects at start. */
async function withCompanion(setup?: (c: FakeCompanion) => void): Promise<World & { win: number; companion: FakeCompanion }> {
  const w = await installed();
  const companion = new FakeCompanion(w.fx);
  setup?.(companion);
  w.engine.integrations.bridge.start();
  await flush(w);
  return { ...w, companion };
}
const view = async (w: World) => (await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime;

describe('the Mac app connection', () => {
  it('without the Mac app everything still works and the view says disconnected, with no AI offered', async () => {
    const w = await installed();
    const v = await view(w);
    expect(v.companion).toEqual({ state: 'disconnected' });
    expect(v.ai).toMatchObject({ providers: { appleIntelligence: false, anthropic: false, jev: false, localEmbeddings: false }, can: {} });
    expect(w.fx.calls.filter((c) => c.method === 'runtime.connectNative').map((c) => c.args[0])).toEqual(['com.pragnyalabs.tabla']);
    expect(await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'clocks' })).toEqual({ hits: [], mode: 'keyword' });
    expect(await w.engine.handleMessage({ type: 'AI_SUGGEST_NAME', spaceId: 'x' })).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: 'Suggest name needs the Mac app or a Claude key' });
    expect(w.fx.logs).toEqual([]);
  });

  it('on connect it sends the whole library, then each later edit as a delta of sync items without local-only fields', async () => {
    const w = await withCompanion();
    const s = await namedSpace(w, 'Research', urls('paper', 2));
    await w.fx.advance(600);
    await flush(w);
    const snapshot = w.companion.of('library.syncSnapshot')[0]!;
    expect(snapshot.payload.backup).toMatchObject({ app: 'tabla', schemaVersion: 1 });
    const deltas = w.companion.of('library.delta');
    const items = deltas.flatMap((d) => d.payload.items);
    expect(items.some((i: any) => i.entityType === 'space' && i.entityId === s.spaceId && i.payload.title === 'Research')).toBe(true);
    expect(items.filter((i: any) => i.entityType === 'tab').length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(items)).not.toMatch(/lastActiveAt|activeTabId|lastOpenedAt/);
    expect(deltas.at(-1)!.payload.libraryHlc).toBe(w.engine.lib.libraryHlc());
    expect((await view(w)).companion).toMatchObject({ state: 'connected', status: { version: '0.2.0', folderSync: { mode: 'off' } } });
  });

  it('a change that came from another device is applied and not sent back to the Mac app', async () => {
    const w = await withCompanion();
    const s = await namedSpace(w, 'Research', urls('paper', 2));
    await w.fx.advance(600); await flush(w);
    const before = w.companion.of('library.delta').length;
    const local = (await w.engine.lib.tabsOf(s.spaceId))[0]!;
    const item = { entityType: 'tab', entityId: local.id, hlc: '1999999999999:0000:otherdev', state: 0, encrypted: false, payload: { title: 'Renamed elsewhere', fieldHlcs: { title: '1999999999999:0000:otherdev' } } };
    // Sent without the required fields a full item has: the missing ones come from the local record's merge.
    const full = { ...item, payload: { ...Object.fromEntries(Object.entries(local).filter(([k]) => !['id', 'hlc', 'state', 'lastActiveAt'].includes(k))), ...item.payload, fieldHlcs: { ...local.fieldHlcs, ...item.payload.fieldHlcs } } };
    expect(await w.companion.ask('library.remoteDelta', { items: [full] })).toEqual({ applied: 1 });
    await w.fx.advance(600); await flush(w);
    expect((await w.engine.lib.get('tabs', local.id))!.title).toBe('Renamed elsewhere');
    expect(w.companion.of('library.delta').length).toBe(before);
  });

  it('when the Mac app quits the view says so, and it reconnects and resends the library when it returns', async () => {
    const w = await withCompanion();
    w.companion.drop();
    await flush(w);
    expect((await view(w)).companion.state).toBe('disconnected');
    expect((await view(w)).ai.providers.appleIntelligence).toBe(false);
    await w.fx.advance(1_100);
    await flush(w);
    expect((await view(w)).companion.state).toBe('connected');
    expect(w.companion.of('library.syncSnapshot').length).toBe(2);
  });
});

describe('MCP changes through the bridge', () => {
  it('applies a list of changes as one undoable batch, and undo puts everything back', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 4));
    const b = await namedSpace(w, 'Research', urls('re', 1));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    const res = await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: w.engine.lib.libraryHlc(), ops: [
      { op: 'move_tabs', tabIds: [tabs[0]!.id, tabs[1]!.id], fromSpaceId: a.spaceId, toSpaceId: b.spaceId },
      { op: 'rename_space', spaceId: b.spaceId, title: 'Papers' },
      { op: 'set_space_kind', spaceId: b.spaceId, spaceKind: 'knowledge' },
    ] });
    expect(res).toMatchObject({ ok: true, data: { applied: 3 } });
    const batchId = res.data.batchId as string;
    expect(batchId).toBeTruthy();
    expect(await tabUrls(w.engine, b.spaceId)).toEqual([...urls('re', 1), ...urls('in', 2)]);
    expect(await w.engine.lib.get('spaces', b.spaceId)).toMatchObject({ title: 'Papers', spaceKind: 'knowledge', spaceKindSource: 'user' });
    // The live windows followed: the moved pages are now in Research's window.
    expect(pages(w, b.windowId).sort()).toEqual([...urls('re', 1), ...urls('in', 2)].sort());
    const journal = await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' });
    expect(journal[0]).toMatchObject({ batchId, label: '3 changes from Claude' });
    expect(await w.companion.ask('mcp.request', { action: 'undo', batchId })).toMatchObject({ ok: true });
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual(urls('in', 4));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('re', 1));
    expect(await w.engine.lib.get('spaces', b.spaceId)).toMatchObject({ title: 'Research', spaceKind: 'work' });
  });

  it('refuses the whole list when the library moved on, a tab is gone, or the target is not an existing named Space', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 3));
    const b = await namedSpace(w, 'Research', urls('re', 1));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    const stale = await w.companion.ask('mcp.request', { action: 'apply', expectedLibraryHlc: '1000000000000:0000:aaaaaaaa', ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'X' }] });
    expect(stale).toMatchObject({ ok: false, code: 'STALE' });
    const half = await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'rename_space', spaceId: a.spaceId, title: 'Renamed' }, { op: 'move_tabs', tabIds: [tabs[0]!.id, 'no-such-tab'], fromSpaceId: a.spaceId, toSpaceId: b.spaceId }] });
    expect(half).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect((await w.engine.lib.get('spaces', a.spaceId))!.title).toBe('Inbox'); // nothing was half applied
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('in', 3));
    expect(await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'move_tabs', tabIds: [tabs[0]!.id], fromSpaceId: a.spaceId, toSpaceId: 'nowhere' }] })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'create_space', title: 'New' }] })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await w.companion.ask('mcp.request', { action: 'wipe' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('closes tabs and deletes a Space when asked, and serves and sets the theme', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 3));
    const b = await namedSpace(w, 'Old', urls('old', 1));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    expect(await w.companion.ask('mcp.request', { action: 'apply', ops: [{ op: 'close_tabs', spaceId: a.spaceId, tabIds: [tabs[2]!.id] }, { op: 'delete_space', spaceId: b.spaceId }] })).toMatchObject({ ok: true });
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('in', 2));
    expect((await w.engine.lib.get('spaces', b.spaceId))!.state).toBe(2);
    expect(w.fx.windows.has(b.windowId)).toBe(false);
    expect(pages(w, a.windowId)).toEqual(urls('in', 2));
    expect(await w.companion.ask('theme.get', {})).toEqual({ presetId: 'workona-slate' });
    expect(await w.companion.ask('theme.set', { presetId: 'tokyo-night' })).toEqual({ presetId: 'tokyo-night' });
    expect((await view(w)).themeConfig).toEqual({ presetId: 'tokyo-night' });
    expect((await w.companion.ask('theme.set', { customTheme: { nope: true } })).__error).toMatchObject({ type: 'error', code: 'ERR_INTERNAL' });
  });
});

describe('AI actions', () => {
  it('uses the Mac app when it is there, and shows which provider would run each action', async () => {
    const w = await withCompanion((c) => { c.handlers['ai.suggestSpaceName'] = () => ({ title: 'Clock papers', provider: 'apple-intelligence' }); });
    const s = await namedSpace(w, 'Untitled', urls('paper', 2));
    expect((await view(w)).ai.can).toEqual({ suggestName: 'apple-intelligence', classify: 'apple-intelligence', moves: 'apple-intelligence', reorganize: 'apple-intelligence' });
    expect(await rpc(w.engine, { type: 'AI_SUGGEST_NAME', spaceId: s.spaceId })).toEqual({ title: 'Clock papers', provider: 'apple-intelligence' });
    expect((await w.engine.lib.get('spaces', s.spaceId))!.title).toBe('Untitled'); // a suggestion only: the person accepts it
    expect(w.fx.fetchLog).toEqual([]); // nothing went to a cloud
  });

  it('with only a Jev key: classify and moves work, naming and reorganize say what is missing', async () => {
    const w = await installed();
    w.fx.grantedOrigins.add(JEV_SITE);
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'jev', value: 'jev-key' });
    const s = await namedSpace(w, 'Reading', urls('paper', 2));
    w.fx.fetchHandler = () => new Response(JSON.stringify({ answers: { kind: { choice: 'knowledge', confidence: 0.9 } } }));
    expect((await view(w)).ai.can).toEqual({ classify: 'jev', moves: 'jev' });
    expect(await rpc(w.engine, { type: 'AI_CLASSIFY_SPACE', spaceId: s.spaceId })).toMatchObject({ spaceKind: 'knowledge', provider: 'jev' });
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'ai', spaceKindConfidence: 0.9 });
    expect(await w.engine.handleMessage({ type: 'AI_SUGGEST_NAME', spaceId: s.spaceId })).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: 'Suggest name needs the Mac app or a Claude key. Jev can classify and move tabs, not write names.' });
    expect(await w.engine.handleMessage({ type: 'AI_REORGANIZE', spaceId: s.spaceId })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(w.fx.fetchLog.every((f) => f.url === JEV_ENDPOINT)).toBe(true);
  });

  it('a key cannot be saved without the site permission, and a removed permission turns its provider off', async () => {
    const w = await installed();
    expect(await w.engine.handleMessage({ type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: 'sk-ant-x' })).toMatchObject({ ok: false, code: 'PERMISSION_MISSING' });
    expect(await rpc(w.engine, { type: 'GET_SECRET_STATUS' })).toEqual({ anthropic: false, jev: false, kosha: false });
    w.fx.grantedOrigins.add(CLAUDE_SITE);
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: 'sk-ant-x' });
    expect((await view(w)).ai).toMatchObject({ providers: { anthropic: true }, permissionRemoved: [], anthropicModel: 'claude-haiku-5-5' });
    await w.fx.revokeOrigin(CLAUDE_SITE);
    await w.fx.settle();
    expect((await view(w)).ai).toMatchObject({ providers: { anthropic: false }, permissionRemoved: ['anthropic'], can: {} });
  });

  it('move suggestions name only live tabs of the Space and existing named Spaces, and apply as one undoable move checked against the previewed revision', async () => {
    const w = await withCompanion();
    const a = await namedSpace(w, 'Inbox', urls('in', 3));
    const b = await namedSpace(w, 'Research', urls('re', 1));
    const temp = await w.fx.userOpenWindow(urls('temp', 1));
    await w.fx.advance(4000);
    const tempSpace = w.engine.bindings.get(temp)!.spaceId;
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    const foreign = (await w.engine.lib.tabsOf(b.spaceId))[0]!;
    w.companion.handlers['ai.reorganize'] = () => ({ provider: 'apple-intelligence', moves: [
      { tabId: tabs[0]!.id, fromSpaceId: a.spaceId, toSpaceId: b.spaceId, rationale: 'about research', confidence: 0.9 },
      { tabId: tabs[1]!.id, fromSpaceId: a.spaceId, toSpaceId: tempSpace, rationale: 'an unnamed window is not a destination', confidence: 0.9 },
      { tabId: tabs[2]!.id, fromSpaceId: a.spaceId, toSpaceId: 'made-up-space', rationale: 'invented', confidence: 0.9 },
      { tabId: foreign.id, fromSpaceId: b.spaceId, toSpaceId: a.spaceId, rationale: 'not a tab of this space', confidence: 0.9 },
    ] });
    const preview = await rpc<any>(w.engine, { type: 'AI_REORGANIZE', spaceId: a.spaceId });
    expect(preview.moves).toEqual([{ tabId: tabs[0]!.id, fromSpaceId: a.spaceId, toSpaceId: b.spaceId, rationale: 'about research', confidence: 0.9, title: tabs[0]!.title, url: tabs[0]!.url, toSpaceTitle: 'Research', toSpaceColor: expect.any(String) }]);
    expect(preview.libraryHlc).toBe(w.engine.lib.libraryHlc());

    // The library changes while the preview is open: applying is refused, nothing moves.
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: b.spaceId, patch: { color: 'red' } });
    expect(await w.engine.handleMessage({ type: 'AI_APPLY_MOVES', moves: preview.moves, expectedLibraryHlc: preview.libraryHlc })).toMatchObject({ ok: false, code: 'STALE' });
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('in', 3));
    const fresh = await rpc<any>(w.engine, { type: 'AI_REORGANIZE', spaceId: a.spaceId });
    const applied = await rpc<any>(w.engine, { type: 'AI_APPLY_MOVES', moves: fresh.moves, expectedLibraryHlc: fresh.libraryHlc });
    expect(await tabUrls(w.engine, b.spaceId)).toEqual([...urls('re', 1), urls('in', 1)[0]]);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: applied.batchId });
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual(urls('in', 3));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual(urls('re', 1));
  });

  it('search by meaning asks the Mac app, and falls back to keyword-only without calling anything else when it fails', async () => {
    const w = await withCompanion((c) => { c.handlers['search.semantic'] = (p) => ({ hits: [{ tabId: 't1', spaceId: 's1', score: 0.03 }], mode: 'hybrid', echo: p.query }); });
    expect(await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'distributed clock ordering', limit: 20 })).toMatchObject({ hits: [{ tabId: 't1', spaceId: 's1', score: 0.03 }], mode: 'hybrid', echo: 'distributed clock ordering' });
    w.companion.handlers['search.semantic'] = () => { throw new Error('index not ready'); };
    expect(await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'clocks' })).toEqual({ hits: [], mode: 'keyword' });
    w.companion.capabilities = { ...w.companion.capabilities, localEmbeddings: false };
    w.companion.drop(); await w.fx.advance(1_100); await flush(w);
    const asked = w.companion.of('search.semantic').length;
    expect(await rpc(w.engine, { type: 'SEARCH_SEMANTIC', query: 'clocks' })).toEqual({ hits: [], mode: 'keyword' });
    expect(w.companion.of('search.semantic').length).toBe(asked); // no on-device embeddings: the Mac app is not even asked
    expect(w.fx.fetchLog).toEqual([]);
  });
});

describe('background classification', () => {
  const classifier = (answers: Record<string, unknown>) => (c: FakeCompanion) => { c.handlers['ai.classifySpace'] = (p) => answers[p.spaceId] ?? { spaceKind: 'work', confidence: 0.9, rationale: 'tools', provider: 'apple-intelligence' }; };

  it('sorts untyped named Spaces one at a time on the free on-Mac model, mirrors confident Knowledge to Kosha with one summary note, and leaves the rest alone', async () => {
    const answers: Record<string, unknown> = {};
    const w = await withCompanion(classifier(answers));
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const toasts: any[] = [];
    w.engine.ports.add({ postMessage: (m: any) => { if (m.toast) toasts.push(m.toast); } });
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: false } });
    const sure = await namedSpace(w, 'Papers', urls('p', 2));
    const sure2 = await namedSpace(w, 'Docs', urls('d', 2));
    const unsure = await namedSpace(w, 'Mixed', urls('m', 2));
    const refused = await namedSpace(w, 'Odd', urls('o', 2));
    const mine = await namedSpace(w, 'Mine', urls('u', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: mine.spaceId, patch: { spaceKind: 'work' } });
    const temp = await w.fx.userOpenWindow(urls('temp', 2));
    await w.fx.advance(4000);
    answers[sure.spaceId] = { spaceKind: 'knowledge', confidence: 0.93, rationale: 'papers', provider: 'apple-intelligence' };
    answers[sure2.spaceId] = { spaceKind: 'knowledge', confidence: 0.8, rationale: 'docs', provider: 'apple-intelligence' };
    answers[unsure.spaceId] = { spaceKind: 'knowledge', confidence: 0.79, rationale: 'maybe', provider: 'apple-intelligence' };
    answers[refused.spaceId] = { skipped: 'guardrail', provider: 'apple-intelligence' };
    await flush(w);
    expect(w.companion.of('ai.classifySpace')).toEqual([]); // off: nothing runs
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { autoClassifySpaces: true } });
    for (let i = 0; i < 12; i++) { await w.fx.advance(2_100); await flush(w); }

    const asked = w.companion.of('ai.classifySpace').map((m) => m.payload.spaceId);
    expect(asked.sort()).toEqual([sure.spaceId, sure2.spaceId, unsure.spaceId, refused.spaceId].sort()); // each once; not the person's own, not the unnamed window
    expect(asked).not.toContain(w.engine.bindings.get(temp)!.spaceId);
    expect(await w.engine.lib.get('spaces', sure.spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'ai', koshaSyncEnabled: true, spaceKindConfidence: 0.93, spaceKindRationale: 'papers' });
    expect(await w.engine.lib.get('spaces', sure2.spaceId)).toMatchObject({ spaceKind: 'knowledge', koshaSyncEnabled: true });
    expect(await w.engine.lib.get('spaces', unsure.spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'ai', koshaSyncEnabled: false });
    expect(await w.engine.lib.get('spaces', refused.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'default', spaceKindSkipReason: 'the on-device model declined these tabs' });
    expect(await w.engine.lib.get('spaces', mine.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'user' });
    expect(kosha.ofKind('space_upsert').map((p) => p.body.payload.spaceId).sort()).toEqual([sure.spaceId, sure2.spaceId].sort());
    expect(kosha.ofKind('space_upsert')[0]!.body.payload.spaceKindSource).toBe('ai');
    const notes = toasts.filter((t) => t.action === 'kosha-log').map((t) => t.message);
    expect(notes.every((m) => /^\d+ spaces? synced to Kosha$/.test(m))).toBe(true);
    expect(notes.length).toBeLessThanOrEqual(2);
  });

  it('never spends a paid key in the background, waits while a reorganize preview is open, and asks again only when tabs change', async () => {
    const paid = await installed();
    paid.fx.grantedOrigins.add(CLAUDE_SITE).add(JEV_SITE);
    await rpc(paid.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: 'k' });
    await rpc(paid.engine, { type: 'SAVE_SECRET_CONFIG', name: 'jev', value: 'k' });
    await namedSpace(paid, 'Papers', urls('p', 2));
    for (let i = 0; i < 5; i++) { await paid.fx.advance(61_000); await flush(paid); }
    expect(paid.fx.fetchLog).toEqual([]);

    const w = await withCompanion(classifier({}));
    await rpc(w.engine, { type: 'AI_PREVIEW_OPEN', open: true });
    const s = await namedSpace(w, 'Tools', urls('t', 2));
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_100); await flush(w); }
    expect(w.companion.of('ai.classifySpace')).toEqual([]);
    await rpc(w.engine, { type: 'AI_PREVIEW_OPEN', open: false });
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_100); await flush(w); }
    expect(w.companion.of('ai.classifySpace').length).toBe(1);
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'ai' });
    // Flipping it by hand afterwards is the person's choice and is never overwritten.
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    for (let i = 0; i < 4; i++) { await w.fx.advance(2_100); await flush(w); }
    expect(w.companion.of('ai.classifySpace').length).toBe(1);
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'user' });
    expect(KOSHA).toBeTruthy();
  });
});
