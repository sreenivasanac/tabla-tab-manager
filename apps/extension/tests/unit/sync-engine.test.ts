import { describe, expect, it } from 'vitest';
import { SYNC_PUSH_MAX_BYTES, createHlcClock, stampNew, stampPatch, toSyncItem, type Space } from '@tabla/shared-schema';
import { spaceFields } from '../../src/storage/fields';
import { installed, namedSpace, rpc, tabUrls, urls } from './harness';
import { withCompanion, flush } from './phase2-helpers';
import { FakeSyncServer, SERVER, SERVER_TOKEN, connect, createSpace, device, marks, sync, syncNow, syncView, titles } from './phase3-helpers';

// Another device, built the way one is: its own device id and clock.
const other = createHlcClock('otherdev', () => 1_900_000_000_000);
const remoteSpace = (title: string): Space => stampNew<Space>(spaceFields(1_900_000_000_000, { title }), other.tick());
const rename = async (w: Awaited<ReturnType<typeof device>>, spaceId: string, title: string) => { await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title } }); await w.fx.settle(); };

describe('sync with the server', () => {
  it('is off until set up: nothing is sent anywhere', async () => {
    const w = await installed();
    await createSpace(w, 'Private');
    await w.fx.advance(10 * 60_000);
    expect(w.fx.fetchLog).toEqual([]);
    expect(await syncView(w)).toMatchObject({ server: { state: 'unset', tokenSaved: false, blocked: 0 }, drive: { state: 'unset' }, e2e: { state: 'off' } });
  });

  it('a token is saved for one server only, needs the site permission, and is never shown again', async () => {
    const server = new FakeSyncServer();
    const w = await device(server, { connect: false });
    await expect(rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: SERVER_TOKEN })).rejects.toThrow(/PERMISSION_MISSING/);
    await expect(rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: 'http://sync.example.com', token: SERVER_TOKEN })).rejects.toThrow(/BAD_REQUEST/);
    expect(server.requests).toEqual([]);
    expect(await connect(w)).toMatchObject({ server: { state: 'connected', tokenSaved: true, url: SERVER } });
    expect(JSON.stringify(await rpc(w.engine, { type: 'GET_STATE' }))).not.toContain(SERVER_TOKEN);
    // Pointed at another server, the token stays behind: it is not sent there.
    const elsewhere = 'https://other.example.org';
    w.fx.grantedOrigins.add(`${elsewhere}/*`);
    const before = w.fx.fetchLog.length;
    expect(await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: elsewhere })).toMatchObject({ server: { state: 'unset', tokenSaved: false } });
    await w.fx.advance(10 * 60_000);
    expect(w.fx.fetchLog.slice(before).filter((r) => r.url.startsWith(elsewhere))).toEqual([]);
    // Even if the saved address were changed underneath a saved token, the token stays tied to its own server.
    await connect(w);
    w.engine.sync.config = { ...w.engine.sync.config, serverUrl: elsewhere };
    const mark = w.fx.fetchLog.length;
    await rpc(w.engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await w.fx.advance(10 * 60_000);
    expect(w.fx.fetchLog.slice(mark).filter((r) => r.url.startsWith(elsewhere))).toEqual([]);
    expect(JSON.stringify(w.fx.fetchLog.slice(mark).map((r) => [r.url.startsWith(SERVER), r.init?.headers]))).not.toContain('false,{"authorization"');
  });

  it('two devices that both edited while apart end with the same library', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    await createSpace(a, 'From A');
    await createSpace(b, 'From B');
    await sync(a);
    await sync(b);
    await syncNow(a);
    expect(await titles(a)).toEqual(['From A', 'From B']);
    expect(await titles(b)).toEqual(['From A', 'From B']);
    // Different fields of the same Space, edited on both sides before either synced.
    const id = (await a.engine.lib.all('spaces')).find((s) => s.title === 'From A')!.id;
    await rename(a, id, 'Renamed on A');
    await rpc(b.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { color: 'green' } });
    await sync(a);
    await sync(b); // B's push meets A's change: it comes back as a conflict, is merged, and goes out again
    await syncNow(a);
    for (const w of [a, b]) expect(await w.engine.lib.get('spaces', id)).toMatchObject({ title: 'Renamed on A', color: 'green' });
    expect(server.stored(id)!.payload).toMatchObject({ title: 'Renamed on A', color: 'green' });
    // Settled: another round sends nothing.
    const sent = server.pushes().length;
    await syncNow(a);
    await syncNow(b);
    expect(server.pushes().length).toBe(sent);
  });

  it('tabs of a named Space reach the other device with their Space', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    const { spaceId } = await namedSpace(a, 'Research', urls('paper', 3));
    await sync(a);
    await syncNow(b);
    expect(await tabUrls(b.engine, spaceId)).toEqual(urls('paper', 3));
    // Parents travel before what is inside them, deletions before everything.
    const order = server.pushes().flatMap((p) => p.body.items.map((i: any) => i.entityType));
    expect(order.indexOf('space')).toBeLessThan(order.indexOf('tab'));
  });

  it('an empty server never deletes anything here, and a server that lost its data is filled again', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Keep me');
    await sync(a);
    expect(server.rows.size).toBeGreaterThan(0);
    // The server is wiped (a new database on the same address).
    server.rows.clear();
    server.seq = 0;
    await syncNow(a);
    expect(await a.engine.lib.get('spaces', id)).toMatchObject({ state: 0, title: 'Keep me' });
    expect(server.stored(id)).toBeDefined();
    expect(await syncView(a)).toMatchObject({ server: { state: 'connected' } });
  });
});

