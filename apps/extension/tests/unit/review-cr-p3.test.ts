import { describe, expect, it } from 'vitest';
import { rpc, type World } from './harness';
import { DRIVE_CLIENT, FakeDrive, FakeSyncServer, connectDrive, createSpace, device, landed, sync, syncNow, syncView } from './phase3-helpers';

// Findings of the CodeRabbit review of Phase 3 that were real.
const PASS = 'correct horse battery staple';
async function turnOn(w: World): Promise<void> {
  const prepared = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase: PASS });
  await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, ...prepared });
  await w.fx.settle(); await w.fx.advance(100); await w.fx.settle();
}

describe('CodeRabbit review, Phase 3', () => {
  it('a Drive file whose creation went through but whose answer was lost is found again, not created twice', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    drive.attach(w);
    w.fx.authFlow = (url) => landed('drive-token-1', url);
    const real = drive.handle.bind(drive);
    let lost = 0;
    drive.handle = (url, init) => {
      const res = real(url, init);
      // The first two creations succeed on Drive, but the browser never sees the answers.
      if ((init?.method ?? 'GET') === 'POST' && new URL(url).pathname === '/drive/v3/files' && lost < 2) { lost += 1; throw new TypeError('Failed to fetch'); }
      return res;
    };
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT }).catch(() => undefined);
    await createSpace(w, 'Once');
    for (let i = 0; i < 4; i++) { await rpc(w.engine, { type: 'SYNC_NOW', backend: 'gdrive' }).catch(() => undefined); await w.fx.settle(); }
    expect(lost).toBe(2);
    const posts = drive.calls.filter((c) => c === 'POST /drive/v3/files').length;
    expect(posts).toBe(drive.files.size); // one creation per file that exists: none was made twice
    expect(drive.files.get(`ops/${w.engine.lib.deviceId}.jsonl`)!.content).toContain('Once');
  });

  it('the pause caused by one destination stays when another destination is disconnected or connected', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const a = await device(server);
    await createSpace(a, 'First');
    await turnOn(a);
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b); await syncNow(a);
    expect((await syncView(a)).e2e.error).toMatch(/paused/);
    // Drive comes and goes on A: the server still holds the other device's encrypted items.
    await connectDrive(a, drive);
    await rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    expect((await syncView(a)).e2e.error).toMatch(/paused/);
    const id = await createSpace(a, 'Must not go out readable');
    await sync(a);
    expect(server.stored(id)).toBeUndefined();
  });

  it('while sending is paused nothing readable is written to Drive either: not on connect, and not until the pause ends', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const a = await device(server);
    await createSpace(a, 'First');
    await turnOn(a);
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b); await syncNow(a);
    await createSpace(b, 'Private title written on B');
    await syncNow(b); await syncNow(a);
    expect((await syncView(a)).e2e.error).toMatch(/paused/);
    // A connects Drive while paused: the rewrite of its Drive files would be a readable snapshot of everything.
    await connectDrive(a, drive);
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await a.fx.settle();
    const text = () => [...drive.files.values()].map((f) => f.content).join('\n');
    expect((await syncView(a)).e2e.error).toMatch(/paused/);
    expect(text()).not.toContain('Private title written on B');
    expect(text()).not.toContain('First');
    // The pause ends by turning encryption back on here: Drive then gets everything, encrypted.
    await turnOn(a);
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await a.fx.settle();
    expect(drive.files.size).toBeGreaterThan(0);
    expect(text()).not.toContain('Private title written on B');
    expect(text()).toContain('"encrypted":true');
  });

  it('a Drive sign-in that finishes after Drive was disconnected leaves no token behind', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(w, drive);
    let asked = 0;
    w.fx.authFlow = (async (url: string) => { asked += 1; await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' }); return landed('drive-token-1', url); }) as never;
    await w.fx.advance(61 * 60_000); // the token runs out: the next cycle renews it silently, and Drive is disconnected meanwhile
    await w.fx.settle();
    expect(asked).toBeGreaterThan(0);
    expect((await syncView(w)).drive.state).toBe('unset');
    expect(JSON.stringify(await w.engine.lib.getMeta('syncSecrets'))).not.toContain('drive-token-1');
  });
});
