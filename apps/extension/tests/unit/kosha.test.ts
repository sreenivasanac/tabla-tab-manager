import { describe, expect, it } from 'vitest';
import { ALARM, KoshaCaptureEnvelopeV1, SAVE_DEBOUNCE_MS, createHlcClock, toSyncItem } from '@tabla/shared-schema';
import { installed, namedSpace, rpc, startWorker, u, urls, type World } from './harness';
import { KOSHA, connectKosha, fakeKosha, flush } from './phase2-helpers';
import { ANTHROPIC_ENDPOINT, JEV_ENDPOINT } from '@tabla/shared-schema';
// The two provider sites, as the origin patterns the browser is asked for.
const CLAUDE_SITE = `${new URL(ANTHROPIC_ENDPOINT).origin}/*`;
const JEV_SITE = `${new URL(JEV_ENDPOINT).origin}/*`;
void CLAUDE_SITE; void JEV_SITE;

/** A named Knowledge Space that mirrors to a connected Kosha. Returns it with the record ids of its tabs. */
async function knowledge(w: World, title = 'Reading', n = 3) {
  const s = await namedSpace(w, title, urls(title.toLowerCase(), n));
  await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
  await flush(w);
  return { ...s, tabs: await w.engine.lib.tabsOf(s.spaceId) };
}

