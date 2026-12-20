import { afterEach, describe, expect, it } from 'vitest';
import { setShareLinkHosts, type Space } from '@tabla/shared-schema';
import { startShareBridge } from '../../src/sync/share-bridge';
import { spaceFields } from '../../src/storage/fields';
import { namedSpace, rpc, u, type World } from './harness';
import { flush, withCompanion } from './phase2-helpers';
import { FakeSyncServer, SERVER, SERVER_TOKEN, connect, createSpace, device, sync, syncNow, syncView, titles } from './phase3-helpers';

// Review round 1 of Phase 3: one test per defect the reviewers reproduced.
const OTHER = 'https://second.example.org';
const PASS = 'correct horse battery staple';
async function turnOn(w: World, passphrase = PASS): Promise<string> {
  const { recoveryKey, saltB64 } = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase });
  await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, recoveryKey, saltB64 });
  await w.fx.settle(); await w.fx.advance(100); await w.fx.settle();
  return recoveryKey;
}
afterEach(() => { setShareLinkHosts([]); });

describe('changing where a library syncs', () => {
  it('a server used earlier stays a share host: its links never give their key to the next server', async () => {
    const [first, second] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const w = await device(first);
    second.attach(w);
    await connect(w, OTHER);
    await namedSpace(w, 'Old links', [`${SERVER}/s/test#k=MARKERKEY99`, u('plain')]);
    await sync(w);
    expect(second.pushes().length).toBeGreaterThan(0);
    expect(second.requests.map((r) => r.raw).join('\n')).not.toContain('MARKERKEY99');
    // And after a restart, when only what is saved is known.
    setShareLinkHosts([]);
    w.fx.killWorker();
    const { startWorker } = await import('./harness');
    const engine = await startWorker(w.fx, w.db);
    const win = await w.fx.userOpenWindow([`${SERVER}/s/again#k=MARKERKEY99`]);
    await w.fx.advance(4_000);
    expect((await engine.lib.tabsOf(engine.bindings.get(win)!.spaceId)).map((t) => t.url)).toEqual([`${SERVER}/s/again`]);
  });

  it('everything is owed to a server that is new to this profile, and its quarantine starts empty', async () => {
    const [first, second] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const w = await device(first);
    const id = await createSpace(w, 'Already synced');
    await sync(w);
    expect(first.stored(id)).toBeDefined();
    second.attach(w);
    await connect(w, OTHER);
    await syncNow(w);
    expect(second.stored(id)).toBeDefined();
    // The same server with another token is another account: owed again as well.
    first.rows.clear(); first.seq = 0;
    await connect(w, SERVER);
    expect(first.stored(id)).toBeDefined();
  });

  it('share links belong to the server that made them: another server neither lists nor "revokes" them', async () => {
    const [first, second] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const w = await device(first);
    const made = await rpc<any>(w.engine, { type: 'CREATE_SHARE', spaceId: await createSpace(w, 'Alpha'), expiresInDays: 7 });
    second.attach(w);
    second.offline = true;
    await connect(w, OTHER);
    expect(await rpc<any[]>(w.engine, { type: 'LIST_SHARES' })).toEqual([]);
    second.offline = false;
    await expect(rpc(w.engine, { type: 'REVOKE_SHARE', token: made.token })).rejects.toThrow(/sync\.example\.com/);
    expect(first.shares.get(made.token)!.revokedAt).toBeUndefined();
    // Back on the first server the link is listed again and can be turned off.
    await connect(w, SERVER);
    expect((await rpc<any[]>(w.engine, { type: 'LIST_SHARES' })).map((s) => s.token)).toEqual([made.token]);
    await rpc(w.engine, { type: 'REVOKE_SHARE', token: made.token });
    expect(first.shares.get(made.token)!.revokedAt).toBeDefined();
  });

  it('a link made in another profile is listed without a made-up tab count', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    server.shares.set('elsewhere', { shareId: 'sh_x', ciphertext: {}, createdAt: server.now, expiresAt: null });
    expect((await rpc<any[]>(w.engine, { type: 'LIST_SHARES' }))[0]).toMatchObject({ token: 'elsewhere', tabCount: null });
  });

  it('disconnecting a self-hosted server takes its share pages out of trust and unregisters the page script', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    expect(w.fx.shareBridgeMatches).toEqual([`${SERVER}/s/*`]);
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null });
    expect(w.fx.shareBridgeMatches).toEqual([]);
    const answers = await w.fx.ev.message.emitWithResponse({ type: 'IMPORT_SHARE', bundle: { schemaVersion: 1, shareId: 'x', title: 'T', createdAt: 1, spaces: [] } }, { id: w.fx.extId, origin: SERVER, url: `${SERVER}/s/tok` });
    expect(answers[0]).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('a merge that was waiting when the server was disconnected is dropped, cursor and all', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    await createSpace(a, 'From A');
    await sync(a);
    const cursors = JSON.stringify(await b.engine.lib.getMeta('syncCursors'));
    const original = b.engine.applyRemoteDelta.bind(b.engine);
    let paused = false;
    b.engine.applyRemoteDelta = async (items, opts) => {
      if (!paused && opts?.syncBackendKey === 'server') { paused = true; await rpc(b.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null }); }
      return original(items, opts);
    };
    await rpc(b.engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await b.fx.settle();
    expect(paused).toBe(true);
    expect(await titles(b)).toEqual([]);
    expect(JSON.stringify(await b.engine.lib.getMeta('syncCursors'))).toBe(cursors);
  });
});

