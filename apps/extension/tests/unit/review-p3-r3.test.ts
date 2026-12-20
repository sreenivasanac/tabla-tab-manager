import { afterEach, describe, expect, it } from 'vitest';
import { setShareLinkHosts, type Space } from '@tabla/shared-schema';
import { spaceFields } from '../../src/storage/fields';
import { rpc, startWorker, type World } from './harness';
import { DRIVE_CLIENT, FakeDrive, FakeSyncServer, SERVER, connect, connectDrive, createSpace, device, landed, sync, syncNow, syncView, titles } from './phase3-helpers';

// Review round 3 of Phase 3: one test per defect the reviewers reproduced.
const PASS = 'correct horse battery staple';
const PASS2 = 'a second and different passphrase';
async function turnOn(w: World, passphrase = PASS): Promise<void> {
  const prepared = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase });
  await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, ...prepared });
  await w.fx.settle(); await w.fx.advance(100); await w.fx.settle();
}
async function unlock(w: World, secret = PASS): Promise<void> {
  await rpc(w.engine, { type: 'SYNC_UNLOCK_E2E', secret });
  await w.fx.settle(); await w.fx.advance(100); await w.fx.settle();
}
const driveText = (drive: FakeDrive) => [...drive.files.values()].map((f) => f.content).join('\n');
const e2e = async (w: World) => (await syncView(w)).e2e;
afterEach(() => { setShareLinkHosts([]); });