describe('Kosha mirror: consent, content and first sync', () => {
  it('sends nothing until an address and a token are saved, and the browser allows the site', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    const s = await namedSpace(w, 'Reading', urls('r', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    await flush(w);
    expect(kosha.posts).toEqual([]);
    expect((await w.engine.lib.get('spaces', s.spaceId))!.koshaSyncEnabled).toBe(false);
    // Saving a token for a site the browser has not been allowed to reach is refused, and the token is not kept.
    expect(await w.engine.handleMessage({ type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'tok', koshaUrl: KOSHA })).toMatchObject({ ok: false, code: 'PERMISSION_MISSING' });
    expect(await rpc(w.engine, { type: 'GET_SECRET_STATUS' })).toMatchObject({ kosha: false });
    expect(await w.engine.handleMessage({ type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'tok', koshaUrl: 'http://kosha.example.com' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(kosha.posts).toEqual([]);
  });

  it('a Space marked Knowledge is sent whole, keyed by space and tab, with a valid envelope and the token as a Bearer header', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const toasts: any[] = [];
    w.engine.ports.add({ postMessage: (m: any) => { if (m.toast) toasts.push(m.toast); } });
    const s = await knowledge(w);
    const sent = kosha.ofKind('space_upsert');
    expect(sent.length).toBe(1);
    expect(sent[0]!.url).toBe(`${KOSHA}/api/captures`);
    expect(sent[0]!.auth).toBe('Bearer secret-kosha-token');
    expect(KoshaCaptureEnvelopeV1.safeParse(sent[0]!.body).success).toBe(true);
    expect(sent[0]!.body.payload).toMatchObject({ spaceId: s.spaceId, spaceTitle: 'Reading', spaceKindSource: 'user' });
    expect(sent[0]!.body.payload.items.map((i: any) => [i.tabId, i.url])).toEqual(s.tabs.map((t) => [t.id, t.url]));
    const space = (await w.engine.lib.get('spaces', s.spaceId))!;
    expect(space.koshaSyncEnabled).toBe(true);
    expect(space.koshaLastSyncedAt).toBe(w.fx.clock.now());
    // The note waits a few seconds for more Spaces, so a burst is announced once.
    await w.fx.advance(4_100); await flush(w);
    expect(toasts.at(-1)).toEqual({ message: '1 space synced to Kosha', action: 'kosha-log' });
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha).toMatchObject({ state: 'connected', tokenSaved: true, url: KOSHA, pending: 0 });
  });

  it('never sends an unnamed window, a tab imported from Workona resources, or a share link key', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    // An unnamed (Unsaved) window: even marked Knowledge by hand it does not mirror.
    const temp = await w.fx.userOpenWindow(urls('temp', 2));
    await w.fx.advance(4000);
    const tempSpace = w.engine.bindings.get(temp)!.spaceId;
    await w.engine.lib.commit(async (wr) => { const sp = await wr.get('spaces', tempSpace); wr.patch('spaces', sp!, { spaceKind: 'knowledge', koshaSyncEnabled: true }); }, { origin: 'user' });
    await flush(w);
    expect(kosha.posts).toEqual([]);

    const s = await namedSpace(w, 'Reading', [u('keep'), 'https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42']);
    await w.engine.lib.commit((wr) => { wr.create('tabs', { ...w.engine.lib.tabFields(w.fx.clock.now(), s.spaceId, { url: u('legacy-resource'), title: 'Legacy', order: 9, importedFrom: 'workona-resource' }) }); }, { origin: 'user' });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    await flush(w);
    const body = JSON.stringify(kosha.posts.map((p) => p.body));
    expect(body).not.toContain('SENTINELKEY42');
    expect(body).not.toContain('legacy-resource');
    expect(kosha.ofKind('space_upsert').at(-1)!.body.payload.items.map((i: any) => i.url)).toEqual([u('keep'), 'https://tabla.pragnyalabs.com/s/tok']);
  });
});

describe('Kosha mirror: tabs leaving a Knowledge Space', () => {
  it('a tab the person closes in Tabla is archived in Kosha only after the 8 s undo window', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[1]!.id] });
    await flush(w);
    await w.fx.advance(7_900);
    await flush(w);
    expect(kosha.ofKind('space_archive_items')).toEqual([]);
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha.pending).toBe(1);
    await w.fx.advance(200);
    await flush(w);
    const archived = kosha.ofKind('space_archive_items');
    expect(archived.length).toBe(1);
    expect(archived[0]!.body.payload.spaceId).toBe(s.spaceId);
    expect(archived[0]!.body.payload.items.map((i: any) => i.tabId)).toEqual([s.tabs[1]!.id]);
    expect(KoshaCaptureEnvelopeV1.safeParse(archived[0]!.body).success).toBe(true);
  });

  it('undo inside the window cancels the archive; undo after it re-sends the Space', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const first = await rpc<any>(w.engine, { type: 'LIST_UNDO_JOURNAL' });
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[0]!.id] });
    const batch = (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((r) => !first.some((f: any) => f.batchId === r.batchId))!.batchId;
    await w.fx.advance(3_000);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: batch });
    await w.fx.advance(10_000);
    await flush(w);
    expect(kosha.ofKind('space_archive_items')).toEqual([]);

    // Second time: let the window pass, then undo.
    const upsertsBefore = kosha.ofKind('space_upsert').length;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[2]!.id] });
    const batch2 = (await rpc<any[]>(w.engine, { type: 'LIST_UNDO_JOURNAL' }))[0]!.batchId;
    await w.fx.advance(8_100);
    await flush(w);
    expect(kosha.ofKind('space_archive_items').length).toBe(1);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: batch2 });
    await flush(w);
    const again = kosha.ofKind('space_upsert');
    expect(again.length).toBe(upsertsBefore + 1);
    expect(again.at(-1)!.body.payload.items.map((i: any) => i.tabId)).toContain(s.tabs[2]!.id);
  });

  it('moving a tab from a Knowledge Space to a Work Space archives it there after the window; the Work Space is never sent', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    const work = await namedSpace(w, 'Tasks', urls('task', 2));
    await rpc(w.engine, { type: 'MOVE_TABS', tabIds: [s.tabs[0]!.id], fromSpaceId: s.spaceId, toSpaceId: work.spaceId });
    await w.fx.advance(8_100);
    await flush(w);
    expect(kosha.ofKind('space_archive_items').map((p) => [p.body.payload.spaceId, p.body.payload.items.map((i: any) => i.tabId)])).toEqual([[s.spaceId, [s.tabs[0]!.id]]]);
    expect(kosha.posts.some((p) => p.body.payload.spaceId === work.spaceId)).toBe(false);
  });

  it('nothing Tabla does on its own archives anything: pausing a Space, switching, the shrink guard, a browser-side close, a remote change', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w, 'Reading', 4);
    const other = await namedSpace(w, 'Tasks', urls('task', 2));
    const archives = () => kosha.posts.filter((p) => p.body.kind !== 'space_upsert' && p.body.payload.spaceId !== 'tabla-connection-test');

    // Switch away (the Vault takes the tabs) and back.
    await rpc(w.engine, { type: 'SWITCH_SPACE', windowId: other.windowId, targetSpaceId: s.spaceId });
    await w.fx.settle();
    // A tab closed in the browser's own tab strip: the autosave removes its saved tab, as the engine.
    const win = w.engine.windowOfSpace(s.spaceId)!;
    const victim = w.fx.windows.get(win)!.tabs.find((t) => t.url.includes('/reading/3'))!;
    await w.fx.userCloseTab(victim.id);
    await w.fx.advance(SAVE_DEBOUNCE_MS + 100);
    // A tab deleted on another device.
    const remote = createHlcClock('otherdev', () => w.fx.clock.now() + 5);
    const gone = { ...s.tabs[0]!, state: 2 as const, hlc: remote.tick() };
    gone.fieldHlcs = { ...gone.fieldHlcs, state: gone.hlc };
    await w.engine.applyRemoteDelta([toSyncItem('tabs', gone)]);
    // Pause the Space (× / ⌥W).
    await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: s.spaceId });
    await w.fx.advance(40_000);
    await flush(w);
    expect(archives()).toEqual([]);
    expect((await w.engine.lib.get('spaces', s.spaceId))!.koshaSyncEnabled).toBe(true);
  });

  it('the shrink guard removing tabs the person chose to drop does not archive them', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w, 'Reading', 30);
    // 25 of 30 tabs vanish without Tabla seeing them close: the guard holds them.
    w.fx.windows.get(s.windowId)!.tabs = w.fx.windows.get(s.windowId)!.tabs.filter((t) => !/reading\/(\d+)$/.test(t.url) || Number(/(\d+)$/.exec(t.url)![1]) >= 25);
    await w.engine.saveWindow(s.windowId, 'test', true);
    expect(w.engine.bindings.get(s.windowId)!.shrink).toBeTruthy();
    await rpc(w.engine, { type: 'RESOLVE_SHRINK', windowId: s.windowId, action: 'keep' });
    await w.fx.advance(40_000);
    await flush(w);
    expect(kosha.ofKind('space_archive_items')).toEqual([]);
    expect((await w.engine.lib.tabsOf(s.spaceId)).length).toBe(5);
  });

  it('a worker restart during the window does not lose the archive: the alarm sweep sends it', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[0]!.id] });
    await flush(w);
    expect(w.fx.alarmsMap.has(ALARM.koshaSweep)).toBe(true);
    // The worker is stopped: its 8 s timer is gone. A new one starts some time later.
    w.fx.killWorker();
    w.fx.clock.t += 30_000;
    const engine = await startWorker(w.fx, w.db);
    await w.fx.ev.alarm.emit({ name: ALARM.koshaSweep });
    await w.fx.settle();
    await engine.integrations.kosha.settled();
    expect(kosha.ofKind('space_archive_items').map((p) => p.body.payload.items.map((i: any) => i.tabId))).toEqual([[s.tabs[0]!.id]]);
    // Nothing is owed any more, so the alarm is cleared.
    expect(w.fx.alarmsMap.has(ALARM.koshaSweep)).toBe(false);
  });
});