describe('retries and refusals', () => {
  it('a single item the proxy refuses as too large stops the cycle: nothing that might depend on it goes out after it', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    await w.engine.lib.commit((x) => { for (const n of [1, 2, 3]) x.create('spaces', { ...spaceFields(w.fx.clock.t + n, { title: `S${n}` }), description: `${n}`.padEnd(600_000, 'x') }); }, { origin: 'user' });
    server.fail = { status: 413, times: 2 }; // the pull passes (it is asked first), then the first push is refused
    const realHandle = server.handle.bind(server);
    server.fail = undefined;
    let refused = 0;
    server.handle = async (url, init) => { if (url.endsWith('/api/v1/sync/push') && refused === 0) { refused += 1; server.requests.push({ method: 'POST', path: '/api/v1/sync/push', body: JSON.parse(String(init!.body)), raw: String(init!.body), auth: undefined }); return new Response('{}', { status: 413 }); } return realHandle(url, init); };
    await rpc(w.engine, { type: 'SYNC_NOW' });
    expect(server.pushes().length).toBe(1);
    expect(server.rows.size).toBe(0);
    expect(await syncView(w)).toMatchObject({ server: { blocked: 1 } });
    await w.fx.advance(2_100); await w.fx.settle();
    expect(server.rows.size).toBe(2); // the next pass sends the rest
  });

  it('an edit made while waiting out Retry-After does not cancel the retry', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    server.fail = { status: 429, retryAfter: '30', times: 1 };
    const first = await createSpace(w, 'First');
    await sync(w);
    const second = await createSpace(w, 'Second');
    await sync(w); // inside the wait: nothing may be sent yet
    expect(server.stored(first)).toBeUndefined();
    await w.fx.advance(31_000); await w.fx.settle();
    expect(server.stored(first)).toBeDefined();
    expect(server.stored(second)).toBeDefined();
  });

  it('a rejected token is not tried again by a later edit or the alarm, only when the person acts', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    server.fail = { status: 401 };
    await createSpace(w, 'One');
    await sync(w);
    const n = server.requests.length;
    await createSpace(w, 'Two');
    await sync(w);
    await w.fx.advance(6 * 60_000); await w.fx.settle();
    expect(server.requests.length).toBe(n);
    server.fail = undefined;
    await syncNow(w);
    expect(await syncView(w)).toMatchObject({ server: { state: 'connected' } });
  });
});

describe('encryption across devices and destinations', () => {
  it('a passphrase with spaces at its ends unlocks a second device exactly as typed', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'Secret');
    await turnOn(a, '  spaced out passphrase  ');
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: '  spaced out passphrase  ' });
    await b.fx.settle();
    expect(await titles(b)).toEqual(['Secret']);
  });

  it('a salt left from an earlier setup does not stop the passphrase of another library from unlocking it', async () => {
    const [mine, theirs] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const a = await device(mine);
    await turnOn(a);
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.settle();
    const c = await device(theirs, { connect: false });
    await connect(c, OTHER);
    await createSpace(c, 'Their space');
    await turnOn(c, 'second library passphrase!');
    theirs.attach(a);
    await connect(a, OTHER);
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'locked' } });
    await rpc(a.engine, { type: 'SYNC_UNLOCK_E2E', secret: 'second library passphrase!' });
    await a.fx.settle();
    expect(await titles(a)).toContain('Their space');
  });

  it('a lock belongs to the server that caused it: disconnecting it lets another server sync, with local data intact', async () => {
    const [encrypted, plain] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const owner = await device(encrypted);
    await createSpace(owner, 'Encrypted elsewhere');
    await turnOn(owner);
    const w = await device(encrypted);
    expect(await syncView(w)).toMatchObject({ e2e: { state: 'locked' } });
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null });
    expect(await syncView(w)).toMatchObject({ e2e: { state: 'off' } });
    plain.attach(w);
    await connect(w, OTHER);
    const id = await createSpace(w, 'Mine');
    await sync(w);
    expect(plain.stored(id)).toMatchObject({ encrypted: false });
    expect(await syncView(w)).toMatchObject({ e2e: { state: 'off' }, server: { state: 'connected' } });
  });

  it('switching encryption on is not reported finished while an item is still on the server in readable form', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    // Fits a request when readable; as ciphertext (a third larger) it does not.
    const big = (await w.engine.lib.commit((x) => x.create('spaces', { ...spaceFields(w.fx.clock.t, { title: 'Big' }), description: 'd'.repeat(810_000) }).id, { origin: 'user' })).result;
    await sync(w);
    expect(server.stored(big)).toMatchObject({ encrypted: false });
    await turnOn(w);
    await syncNow(w);
    const view = await syncView(w);
    expect(server.stored(big).encrypted).toBe(false);
    expect(view.e2e.state).toBe('migrating');
    expect(view.e2e.error).toMatch(/1 item .*could not be sent/);
    expect(view.server.blocked).toBe(1);
  });

  it('one device turning encryption off does not start a tug of war with a device that still has it on', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Shared');
    await turnOn(a);
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle();
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    const forms: boolean[] = [];
    for (const w of [a, b, a, b, a]) { await syncNow(w); forms.push(server.stored(id).encrypted); }
    // A's switch makes its rows readable once; B, which still has encryption on, encrypts them
    // again; A, no longer switching, leaves them be. It settles there instead of going back and forth.
    expect(forms).toEqual([false, true, true, true, true]);
    const sent = server.pushes().length;
    await syncNow(b); await syncNow(a);
    expect(server.pushes().length).toBe(sent);
  });
});