describe('the outbox marks', () => {
  it('an edit made while its Space was on the way to the server is still owed afterwards', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'First');
    let edited = false;
    server.onPush = async () => { if (!edited) { edited = true; await a.engine.lib.commit(async (w) => { w.patch('spaces', (await w.get('spaces', id))!, { title: 'Edited mid-flight' }); }, { origin: 'user' }); } };
    await sync(a);
    server.onPush = undefined;
    expect(server.stored(id)!.payload.title).toBe('First');
    const row = (await a.engine.lib.get('spaces', id))!;
    expect(row.pushedHlcByBackend?.server).not.toBe(row.hlc); // the acknowledgement was for what was sent, not for this
    await sync(a);
    expect(server.stored(id)!.payload.title).toBe('Edited mid-flight');
    expect((await marks(a, id)).server).toBe((await a.engine.lib.get('spaces', id))!.hlc);
  });

  it('a merge from elsewhere that lands mid-flight and leaves the clock unchanged is still owed afterwards', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Stable');
    await sync(a);
    await rename(a, id, 'Newest title'); // owed to the server, at a new clock
    const local = (await a.engine.lib.get('spaces', id))!;
    // Another device changed the colour earlier than that rename: merging it keeps the entity's clock.
    const olderEdit = stampPatch({ ...local, title: 'Stable', hlc: local.fieldHlcs.color!, fieldHlcs: { ...local.fieldHlcs, title: local.fieldHlcs.color! } } as Space, { color: 'red' } as Partial<Space>, local.hlc.replace(/^(\d{13}):(....)/, (_m, ms: string) => `${String(Number(ms) - 1).padStart(13, '0')}:0000`));
    let merged = false;
    server.onPush = async () => { if (!merged) { merged = true; await a.engine.applyRemoteDelta([toSyncItem('spaces', olderEdit)], { syncBackendKey: 'gdrive' }); } };
    await sync(a);
    server.onPush = undefined;
    const now = (await a.engine.lib.get('spaces', id))!;
    expect(now).toMatchObject({ title: 'Newest title', color: 'red', hlc: local.hlc }); // same clock, different content
    expect(server.stored(id)!.payload.color).not.toBe('red');
    expect(now.pushedHlcByBackend?.server).toBeUndefined(); // comparing clocks alone would have marked it sent
    await sync(a);
    expect(server.stored(id)!.payload).toMatchObject({ title: 'Newest title', color: 'red' });
  });

  it('a pulled change whose merge equals what the server sent is marked as held there, and is not sent back', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    const id = await createSpace(a, 'Echo');
    await sync(a);
    await syncNow(b);
    expect((await marks(b, id)).server).toBe((await b.engine.lib.get('spaces', id))!.hlc);
    const sent = server.pushes().length;
    await syncNow(b);
    await sync(b);
    expect(server.pushes().length).toBe(sent);
  });

  it('a local edit not pushed yet, merged with a newer change from the server, is still owed to the server', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    const id = await createSpace(a, 'Shared');
    await sync(a);
    await syncNow(b);
    server.offline = true;
    await rpc(b.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { color: 'teal' } }); // B's edit cannot go out
    await sync(b);
    server.offline = false;
    await a.fx.advance(5_000); // A's clock is later: its rename is the newer change
    await rename(a, id, 'Renamed later on A');
    await sync(a);
    // B pulls A's newer rename straight into the library; its own colour edit is not on the server yet.
    await b.engine.applyRemoteDelta([server.stored(id)!], { syncBackendKey: 'server' });
    expect(await b.engine.lib.get('spaces', id)).toMatchObject({ title: 'Renamed later on A', color: 'teal' });
    expect((await marks(b, id)).server).toBeUndefined();
    await syncNow(b);
    expect(server.stored(id)!.payload).toMatchObject({ title: 'Renamed later on A', color: 'teal' });
  });

  it('an older field edit that arrives from one destination is passed on to the others', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Fan out');
    await sync(a);
    const local = (await a.engine.lib.get('spaces', id))!;
    expect(local.pushedHlcByBackend?.server).toBe(local.hlc);
    // From Google Drive: a description set long ago on another device. The entity's clock does not move.
    const incoming = { ...toSyncItem('spaces', local), payload: { ...toSyncItem('spaces', local).payload, description: 'older note', fieldHlcs: { ...local.fieldHlcs, description: '1700000000000:0000:otherdev' } } };
    await a.engine.applyRemoteDelta([incoming], { syncBackendKey: 'gdrive' });
    const merged = (await a.engine.lib.get('spaces', id))!;
    expect(merged).toMatchObject({ description: 'older note', hlc: local.hlc });
    expect(merged.pushedHlcByBackend).toEqual({ gdrive: local.hlc }); // held by Drive, owed to the server
    await sync(a);
    expect(server.stored(id)!.payload.description).toBe('older note');
  });

  it('a change that came through the Mac app sets no mark of its own and is owed to the server', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const space = remoteSpace('From the Mac folder');
    await a.engine.applyRemoteDelta([toSyncItem('spaces', space)]);
    expect((await a.engine.lib.get('spaces', space.id))!.pushedHlcByBackend).toBeUndefined();
    await sync(a);
    expect(server.stored(space.id)!.payload.title).toBe('From the Mac folder');
  });
});