describe('Kosha mirror: a Space leaving Knowledge', () => {
  it('flipping a Space back to Work stops syncing, records the person\'s choice and archives the Space in Kosha', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w);
    // Say the AI had classified it.
    await w.engine.lib.commit(async (wr) => { const sp = await wr.get('spaces', s.spaceId); wr.patch('spaces', sp!, { spaceKindSource: 'ai' }); });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await flush(w);
    expect(await w.engine.lib.get('spaces', s.spaceId)).toMatchObject({ spaceKind: 'work', spaceKindSource: 'user', koshaSyncEnabled: false });
    const archive = kosha.ofKind('space_archive');
    expect(archive.length).toBe(1);
    expect(archive[0]!.body.payload).toMatchObject({ spaceId: s.spaceId, items: [] });
    // Later edits to the Work Space send nothing more.
    const count = kosha.posts.length;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: s.spaceId, tabIds: [s.tabs[0]!.id] });
    await w.fx.advance(9_000);
    await flush(w);
    expect(kosha.posts.length).toBe(count);
  });

  it('moving a mirrored Knowledge Space to Work while automatic sync is paused still sends space_archive when resumed', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const s = await knowledge(w, 'PausedReading');
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaAutoSync: false } });
    await flush(w);
    const before = kosha.posts.length;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'work' } });
    await w.fx.advance(10_000);
    await flush(w);
    expect(kosha.posts.length).toBe(before); // held while paused
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { koshaAutoSync: true } });
    await w.fx.advance(10_000);
    await flush(w);
    expect(kosha.ofKind('space_archive').some((p) => p.body.payload.spaceId === s.spaceId)).toBe(true);
  });

  it('archiving or deleting a Knowledge Space archives it in Kosha, and drops any tab archive still waiting', async () => {
    const w = await installed();
    const kosha = fakeKosha(w);
    await connectKosha(w);
    const a = await knowledge(w, 'Alpha');
    const b = await knowledge(w, 'Beta');
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: a.spaceId, tabIds: [a.tabs[0]!.id] });
    await rpc(w.engine, { type: 'ARCHIVE_SPACE', spaceId: a.spaceId, archived: true });
    await rpc(w.engine, { type: 'DELETE_SPACE', spaceId: b.spaceId });
    await w.fx.advance(9_000);
    await flush(w);
    expect(kosha.ofKind('space_archive').map((p) => p.body.payload.spaceId).sort()).toEqual([a.spaceId, b.spaceId].sort());
    expect(kosha.ofKind('space_archive_items')).toEqual([]);
  });
});