describe('a restored backup reaches every destination', () => {
  it('an older field merged in by a restore is sent to the server and to the Mac app, though the entity\'s clock did not move', async () => {
    const server = new FakeSyncServer();
    const w = await withCompanion();
    server.attach(w);
    await connect(w);
    const id = await createSpace(w, 'Restored into');
    await sync(w);
    await flush(w);
    const { json } = await rpc<{ json: string }>(w.engine, { type: 'EXPORT_BACKUP', download: false });
    const file = JSON.parse(json);
    const space = file.spaces.find((s: Space) => s.id === id);
    space.description = 'Restored note';
    space.fieldHlcs.description = '1700000000000:0000:olderdev';
    const clock = (await w.engine.lib.get('spaces', id))!.hlc;
    const deltas = () => w.companion.of('library.delta').flatMap((m) => m.payload.items).filter((i: any) => i.entityId === id);
    const before = deltas().length;
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    await sync(w);
    await w.fx.advance(600);
    await flush(w);
    expect(await w.engine.lib.get('spaces', id)).toMatchObject({ description: 'Restored note', hlc: clock });
    expect(server.stored(id).payload.description).toBe('Restored note');
    expect(deltas().slice(before).map((i: any) => i.payload.description)).toContain('Restored note');
  });
});

describe('the share page must be clicked', () => {
  function page() {
    const posted: any[] = [];
    let onMessage: (e: { source: unknown; origin: string; data: unknown }) => void = () => undefined;
    let onClick: (e: { isTrusted: boolean; target: unknown }) => void = () => undefined;
    const button = { closest: (sel: string) => (sel === '[data-tabla-import]' ? button : null) };
    const win = {
      location: { origin: SERVER, pathname: '/s/tok1' },
      addEventListener: (_t: 'message', fn: typeof onMessage) => { onMessage = fn; },
      postMessage: (m: unknown) => { posted.push(m); },
      document: { addEventListener: (_t: 'click', fn: typeof onClick) => { onClick = fn; } },
    };
    return { win, posted, button, message: (data: unknown) => onMessage({ source: win, origin: SERVER, data }), click: (isTrusted: boolean, target: unknown = button) => onClick({ isTrusted, target }) };
  }
  const bundle = { schemaVersion: 1, shareId: 'sh', title: 'T', createdAt: 1, spaces: [{ title: 'T', color: 'blue', tabs: [{ title: 'One', url: u('one') }] }] };

  it('a message alone imports nothing: it takes a real click on the page\'s import button, once per import', async () => {
    const sent: unknown[] = [];
    let now = 1_000;
    const p = page();
    startShareBridge(p.win, async (m) => { sent.push(m); return { ok: true, data: { title: 'T', tabCount: 1, skipped: 0 } }; }, () => now);
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle });
    p.click(false); // a click made by script
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle });
    p.click(true, { closest: () => null }); // a real click somewhere else on the page
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
    expect(p.posted.filter((m) => m.type === 'TABLA_IMPORT_RESULT').every((m) => m.ok === false)).toBe(true);
    p.click(true);
    now += 200;
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle });
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle }); // the same click does not import twice
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    p.click(true);
    now += 10_000; // long after the click
    p.message({ type: 'TABLA_IMPORT_SHARE', bundle });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
  });
});