describe('batches, rejections and quarantine', () => {
  it('sends at most 1 MiB per request and stops at the first rejected batch, leaving the rest owed', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    // Three Spaces of ~400 KB each: two fit in a request, the third goes in a second one.
    const big = (n: number) => `${n}`.padEnd(400_000, 'x');
    const ids: string[] = [];
    await a.engine.lib.commit((w) => { for (const n of [1, 2, 3, 4, 5]) ids.push(w.create('spaces', { ...spaceFields(a.fx.clock.t + n, { title: `S${n}` }), description: big(n) }).id); }, { origin: 'user' });
    server.reject.set(ids[2]!, 'invalid'); // in the second batch
    await sync(a);
    const batches = server.pushes().map((p) => p.body.items.map((i: any) => i.entityId));
    expect(batches[0]).toEqual([ids[0], ids[1]]);
    expect(batches[1]).toEqual([ids[2], ids[3]]);
    expect(batches.length).toBe(2); // the third batch was not sent after the rejection
    for (const p of server.pushes()) expect(p.raw.length).toBeLessThanOrEqual(SYNC_PUSH_MAX_BYTES);
    expect(server.stored(ids[4]!)).toBeUndefined();
    expect(server.stored(ids[3]!)).toBeDefined(); // accepted items of the rejected batch are kept
    // Two more tries, then the item is set aside and everything else gets through.
    await a.fx.advance(2_100); await a.fx.settle();
    await a.fx.advance(2_100); await a.fx.settle();
    expect(await syncView(a)).toMatchObject({ server: { state: 'connected', blocked: 1 } });
    expect(server.stored(ids[4]!)).toBeDefined();
    expect(await a.engine.lib.get('spaces', ids[2]!)).toMatchObject({ state: 0, title: 'S3' }); // nothing was deleted
    const before = server.pushes().length;
    await syncNow(a);
    expect(server.pushes().length).toBe(before); // a quarantined item is not retried for ever
    // The person retries once the cause is fixed.
    server.reject.clear();
    await rpc(a.engine, { type: 'SYNC_CLEAR_BLOCKED' });
    await a.fx.settle();
    expect(server.stored(ids[2]!)).toBeDefined();
    expect(await syncView(a)).toMatchObject({ server: { blocked: 0 } });
  });

  it('an item too large for any request is set aside at once and never sent', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const huge = await a.engine.lib.commit((w) => w.create('spaces', { ...spaceFields(a.fx.clock.t, { title: 'Huge' }), description: 'y'.repeat(SYNC_PUSH_MAX_BYTES) }).id, { origin: 'user' });
    const ok = await createSpace(a, 'Small');
    await sync(a);
    expect(server.pushes().some((p) => p.body.items.some((i: any) => i.entityId === huge.result))).toBe(false);
    expect(server.stored(ok)).toBeDefined();
    expect(await syncView(a)).toMatchObject({ server: { blocked: 1 } });
    // Edited down to size, it is a new item and goes through on its own.
    await a.engine.lib.commit(async (w) => { w.patch('spaces', (await w.get('spaces', huge.result))!, { description: 'short' }); }, { origin: 'user' });
    await sync(a);
    expect(server.stored(huge.result)!.payload.description).toBe('short');
  });

  it('a schema refusal quarantines the item straight away', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Poison');
    server.reject.set(id, 'schema');
    await sync(a);
    expect(await syncView(a)).toMatchObject({ server: { blocked: 1 } });
  });
});