describe('Kosha mirror: a server that says no', () => {
  it('"Save & test" on a server that does not take Tabla shows that, pauses syncing, and is not retried', async () => {
    const w = await installed();
    const kosha = fakeKosha(w, { status: 422 });
    await connectKosha(w);
    expect(await rpc(w.engine, { type: 'KOSHA_TEST_CONNECTION' })).toEqual({ state: 'unsupported', message: 'This Kosha server does not accept Tabla yet' });
    expect(kosha.posts.length).toBe(1);
    expect(kosha.posts[0]!.body).toMatchObject({ source: 'tabla', kind: 'space_upsert', payload: { items: [] } });
    const s = await namedSpace(w, 'Reading', urls('r', 2));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
    await w.fx.advance(10 * 60_000);
    await flush(w);
    expect(kosha.posts.length).toBe(1); // nothing was even attempted while paused
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha).toMatchObject({ state: 'unsupported', message: 'This Kosha server does not accept Tabla yet' });
    // The server is updated; testing again lifts the pause.
    kosha.state.status = 200;
    expect(await rpc(w.engine, { type: 'KOSHA_TEST_CONNECTION' })).toEqual({ state: 'connected' });
  });

  it('a refusal (4xx) is final, while "slow down", a server error and no network are retried with growing waits', async () => {
    const w = await installed();
    const kosha = fakeKosha(w, { status: 400 });
    await connectKosha(w);
    await knowledge(w, 'Refused');
    await w.fx.advance(10 * 60_000);
    await flush(w);
    expect(kosha.ofKind('space_upsert').length).toBe(1);
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha.log[0]).toMatchObject({ status: 'error', kind: 'space_upsert' });

    for (const status of [429, 503]) {
      kosha.posts.length = 0;
      kosha.state.status = status;
      await knowledge(w, `Busy${status}`);
      expect(kosha.ofKind('space_upsert').length).toBe(1);
      await w.fx.advance(1_500); await flush(w);
      expect(kosha.ofKind('space_upsert').length).toBe(1); // first retry waits about 2 s (±20%)
      await w.fx.advance(1_000); await flush(w);
      expect(kosha.ofKind('space_upsert').length).toBe(2);
      await w.fx.advance(3_100); await flush(w);
      expect(kosha.ofKind('space_upsert').length).toBe(2); // second waits about 4 s
      kosha.state.status = 200;
      await w.fx.advance(2_000); await flush(w);
      expect(kosha.ofKind('space_upsert').length).toBe(3);
      await w.fx.advance(120_000); await flush(w);
      expect(kosha.ofKind('space_upsert').length).toBe(3); // delivered: nothing more
    }
    w.fx.fetchHandler = undefined; // offline
    await knowledge(w, 'Offline');
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.kosha).toMatchObject({ state: 'network', pending: 1 });
  });

  it('a wrong token is reported as such and dropped; the site permission being removed shows "Permission removed" and stops sending', async () => {
    const w = await installed();
    const kosha = fakeKosha(w, { status: 401 });
    await connectKosha(w);
    expect(await rpc(w.engine, { type: 'KOSHA_TEST_CONNECTION' })).toMatchObject({ state: 'unauthorized' });
    kosha.state.status = 200;
    await w.fx.revokeOrigin(`${KOSHA}/*`);
    await w.fx.settle();
    const view = (await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime;
    expect(view.kosha).toMatchObject({ state: 'permissionRemoved', message: 'Permission removed' });
    expect(view.ai.permissionRemoved).toEqual(['kosha']);
    const before = kosha.posts.length;
    await knowledge(w, 'Later');
    await w.fx.advance(60_000); await flush(w);
    expect(kosha.posts.length).toBe(before);
  });
});

