import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setShareLinkHosts } from '@tabla/shared-schema';
import { SyncSettingsView, type SyncSettingsProps } from '../../src/ui/phase3/views';
import { spaceFields } from '../../src/storage/fields';
import { rpc, startWorker, type World } from './harness';
import { flush, withCompanion } from './phase2-helpers';
import { DRIVE_CLIENT, FakeDrive, FakeSyncServer, REDIRECT, SERVER, connect, connectDrive, createSpace, device, landed, sync, syncNow, syncView, titles } from './phase3-helpers';

// Review round 2 of Phase 3: one test per defect the reviewers reproduced.
const OTHER = 'https://second.example.org';
const PASS = 'correct horse battery staple';
async function turnOn(w: World, passphrase = PASS): Promise<void> {
  const prepared = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase });
  await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, ...prepared });
  await w.fx.settle(); await w.fx.advance(100); await w.fx.settle();
}
const driveText = (drive: FakeDrive) => [...drive.files.values()].map((f) => f.content).join('\n');
afterEach(() => { setShareLinkHosts([]); });

describe('cold start', () => {
  it('the saved share hosts are known before the first snapshot goes to the Mac app or a backup is written', async () => {
    const w = await withCompanion();
    const server = new FakeSyncServer();
    server.attach(w);
    await connect(w);
    const id = await createSpace(w, 'Notes');
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { description: `see ${SERVER}/s/tok#k=COLDSTARTKEY` } });
    await flush(w);
    // The stored description still has its key only if redaction at this point missed it; what matters is what leaves.
    w.companion.received.length = 0;
    w.fx.killWorker();
    setShareLinkHosts([]); // a new service worker knows only the built-in host
    const engine = await startWorker(w.fx, w.db);
    await w.fx.settle();
    await engine.integrations.bridge.idle();
    await w.fx.settle();
    expect(w.companion.of('library.syncSnapshot').length).toBeGreaterThan(0);
    expect(JSON.stringify(w.companion.received)).not.toContain('COLDSTARTKEY');
    expect(JSON.stringify(w.fx.downloadsLog.map((d) => d.body))).not.toContain('COLDSTARTKEY');
  });
});

describe('two destinations at once', () => {
  it('a pull from the server and one from Drive at the same moment each keep their own cursor', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const [a, b] = [await device(server), await device(server)];
    await connectDrive(a, drive);
    await connectDrive(b, drive);
    await createSpace(b, 'From B');
    await syncNow(b);
    await syncNow(a);
    const cursors = await a.engine.lib.getMeta<any>('syncCursors');
    expect(Object.values<any>(cursors.server[SERVER])[0].cursor).toBe(`${server.seq}@${server.storeId}`);
    expect(JSON.parse(Object.values<any>(cursors.gdrive.appDataFolder)[0].cursor)[b.engine.lib.deviceId].line).toBeGreaterThan(0);
  });

  it('a lock caused by one destination stops the other, even a cycle that was already under way', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const a = await device(server);
    await connectDrive(a, drive);
    const b = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(b, drive);
    await createSpace(b, 'Encrypted on Drive');
    await turnOn(b);
    const pending = await createSpace(a, 'Not yet sent');
    // The server answers its pull slowly: Drive has locked sync by the time it does.
    server.onPull = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
    await rpc(a.engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await a.fx.settle();
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'locked' } });
    expect(server.stored(pending)).toBeUndefined();
  });
});