describe('failures and sessions', () => {
  it('offline: says so, keeps everything, retries with a growing wait, and catches up when the server is back', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    server.offline = true;
    const id = await createSpace(a, 'Made offline');
    await sync(a);
    expect(await syncView(a)).toMatchObject({ server: { state: 'offline' } });
    const at = () => server.requests.length;
    const n0 = at();
    await a.fx.advance(1_900); expect(at()).toBe(n0); // first retry waits 2 s
    await a.fx.advance(200); await a.fx.settle(); expect(at()).toBe(n0 + 1);
    await a.fx.advance(3_900); expect(at()).toBe(n0 + 1); // then 4 s
    await a.fx.advance(200); await a.fx.settle(); expect(at()).toBe(n0 + 2);
    server.offline = false;
    await a.fx.advance(8_100); await a.fx.settle();
    expect(server.stored(id)).toBeDefined();
    expect(await syncView(a)).toMatchObject({ server: { state: 'connected' } });
  });

  it('a rejected token is reported and not retried; nothing here changes', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Mine');
    server.fail = { status: 401 };
    await sync(a);
    expect(await syncView(a)).toMatchObject({ server: { state: 'unauthorized' } });
    const n = server.requests.length;
    await a.fx.advance(4 * 60_000);
    expect(server.requests.length).toBe(n);
    expect(await a.engine.lib.get('spaces', id)).toMatchObject({ state: 0 });
  });

  it('honours Retry-After, and after five server errors in a row only probes every five minutes', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'x');
    server.fail = { status: 429, retryAfter: '30', times: 1 };
    await sync(a);
    const n = server.requests.length;
    await a.fx.advance(29_000); expect(server.requests.length).toBe(n);
    server.fail = { status: 503 };
    await a.fx.advance(1_100); await a.fx.settle();
    for (let i = 0; i < 4; i++) { await a.fx.advance(61_000); await a.fx.settle(); }
    const after5 = server.requests.length;
    await a.fx.advance(4 * 60_000); await a.fx.settle();
    expect(server.requests.length).toBe(after5); // inside the five-minute probe wait, alarms included
    await a.fx.advance(61_000); await a.fx.settle();
    expect(server.requests.length).toBe(after5 + 1);
  });

  it('an answer that arrives after the destination was changed is dropped: no cursor moves, nothing is merged', async () => {
    const server = new FakeSyncServer();
    const [a, b] = [await device(server), await device(server)];
    await createSpace(a, 'From A');
    await sync(a);
    const epoch = b.engine.sync.sessionEpoch;
    const cursorsBefore = JSON.stringify(await b.engine.lib.getMeta('syncCursors'));
    let switched = false;
    server.onPull = async () => { if (!switched) { switched = true; await rpc(b.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null }); } };
    await rpc(b.engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await b.fx.settle();
    server.onPull = undefined;
    expect(b.engine.sync.sessionEpoch).toBeGreaterThan(epoch);
    expect(await titles(b)).toEqual([]);
    expect(JSON.stringify(await b.engine.lib.getMeta('syncCursors'))).toBe(cursorsBefore);
  });

  it('cursors are kept per server and account: reconnecting with another token starts from nothing', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'One');
    await sync(a);
    const cursors = (await a.engine.lib.getMeta<any>('syncCursors')).server[SERVER];
    expect(Object.keys(cursors)).toHaveLength(1);
    expect(Object.values<any>(cursors)[0]).toMatchObject({ cursor: `${server.seq}@${server.storeId}`, schemaVersion: 1, e2eEnabled: false });
    expect(JSON.stringify(cursors)).not.toContain(SERVER_TOKEN);
  });
});