describe('encryption, round 3', () => {
  it('a device that had synced under its own key and then unlocks with the library\'s key sends everything again under that key', async () => {
    const server = new FakeSyncServer();
    const b = await device(server);
    await createSpace(b, 'Space B');
    await turnOn(b, PASS2); // its own key: Space B is on the server under it
    await syncNow(b);
    // Another device's item, encrypted with the library's real passphrase, arrives on the same server.
    const elsewhere = new FakeSyncServer();
    const a = await device(elsewhere);
    const fromA = await createSpace(a, 'Space A');
    await turnOn(a, PASS);
    server.rows.set(`space/${fromA}`, { item: elsewhere.stored(fromA), deviceId: 'device-a', seq: ++server.seq });
    await syncNow(b);
    expect((await e2e(b)).state).toBe('locked');
    await unlock(b, PASS);
    await syncNow(b);
    expect((await e2e(b)).state).toBe('on');
    // A third device with the library's passphrase can read everything, B's Space included.
    const c = await device(server);
    await unlock(c, PASS);
    await syncNow(c);
    expect(await titles(c)).toEqual(['Space A', 'Space B']);
  });

  it('disconnecting the last destination in the middle of a switch ends the switch instead of leaving it stuck', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    await createSpace(w, 'One');
    await sync(w);
    server.offline = true;
    await turnOn(w);
    expect((await e2e(w)).state).toBe('migrating');
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: SERVER, token: null });
    expect((await e2e(w)).state).toBe('on');
  });

  it('a lock and the item that proves a key are saved together: a worker that dies there can still be unlocked', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'Secret');
    await turnOn(a);
    const b = await device(server, { connect: false });
    const real = b.engine.lib.setMeta.bind(b.engine.lib);
    b.engine.lib.setMeta = async (key, value) => { if (key === 'e2eSample') throw new Error('worker killed'); return real(key, value); };
    await connect(b).catch(() => undefined);
    b.fx.killWorker();
    const engine = await startWorker(b.fx, b.db);
    engine.sync.pbkdf2Iterations = 1_000;
    await b.fx.advance(2_500); await b.fx.settle();
    await rpc(engine, { type: 'SYNC_NOW' }).catch(() => undefined);
    await rpc(engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle();
    expect((await engine.lib.all('spaces')).some((s: Space) => s.title === 'Secret')).toBe(true);
  });

  it('Drive disconnected during the switch and connected again later still ends with nothing readable in this device\'s files', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(w, drive);
    await createSpace(w, 'Secret Plaintext On Drive');
    await sync(w);
    expect(driveText(drive)).toContain('Secret Plaintext On Drive');
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    await turnOn(w);
    await connectDrive(w, drive);
    await rpc(w.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await w.fx.settle();
    expect((await e2e(w)).state).toBe('on');
    expect(driveText(drive)).not.toContain('Secret Plaintext On Drive');
  });

  it('progress of a switch counts every destination: one that finished does not fill the bar for one that has not', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const w = await device(server);
    await connectDrive(w, drive);
    await createSpace(w, 'One');
    await syncNow(w);
    drive.fail = 503;
    await turnOn(w);
    await rpc(w.engine, { type: 'SYNC_NOW', backend: 'server' });
    await w.fx.settle();
    const view = await e2e(w);
    expect(view.state).toBe('migrating');
    expect(view.migration!.done).toBeLessThan(view.migration!.total);
  });

  it('a device with encryption off does not publish in readable form what a device with encryption on wrote: it pauses and says why', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'First');
    await turnOn(a);
    const b = await device(server);
    await unlock(b);
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b);
    const id = await createSpace(b, 'Private on B');
    await syncNow(b); await syncNow(a);
    expect(await titles(a)).toContain('Private on B'); // it still receives
    await rpc(a.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { color: 'red' } });
    await syncNow(a); // B has not run again
    expect(server.stored(id)).toMatchObject({ encrypted: true });
    expect(server.requests.map((r) => r.raw).join('\n').split('Private on B').length - 1).toBe(0);
    expect(await e2e(a)).toMatchObject({ state: 'off', error: expect.stringMatching(/another device still has encryption on.*paused/i) });
    // Turning it back on here resolves it: the edit goes out, encrypted.
    await turnOn(a);
    await syncNow(a);
    expect(server.stored(id)).toMatchObject({ encrypted: true });
    await syncNow(b);
    expect((await b.engine.lib.get('spaces', id))!.color).toBe('red');
  });

  it('when the other device turns encryption off as well, the pause ends by itself', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'First');
    await turnOn(a);
    const b = await device(server);
    await unlock(b);
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b); await syncNow(a);
    expect((await e2e(a)).error).toMatch(/paused/);
    await rpc(b.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await b.fx.advance(100); await b.fx.settle();
    await syncNow(b); await syncNow(a);
    expect((await e2e(a)).error).toBeUndefined();
    const id = await createSpace(a, 'Readable again');
    await sync(a);
    expect(server.stored(id)).toMatchObject({ encrypted: false });
  });

  it('a lock belongs to the destination that raised it: connecting or disconnecting another one does not lift it', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const b = await device(server);
    await createSpace(b, 'Encrypted on the server');
    await turnOn(b);
    const a = await device(server);
    expect((await e2e(a)).state).toBe('locked');
    await createSpace(a, 'Pending on A');
    await connectDrive(a, drive);
    expect((await e2e(a)).state).toBe('locked');
    expect(driveText(drive)).not.toContain('Pending on A');
    await rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    expect((await e2e(a)).state).toBe('locked');
  });
});