describe('encryption: unlocking, crashes and devices that disagree', () => {
  it('unlocking a device that had synced readable data rewrites it everywhere, Drive files included', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const b = await device(server);
    await connectDrive(b, drive);
    await createSpace(b, 'Private Space On B');
    await syncNow(b);
    expect(driveText(drive)).toContain('Private Space On B');
    const a = await device(server);
    await turnOn(a);
    await syncNow(b);
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'locked' } });
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await syncNow(b);
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'on' } });
    expect(driveText(drive)).not.toContain('Private Space On B');
    expect([...server.rows.values()].every((r) => r.item.encrypted)).toBe(true);
  });

  it('the key, the mode and the work still to do are saved together: a worker that dies cannot leave the mode on with nothing to resume', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const id = await createSpace(w, 'Readable so far');
    await sync(w);
    const prepared = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase: PASS });
    // The worker dies on any separate write of the migration record after the mode was saved.
    const real = w.engine.lib.setMeta.bind(w.engine.lib);
    server.offline = true;
    w.engine.lib.setMeta = async (key, value) => { if (key === 'e2eMigration') throw new Error('worker killed'); return real(key, value); };
    await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, ...prepared }).catch(() => undefined);
    w.fx.killWorker();
    server.offline = false;
    const engine = await startWorker(w.fx, w.db);
    engine.sync.pbkdf2Iterations = 1_000;
    await w.fx.advance(2_100); await w.fx.settle();
    await rpc(engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await w.fx.settle();
    const state = (await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync.e2e.state;
    // Either the switch never happened, or it is on and the server row is ciphertext. Never "on" over readable data.
    expect([state, server.stored(id).encrypted]).not.toEqual(['on', false]);
    if (state !== 'off') expect(server.stored(id).encrypted).toBe(true);
  });

  it('with the stored key gone and nothing new to pull, a wrong passphrase is still refused', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    await createSpace(w, 'Secret');
    await turnOn(w);
    await syncNow(w);
    await w.engine.lib.db.delete('meta', 'e2eKey');
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    engine.sync.pbkdf2Iterations = 1_000;
    await w.fx.settle();
    expect((await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync.e2e.state).toBe('locked');
    await expect(rpc(engine, { type: 'SYNC_UNLOCK_E2E', secret: 'definitely the wrong one' })).rejects.toThrow(/does not unlock/);
    expect((await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync.e2e.state).toBe('locked');
    await rpc(engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    expect((await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync.e2e.state).not.toBe('locked');
  });

  it('a device with encryption on never leaves readable data on the server, whatever another device does, and the other device is told', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'First');
    await turnOn(a);
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b);
    const id = await createSpace(b, 'Written on B');
    await syncNow(b); await syncNow(a);
    await rpc(a.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { color: 'red' } }); // A, with encryption off, republishes B's Space
    await syncNow(a); await syncNow(b);
    expect(server.stored(id)).toMatchObject({ encrypted: true });
    expect([...server.rows.values()].every((r) => r.item.encrypted)).toBe(true);
    // It settles: no endless rewriting between the two.
    await syncNow(a); await syncNow(b);
    const sent = server.pushes().length;
    await syncNow(a); await syncNow(b); await syncNow(a);
    expect(server.pushes().length).toBe(sent);
    expect((await syncView(a)).e2e).toMatchObject({ state: 'off', error: expect.stringMatching(/another device still has encryption on/i) });
    expect((await syncView(b)).e2e.state).toBe('on');
  });

  it('readable rows left on a server from before encryption are encrypted when it is reconnected', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const id = await createSpace(w, 'Left behind');
    await sync(w);
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null });
    await turnOn(w);
    await connect(w);
    await syncNow(w);
    expect(server.stored(id)).toMatchObject({ encrypted: true });
  });
});

