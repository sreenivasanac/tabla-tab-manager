import { describe, expect, it } from 'vitest';
import { rpc, type World } from './harness';
import { DRIVE_CLIENT, FakeDrive, FakeSyncServer, SERVER, SERVER_TOKEN, connect, connectDrive, createSpace, device, landed, sync, syncNow, syncView } from './phase3-helpers';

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

  it('a pause that starts during Drive snapshot encoding aborts before any Drive write request', async () => {
    const [server, drive] = [new FakeSyncServer(), new FakeDrive()];
    const a = await device(server, { connect: false });
    await createSpace(a, 'Secret snapshot');
    server.attach(a);
    await connect(a);
    const realAll = a.engine.lib.all.bind(a.engine.lib);
    let flipped = false;
    a.engine.lib.all = async (store) => {
      const rows = await realAll(store);
      if (!flipped && store === 'spaces') {
        flipped = true;
        // Another backend detects an encrypted peer item while snapshot encoding is awaiting IDB.
        (a.engine.sync as any).peerEncrypted.server.add('space/peer-encrypted-1');
      }
      return rows;
    };
    try {
      await connectDrive(a, drive);
    } finally {
      a.engine.lib.all = realAll;
    }
    expect(flipped).toBe(true);
    expect(drive.calls.filter((c) => c.startsWith('POST ') || c.startsWith('PATCH '))).toEqual([]);
    expect(drive.files.size).toBe(0);
  });

  it('a destination reset clears that destination’s peer-encryption pause while keeping other destinations’ entries', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const spaceId = await createSpace(a, 'Survives reset');
    await turnOn(a);
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100); await a.fx.settle();
    await syncNow(a); await syncNow(b); await syncNow(a);
    expect((await syncView(a)).e2e.error).toMatch(/paused/);
    // Seed Drive peer evidence (Drive disabled here, so only server drives the pause right now).
    (a.engine.sync as any).peerEncrypted.gdrive.add('space/other-dest-peer');
    // Reset the server database and sync again: server's old pause clears, Drive's entry stays, and A resends.
    server.reset();
    await syncNow(a);
    expect((a.engine.sync as any).peerEncrypted.server.size).toBe(0);
    expect((a.engine.sync as any).peerEncrypted.gdrive.has('space/other-dest-peer')).toBe(true);
    expect((await syncView(a)).e2e.error).toBeUndefined();
    expect(server.stored(spaceId)?.payload.title).toBe('Survives reset');
  });

  it('a quarantined item whose field clock changes at the same entity HLC retries while an unchanged one stays suppressed', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const spaceId = await createSpace(a, 'Bad');
    // Bump another field later so `current.hlc` moves ahead of `current.fieldHlcs.title`.
    await a.fx.advance(10);
    await rpc(a.engine, { type: 'UPDATE_SPACE', spaceId, patch: { color: 'teal' } });
    server.reject.set(spaceId, 'schema');
    await syncNow(a);
    expect((await syncView(a)).server.blocked).toBe(1);
    const pushesAfterBlock = server.pushes().length;
    await syncNow(a);
    expect(server.pushes().length).toBe(pushesAfterBlock);
    server.reject.delete(spaceId);
    const current = (await a.engine.lib.get('spaces', spaceId))!;
    // Build a remote merge with an older entity HLC than `current.hlc` so `current.hlc` stays,
    // while `title` gets a newer field clock than `current.fieldHlcs.title`.
    const oldTitleHlc = current.fieldHlcs?.title ?? current.hlc;
    const ms = Number(current.hlc.slice(0, 13));
    const midClock = `${String(ms - 1).padStart(13, '0')}:ffff:peer0001`;
    expect(midClock > oldTitleHlc && midClock < current.hlc).toBe(true);
    const incoming = {
      entityType: 'space' as const,
      entityId: spaceId,
      hlc: midClock,
      state: 0 as const,
      encrypted: false as const,
      payload: { ...current, title: 'Fixed', fieldHlcs: { ...current.fieldHlcs, title: midClock } },
    };
    await a.engine.applyRemoteDelta([incoming], { syncBackendKey: 'gdrive' });
    await syncNow(a);
    expect((await syncView(a)).server.blocked).toBe(0);
    expect(server.stored(spaceId)?.payload.title).toBe('Fixed');
  });

  it('a superseded Drive sign-in does not disable the newer Drive connection', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    drive.attach(w);
    let releaseFirst!: (url: string) => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let firstUrl = '';
    let calls = 0;
    w.fx.authFlow = ((url: string) => {
      calls += 1;
      if (calls === 1) {
        firstUrl = url;
        firstStarted();
        return new Promise<string>((resolve) => { releaseFirst = resolve; });
      }
      return landed('drive-token-2', url);
    }) as never;
    const first = rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT }).catch((e) => e);
    await started;
    drive.tokens.add('drive-token-2');
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT });
    releaseFirst(landed('drive-token-1', firstUrl));
    const firstResult = await first;
    expect(firstResult).toBeInstanceOf(Error);
    expect((await syncView(w)).drive.state).toBe('connected');
    expect((await w.engine.lib.getMeta<any>('syncSecrets'))?.gdriveAccessToken).toBe('drive-token-2');
  });

  it('a stale decryption failure after disconnect does not lock sync', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await turnOn(a);
    const badItem = {
      entityType: 'space' as const,
      entityId: 'S_BAD',
      hlc: '1766000000000:0000:dev00001',
      state: 0 as const,
      encrypted: true as const,
      payload: { v: 1 as const, alg: 'AES-256-GCM' as const, kdf: 'PBKDF2-SHA256' as const, saltB64: 'c2FsdHNhbHRzYWx0c2FsdA==', ivB64: 'aXZpdml2aXZpdml2', aad: 'space:S_BAD:1766000000000:0000:dev00001:0', ctB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
    };
    const epoch = a.engine.sync.sessionEpoch;
    const pending = (a.engine.sync as any).decryptAll([badItem], 'server', epoch);
    a.engine.sync.sessionEpoch += 1;
    await expect(pending).rejects.toThrow();
    expect((await syncView(a)).e2e.state).not.toBe('locked');
  });

  it('redactionSweep cleans cached share summaries so listShares cannot bring back a custom-host key', async () => {
    const serverA = new FakeSyncServer(SERVER);
    const serverB = new FakeSyncServer('https://other.example.com');
    const w = await device(serverA);
    serverB.attach(w);
    const spaceId = await createSpace(w, 'See https://other.example.com/s/tok#k=SECRET999');
    await rpc(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 30 });
    expect(JSON.stringify(await w.engine.lib.getMeta('shares'))).toContain('SECRET999');
    // Connecting serverB recognizes its host and runs redactionSweep().
    await connect(w, 'https://other.example.com', SERVER_TOKEN);
    expect(JSON.stringify(await w.engine.lib.getMeta('shares'))).not.toContain('SECRET999');
    // Returning to serverA and calling LIST_SHARES must not write the stale cached key back.
    await connect(w, SERVER, SERVER_TOKEN);
    const listed = await rpc<any[]>(w.engine, { type: 'LIST_SHARES' });
    expect(JSON.stringify(listed)).not.toContain('SECRET999');
    expect(JSON.stringify(await w.engine.lib.getMeta('shares'))).not.toContain('SECRET999');
  });

  it('a lock triggered while Drive awaits metadata creation aborts the content upload', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    await createSpace(w, 'Must stay private');
    drive.attach(w);
    const realHandle = drive.handle.bind(drive);
    let lockedDuringPost = false;
    drive.handle = (url, init) => {
      const res = realHandle(url, init);
      if ((init?.method ?? 'GET') === 'POST' && new URL(url).pathname === '/drive/v3/files' && !lockedDuringPost) {
        lockedDuringPost = true;
        // Another backend locks sync before Drive performs the PATCH content upload.
        (w.engine.sync as any).e2e.locked = true;
        w.engine.sync.sessionEpoch += 1;
      }
      return res;
    };
    await connectDrive(w, drive);
    expect(lockedDuringPost).toBe(true);
    expect(drive.calls.filter((c) => c.startsWith('PATCH '))).toEqual([]);
  });

  it('a stale decryptAll finishing after sessionEpoch changes does not record peer evidence', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'Peer item');
    await turnOn(a);
    const encryptedItem = [...server.rows.values()].find((r) => r.item.encrypted)!.item;
    const b = await device(server);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle(); await b.fx.advance(100); await b.fx.settle();
    await rpc(b.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await b.fx.advance(100); await b.fx.settle();
    const epoch = b.engine.sync.sessionEpoch;
    const pending = (b.engine.sync as any).decryptAll([encryptedItem], 'server', epoch);
    b.engine.sync.sessionEpoch += 1;
    await expect(pending).rejects.toThrow();
    expect((b.engine.sync as any).peerEncrypted.server.size).toBe(0);
  });

  it('a Drive disconnect is not cancelled by an unrelated server change bumping sessionEpoch', async () => {
    const drive = new FakeDrive();
    const w = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(w, drive);
    const realClear = w.engine.lib.clearPushed.bind(w.engine.lib);
    let bumped = false;
    w.engine.lib.clearPushed = async (backends, stores) => {
      if (!bumped && backends.includes('gdrive')) {
        bumped = true;
        w.engine.sync.sessionEpoch += 1;
      }
      return realClear(backends, stores);
    };
    try {
      await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    } finally {
      w.engine.lib.clearPushed = realClear;
    }
    expect(bumped).toBe(true);
    expect((await syncView(w)).drive.state).toBe('unset');
    expect((await w.engine.lib.getMeta<any>('syncSecrets'))?.gdriveAccessToken).toBeUndefined();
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