describe('secrets stay in this browser profile', () => {
  it('a saved key or token is in no backup, no sync item, no state sent to pages and no log line', async () => {
    const w = await installed();
    fakeKosha(w);
    await connectKosha(w);
    w.fx.grantedOrigins.add(CLAUDE_SITE).add(JEV_SITE);
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: 'sk-ant-SENTINEL-A' });
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'jev', value: 'jev-SENTINEL-J' });
    const s = await knowledge(w);
    const backup = await rpc<any>(w.engine, { type: 'EXPORT_BACKUP', download: false, includeHistory: true });
    const state = JSON.stringify(await rpc(w.engine, { type: 'GET_STATE' }));
    const items = JSON.stringify([...(await w.engine.lib.all('spaces')).map((x) => toSyncItem('spaces', x)), ...(await w.engine.lib.all('tabs')).map((x) => toSyncItem('tabs', x))]);
    for (const text of [backup.json, state, items, JSON.stringify(w.fx.logs), JSON.stringify(w.fx.downloadsLog)]) {
      for (const secret of ['secret-kosha-token', 'sk-ant-SENTINEL-A', 'jev-SENTINEL-J']) expect(text).not.toContain(secret);
    }
    expect(await rpc(w.engine, { type: 'GET_SECRET_STATUS' })).toEqual({ anthropic: true, jev: true, kosha: true });
    // Removing a key removes it.
    await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'anthropic', value: null });
    expect(await rpc(w.engine, { type: 'GET_SECRET_STATUS' })).toMatchObject({ anthropic: false });
    expect(s.spaceId).toBeTruthy();
  });
});