describe('destinations that change or misbehave', () => {
  it('another Google client ID without disconnecting first is another destination: everything is owed to it', async () => {
    const [first, second] = [new FakeDrive(), new FakeDrive()];
    const w = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(w, first);
    await createSpace(w, 'Mine');
    await sync(w);
    w.fx.fetchHandler = undefined;
    second.attach(w);
    w.fx.authFlow = (url) => landed('drive-token-1', url);
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: `other-${DRIVE_CLIENT}` });
    await w.fx.settle();
    await rpc(w.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    expect(driveText(second)).toContain('Mine');
    expect(REDIRECT).toContain('chromiumapp');
  });

  it('a "too large" answer that arrives from the old server after the switch sets nothing aside for the new one', async () => {
    const [first, second] = [new FakeSyncServer(), new FakeSyncServer(OTHER)];
    const w = await device(first);
    second.attach(w);
    w.fx.grantedOrigins.add(`${OTHER}/*`);
    const id = await createSpace(w, 'In flight');
    let switching: Promise<unknown> | undefined;
    const realHandle = first.handle.bind(first);
    first.handle = async (url, init) => {
      if (url.endsWith('/api/v1/sync/push') && !switching) {
        switching = rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: OTHER, token: 'synthetic-sync-token' });
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
        return new Response('{}', { status: 413 });
      }
      return realHandle(url, init);
    };
    await sync(w);
    await switching;
    await w.fx.settle();
    await syncNow(w);
    expect(await syncView(w)).toMatchObject({ server: { blocked: 0, state: 'connected' } });
    expect(second.stored(id)).toBeDefined();
  });

  it('an answer that does not account for every item acknowledges none of them', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const id = await createSpace(w, 'Dropped by a broken server');
    const realHandle = server.handle.bind(server);
    let lied = false;
    server.handle = async (url, init) => { if (url.endsWith('/api/v1/sync/push') && !lied) { lied = true; return Response.json({ accepted: 0, serverCursor: '0', rejected: [], conflicts: [] }); } return realHandle(url, init); };
    await sync(w);
    expect((await w.engine.lib.get('spaces', id))!.pushedHlcByBackend?.server).toBeUndefined();
    await w.fx.advance(2_500); await w.fx.settle();
    await syncNow(w);
    expect(server.stored(id)).toBeDefined();
  });

  it('a proxy that refuses several items together gets them one at a time until the one at fault is found', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    await w.engine.lib.commit((x) => { for (const n of [1, 2, 3]) x.create('spaces', spaceFields(w.fx.clock.t + n, { title: `Small ${n}` })); }, { origin: 'user' });
    const realHandle = server.handle.bind(server);
    server.handle = async (url, init) => (url.endsWith('/api/v1/sync/push') && JSON.parse(String(init!.body)).items.length > 1 ? new Response('{}', { status: 413 }) : realHandle(url, init));
    for (let i = 0; i < 6; i++) { await rpc(w.engine, { type: 'SYNC_NOW' }).catch(() => undefined); await w.fx.settle(); }
    expect((await titles(w)).filter((t) => t.startsWith('Small')).length).toBe(3);
    expect([...server.rows.values()].filter((r) => r.item.entityType === 'space').length).toBe(3);
  });
});

describe('Settings shows what the engine knows', () => {
  const base: SyncSettingsProps = {
    server: { url: SERVER, tokenSaved: false, state: 'unset', blocked: 0 },
    drive: { clientId: DRIVE_CLIENT, redirectUri: REDIRECT, state: 'connected', blocked: 0 },
    folder: { mode: 'off', companionRunning: false }, e2e: { state: 'off' }, shares: [],
  };
  const html = (props: Partial<SyncSettingsProps>) => renderToStaticMarkup(createElement(SyncSettingsView, { ...base, ...props }));

  it('a switch held up by items set aside says so, shows no finished bar, and does not claim the server sees only ciphertext', () => {
    const out = html({ drive: { ...base.drive, blocked: 1 }, e2e: { state: 'migrating', encrypting: true, migration: { done: 1, total: 2 }, error: '1 item could not be sent in its new form' } });
    expect(out).toContain('could not be sent');
    expect(out).not.toContain('The server sees only ciphertext');
    expect(out).toContain('Retry blocked items');
  });

  it('Google Drive shows its own set-aside items and a way to retry them', () => {
    const out = html({ drive: { ...base.drive, blocked: 2 } });
    expect(out).toContain('2 items could not sync');
    expect(out).toContain('Retry blocked items');
    expect(html({})).not.toContain('Retry blocked items');
  });

  it('a switch back to readable is not called encrypting', () => {
    const out = html({ e2e: { state: 'migrating', encrypting: false, migration: { done: 1, total: 4 } } });
    expect(out).not.toContain('Encrypting');
    expect(out).toContain('Sending 1 of 4 items again in readable form');
  });
});