describe('sync, round 3', () => {
  it('a share key in a field this build does not know, at any depth, never reaches the server', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const id = await createSpace(w, 'Extra');
    const { json } = await rpc<{ json: string }>(w.engine, { type: 'EXPORT_BACKUP', download: false });
    const file = JSON.parse(json);
    const space = file.spaces.find((s: Space) => s.id === id);
    space.extraNotes = { link: `${SERVER}/s/tok#k=${'N'.repeat(43)}`, list: [`https://tabla.pragnyalabs.com/s/t2#k=${'M'.repeat(43)}`] };
    space.fieldHlcs.extraNotes = space.hlc;
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(file) });
    await sync(w);
    const sent = server.requests.map((r) => r.raw).join('\n');
    expect(sent).toContain('extraNotes'); // the field itself is kept
    expect(sent).not.toContain('N'.repeat(43));
    expect(sent).not.toContain('M'.repeat(43));
  });

  it('a name or note typed with a share link in it is stored without the key', async () => {
    const w = await device(new FakeSyncServer());
    const id = await createSpace(w, 'Notes');
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { title: `Plans ${SERVER}/s/a#k=STOREDKEY1`, description: `see ${SERVER}/s/b#k=STOREDKEY2` } });
    const made = await rpc<{ spaceId: string }>(w.engine, { type: 'CREATE_SPACE', title: `New ${SERVER}/s/c#k=STOREDKEY3` });
    const stored = JSON.stringify([await w.engine.lib.get('spaces', id), await w.engine.lib.get('spaces', made.spaceId), await w.engine.lib.db.getAll('undoJournal')]);
    expect(stored).not.toContain('STOREDKEY');
    expect(stored).toContain(`${SERVER}/s/b`);
  });

  it('signing in to Drive again may be another Google account: nothing is assumed held there, both ways', async () => {
    const [first, second] = [new FakeDrive(), new FakeDrive()];
    const w = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(w, first);
    await createSpace(w, 'Made on the first account');
    await sync(w);
    const reconnect = async (drive: FakeDrive) => { w.fx.fetchHandler = undefined; drive.attach(w); w.fx.authFlow = (url) => landed('drive-token-1', url); await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT }); await w.fx.settle(); };
    await reconnect(second);
    await createSpace(w, 'Made on the second account');
    await sync(w);
    expect(driveText(second)).toContain('Made on the first account');
    await reconnect(first);
    await rpc(w.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await w.fx.settle();
    expect(driveText(first)).toContain('Made on the second account');
  });

  it('a server that was reset and filled again by another device is noticed: both devices end with everything', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const mine = await createSpace(a, 'From A');
    await sync(a);
    server.reset();
    const b = await device(server);
    const theirs = await createSpace(b, 'From B');
    await sync(b);
    expect(server.seq).toBe(1); // the same sequence number A last saw
    await syncNow(a); await syncNow(a);
    expect(await titles(a)).toEqual(['From A', 'From B']);
    expect(server.stored(mine)).toBeDefined();
    expect(server.stored(theirs)).toBeDefined();
  });

  it('an answer that names an item that was not sent, or one twice, acknowledges and sets aside nothing', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const other = await createSpace(w, 'Unrelated, already synced');
    await sync(w);
    const id = await createSpace(w, 'Dropped');
    const hlc = (await w.engine.lib.get('spaces', id))!.hlc;
    const realHandle = server.handle.bind(server);
    const lies = [
      { accepted: 1, serverCursor: '1', rejected: [{ entityType: 'space', entityId: other, hlc, code: 'schema', message: 'x' }], conflicts: [] },
      { accepted: 0, serverCursor: '1', rejected: [{ entityType: 'space', entityId: id, hlc, code: 'invalid', message: 'x' }, { entityType: 'space', entityId: id, hlc, code: 'invalid', message: 'x' }], conflicts: [] },
    ];
    for (const lie of lies) {
      let told = false;
      server.handle = async (url, init) => { if (url.endsWith('/api/v1/sync/push') && !told) { told = true; return Response.json(lie); } return realHandle(url, init); };
      await rpc(w.engine, { type: 'SYNC_NOW' }).catch(() => undefined);
      await w.fx.settle();
      expect((await w.engine.lib.get('spaces', id))!.pushedHlcByBackend?.server, JSON.stringify(lie)).toBeUndefined();
      expect((await syncView(w)).server.blocked).toBe(0);
    }
    server.handle = realHandle;
    await syncNow(w);
    expect(server.stored(id)).toBeDefined();
  });

  it('an item set aside stops counting once a newer version of it went through', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const id = await createSpace(w, 'Too long at first');
    server.reject.set(id, 'too_large');
    await sync(w);
    expect((await syncView(w)).server.blocked).toBe(1);
    server.reject.clear();
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: id, patch: { title: 'Shorter' } });
    await sync(w);
    expect(server.stored(id).payload.title).toBe('Shorter');
    expect((await syncView(w)).server.blocked).toBe(0);
    await turnOn(w);
    await syncNow(w);
    expect((await e2e(w)).state).toBe('on');
  });
});