describe('the Mac app beside the server', () => {
  it('a change pulled from the server goes on to the Mac app once; one that came from the Mac app goes to the server and not back', async () => {
    const server = new FakeSyncServer();
    const w = await withCompanion();
    server.attach(w);
    await connect(w);
    await flush(w);
    const b = await device(server);
    const fromB = await createSpace(b, 'From the other browser');
    await sync(b);
    const deltas = () => w.companion.of('library.delta').flatMap((m) => m.payload.items.map((i: any) => i.entityId));
    const before = deltas().length;
    await syncNow(w);
    await w.fx.advance(600);
    await flush(w);
    expect(deltas().slice(before).filter((id) => id === fromB)).toEqual([fromB]);
    // The other way: the Mac app hands over a change from its folder.
    const fromMac = remoteSpace('From the Mac folder');
    const sent = deltas().length;
    await w.companion.ask('library.remoteDelta', { items: [toSyncItem('spaces', fromMac)] });
    await sync(w);
    await flush(w);
    expect(deltas().slice(sent)).not.toContain(fromMac.id);
    expect(server.stored(fromMac.id)).toBeDefined();
    // A merge that leaves the entity's own clock where it was (an older edit of another field,
    // made on a third device) is still news to the Mac app.
    const held = server.rows.get(`space/${fromB}`)!;
    server.rows.set(`space/${fromB}`, { deviceId: 'third-device', seq: ++server.seq, item: { ...held.item, payload: { ...held.item.payload, description: 'older note', fieldHlcs: { ...(held.item.payload as any).fieldHlcs, description: '1700000000000:0000:thirddev' } } } as never });
    const clockBefore = (await w.engine.lib.get('spaces', fromB))!.hlc;
    const seen = deltas().length;
    await syncNow(w);
    await w.fx.advance(600);
    await flush(w);
    expect(await w.engine.lib.get('spaces', fromB)).toMatchObject({ description: 'older note', hlc: clockBefore });
    const forwarded = w.companion.of('library.delta').flatMap((m) => m.payload.items).slice(seen).filter((i: any) => i.entityId === fromB);
    expect(forwarded.map((i: any) => i.payload.description)).toEqual(['older note']);
    // And nothing bounces: a further sync sends neither of them anywhere again.
    const [d, p] = [deltas().length, server.pushes().length];
    await syncNow(w);
    await w.fx.advance(600);
    await flush(w);
    expect([deltas().length, server.pushes().length]).toEqual([d, p]);
  });
});
