import { describe, expect, it } from 'vitest';
import { hasShareKey } from '@tabla/shared-schema';
import { namedSpace, rpc, tabUrls, urls } from './harness';
import { DRIVE_API, DRIVE_AUTH, DRIVE_CLIENT, FakeSyncServer, createSpace, device, sync, syncNow, syncView, titles } from './phase3-helpers';
import type { World } from './harness';

const PASS = 'correct horse battery staple';
async function turnOn(w: World, passphrase = PASS): Promise<string> {
  const { recoveryKey, saltB64 } = await rpc<{ recoveryKey: string; saltB64: string }>(w.engine, { type: 'SYNC_PREPARE_E2E', passphrase });
  await rpc(w.engine, { type: 'SYNC_SET_E2E', enabled: true, recoveryKey, saltB64 });
  await w.fx.settle();
  await w.fx.advance(100);
  await w.fx.settle();
  return recoveryKey;
}

describe('end-to-end encryption', () => {
  it('is off by default, and switching it on sends everything again as ciphertext only', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const { spaceId } = await namedSpace(a, 'Secret plans', urls('secret-doc', 2));
    await sync(a);
    expect(server.stored(spaceId)!.encrypted).toBe(false);
    const recoveryKey = await turnOn(a);
    expect(recoveryKey).toMatch(/^TBLA(-[A-Z2-7]{4}){13}$/);
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'on' }, server: { state: 'connected' } });
    // Every row on the server is now an envelope, and holds no title or address.
    const stored = JSON.stringify([...server.rows.values()].map((r) => r.item));
    expect([...server.rows.values()].every((r) => r.item.encrypted)).toBe(true);
    for (const secret of ['Secret plans', 'secret-doc', 'example.com']) expect(stored).not.toContain(secret);
    // And nothing sent after switching it on was readable.
    const after = server.pushes().filter((p) => p.body.items.some((i: any) => i.encrypted));
    expect(after.length).toBeGreaterThan(0);
    for (const p of after) { expect(p.body.items.every((i: any) => i.encrypted)).toBe(true); expect(p.raw).not.toContain('Secret plans'); expect(p.raw).not.toContain('secret-doc'); }
    // The key itself is not in what the UI is told, nor readable from storage.
    expect(JSON.stringify(await rpc(a.engine, { type: 'GET_STATE' }))).not.toContain(recoveryKey);
    expect(((await a.engine.lib.getMeta('e2eKey')) as CryptoKey).extractable).toBe(false);
    // A later edit goes out encrypted as well.
    await rpc(a.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'Even more secret' } });
    await sync(a);
    expect(server.pushes().at(-1)!.raw).not.toContain('Even more secret');
  });

  it('a device without the key locks: nothing is merged, the cursor stays, and its own data is neither sent nor changed', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'Encrypted on A');
    await turnOn(a);
    const b = await device(server, { connect: false });
    const mine = await createSpace(b, 'Local on B');
    const sent = server.pushes().length;
    const { connect } = await import('./phase3-helpers');
    await connect(b);
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'locked' }, server: { state: 'locked' } });
    expect(await titles(b)).toEqual(['Local on B']);
    expect(server.pushes().length).toBe(sent); // nothing readable goes to an encrypted library
    expect((await b.engine.lib.getMeta<any>('syncCursors'))?.server ?? {}).toEqual({});
    // Locked stays locked across the periodic alarm and a manual try.
    await b.fx.advance(6 * 60_000);
    await rpc(b.engine, { type: 'SYNC_NOW' });
    expect(server.pushes().length).toBe(sent);
    expect(await b.engine.lib.get('spaces', mine)).toMatchObject({ state: 0, title: 'Local on B' });

    // A wrong passphrase changes nothing and says so.
    await expect(rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: 'not the passphrase at all' })).rejects.toThrow(/does not unlock/);
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'locked', error: expect.stringContaining('does not unlock') } });
    expect(await titles(b)).toEqual(['Local on B']);

    // The right one unlocks, merges, and from then on this device sends ciphertext too.
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle();
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'on' }, server: { state: 'connected' } });
    expect(await titles(b)).toEqual(['Encrypted on A', 'Local on B']);
    expect(server.stored(mine)!.encrypted).toBe(true);
    await syncNow(a);
    expect(await titles(a)).toEqual(['Encrypted on A', 'Local on B']);
  });

  it('the recovery key unlocks a second device as well as the passphrase does', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await createSpace(a, 'Encrypted on A');
    const recoveryKey = await turnOn(a);
    const b = await device(server);
    expect(await syncView(b)).toMatchObject({ e2e: { state: 'locked' } });
    // One character off (the first of the key itself: every bit of it counts).
    await expect(rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: recoveryKey.replace(/^TBLA-(.)/, (_m, c: string) => `TBLA-${c === 'A' ? 'B' : 'A'}`) })).rejects.toThrow(/does not unlock/);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: recoveryKey.toLowerCase() });
    await b.fx.settle();
    expect(await titles(b)).toEqual(['Encrypted on A']);
  });

  it('a tampered item locks sync instead of being merged', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Original');
    await turnOn(a);
    // The server (or anyone on the way) re-labels the encrypted Space as deleted.
    const row = [...server.rows.values()].find((r) => r.item.entityId === id)!;
    row.item = { ...row.item, state: 2 };
    row.seq = ++server.seq;
    row.deviceId = 'someone-else';
    await syncNow(a);
    expect(await a.engine.lib.get('spaces', id)).toMatchObject({ state: 0, title: 'Original' });
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'locked' } });
  });

  it('a migration cut short picks up where it stopped and finishes', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    await namedSpace(a, 'Research', urls('paper', 3));
    await sync(a);
    const { recoveryKey, saltB64 } = await rpc<{ recoveryKey: string; saltB64: string }>(a.engine, { type: 'SYNC_PREPARE_E2E', passphrase: PASS });
    server.offline = true; // the worker dies with the migration marked and nothing sent yet
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: true, recoveryKey, saltB64 });
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'migrating' } });
    // Half-way state as a killed worker would leave it: one store done, the rest not.
    await a.engine.lib.setMeta('e2eMigration', { targetEncrypted: true, startedAt: 1, completedStores: ['spaceGroups'] });
    const { startWorker } = await import('./harness');
    a.fx.killWorker();
    server.offline = false;
    const engine = await startWorker(a.fx, a.db);
    engine.sync.pbkdf2Iterations = 1_000;
    await a.fx.advance(2_100);
    await a.fx.settle();
    await a.fx.advance(2_100);
    await a.fx.settle();
    expect(await engine.lib.getMeta('e2eMigration')).toBeNull();
    expect((await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync.e2e).toEqual({ state: 'on' });
    expect([...server.rows.values()].every((r) => r.item.encrypted)).toBe(true);
    expect(JSON.stringify([...server.rows.values()].map((r) => r.item))).not.toContain('Research');
  });

  it('switching it off sends everything readable again and keeps the key so other devices can still be read', async () => {
    const server = new FakeSyncServer();
    const a = await device(server);
    const id = await createSpace(a, 'Was secret');
    await turnOn(a);
    await rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: false });
    await a.fx.advance(100);
    await a.fx.settle();
    expect(server.stored(id)).toMatchObject({ encrypted: false, payload: { title: 'Was secret' } });
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'off' } });
  });

  it('a short passphrase is refused before anything is derived', async () => {
    const a = await device(new FakeSyncServer());
    await expect(rpc(a.engine, { type: 'SYNC_PREPARE_E2E', passphrase: 'too short' })).rejects.toThrow(/at least 12/);
    await expect(rpc(a.engine, { type: 'SYNC_SET_E2E', enabled: true })).rejects.toThrow(/passphrase first/);
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'off' } });
  });
});

// A stand-in for Google Drive's app folder: files by name, with ids and checksums.
class FakeDrive {
  files = new Map<string, { id: string; content: string; rev: number }>();
  tokens = new Set<string>(['drive-token-1']);
  calls: string[] = [];
  private n = 0;
  attach(w: World): void {
    const prev = w.fx.fetchHandler;
    w.fx.fetchHandler = (url, init) => (url.startsWith(DRIVE_API) ? this.handle(url, init) : prev ? prev(url, init) : Promise.reject(new TypeError('Failed to fetch')));
    w.fx.grantedOrigins.add(`${DRIVE_API}/*`);
    w.engine.sync.driveApiBase = DRIVE_API;
    w.engine.sync.driveAuthUrl = DRIVE_AUTH;
  }
  handle(url: string, init?: RequestInit): Response {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}`);
    const token = ((init?.headers as Record<string, string>)?.authorization ?? '').replace('Bearer ', '');
    if (!this.tokens.has(token)) return new Response('{}', { status: 401 });
    const byId = (id: string) => [...this.files.values()].find((f) => f.id === id);
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      if (u.searchParams.get('spaces') !== 'appDataFolder') return new Response('{}', { status: 400 });
      return Response.json({ files: [...this.files].map(([name, f]) => ({ id: f.id, name, md5Checksum: `${f.id}-${f.rev}` })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init!.body));
      if (meta.parents?.[0] !== 'appDataFolder') return new Response('{}', { status: 400 });
      const id = `f${++this.n}`;
      this.files.set(meta.name, { id, content: '', rev: 0 });
      return Response.json({ id });
    }
    const media = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (media && method === 'GET') return new Response(byId(media[1]!)?.content ?? '', { status: byId(media[1]!) ? 200 : 404 });
    const upload = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (upload && method === 'PATCH') { const f = byId(upload[1]!)!; f.content = String(init!.body); f.rev += 1; return Response.json({ id: f.id }); }
    return new Response('{}', { status: 404 });
  }
}
// Where a sign-in returns to: the browser's own address for this extension's id.
const EXT_ID = 'fakeextensionidfakeextensionidfa';
const REDIRECT = `https://${EXT_ID}.chromiumapp.org/`;
/** Where Google sends the browser back to: the token, and the `state` the request carried. */
const landed = (token: string, request: string) => `${REDIRECT}#access_token=${token}&token_type=Bearer&expires_in=3600&state=${encodeURIComponent(new URL(request).searchParams.get('state') ?? '')}`;
async function connectDrive(w: World, drive: FakeDrive): Promise<void> {
  drive.attach(w);
  w.fx.authFlow = (url) => landed('drive-token-1', url);
  await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT });
  await w.fx.settle();
}

describe('Google Drive app folder: review round 1', () => {
  it('an answer that does not carry the state this sign-in sent is not taken', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    drive.attach(a);
    a.fx.authFlow = () => `${REDIRECT}#access_token=drive-token-1&expires_in=3600&state=someone-elses`;
    await expect(rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT })).rejects.toThrow(/did not finish/);
    a.fx.authFlow = () => `${REDIRECT}#access_token=drive-token-1&expires_in=3600`;
    await expect(rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT })).rejects.toThrow(/did not finish/);
    const states = a.fx.calls.filter((c) => c.method === 'identity.launchWebAuthFlow').map((c) => new URL(c.args[0] as string).searchParams.get('state'));
    expect(states.every((s) => !!s && s.length >= 16)).toBe(true);
    expect(new Set(states).size).toBe(states.length); // a new one every time
  });

  it('a single device whose app folder was emptied sends everything again, and keeps working afterwards', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, drive);
    await createSpace(a, 'Before the wipe');
    await sync(a);
    drive.files.clear(); // the person removed Tabla's data in Google's settings
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await a.fx.settle();
    const ops = () => drive.files.get(`ops/${a.engine.lib.deviceId}.jsonl`)?.content ?? '';
    expect(ops()).toContain('Before the wipe');
    await createSpace(a, 'After the wipe');
    await sync(a);
    expect(ops()).toContain('After the wipe');
    expect(await syncView(a)).toMatchObject({ drive: { state: 'connected' } });
  });

  it('another Google account behind the same client ID starts empty and is filled', async () => {
    const [first, second] = [new FakeDrive(), new FakeDrive()];
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, first);
    await createSpace(a, 'Mine');
    await sync(a);
    await rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    a.fx.fetchHandler = undefined;
    await connectDrive(a, second);
    expect(second.files.get(`ops/${a.engine.lib.deviceId}.jsonl`)?.content ?? '').toContain('Mine');
  });

  it('switching encryption on leaves nothing readable in this device\'s Drive files', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, drive);
    await createSpace(a, 'Top Secret Space');
    await sync(a);
    expect([...drive.files.values()].map((f) => f.content).join('\n')).toContain('Top Secret Space');
    await turnOn(a);
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await a.fx.settle();
    expect([...drive.files.values()].map((f) => f.content).join('\n')).not.toContain('Top Secret Space');
    expect(await syncView(a)).toMatchObject({ e2e: { state: 'on' } });
    // A device that joins with the passphrase reads it all back from the snapshot and the new lines.
    const b = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(b, drive);
    await rpc(b.engine, { type: 'SYNC_UNLOCK_E2E', secret: PASS });
    await b.fx.settle();
    expect(await titles(b)).toEqual(['Top Secret Space']);
  });

  it('says so when the site permission for Drive was taken away, instead of "Connected"', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, drive);
    await a.fx.revokeOrigin(`${DRIVE_API}/*`);
    await a.fx.settle();
    expect(await syncView(a)).toMatchObject({ drive: { state: 'permissionRemoved' } });
  });
});

describe('Google Drive app folder', () => {
  it('signs in with the person\'s own client ID and the extension\'s redirect address, asking only for the app folder', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    drive.attach(a);
    await expect(rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: 'not-a-client-id' })).rejects.toThrow(/apps\.googleusercontent\.com/);
    a.fx.authFlow = () => undefined; // the person closed the sign-in window
    await expect(rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT })).rejects.toThrow(/did not finish/);
    expect(await syncView(a)).toMatchObject({ drive: { state: 'unset', redirectUri: REDIRECT } });
    await connectDrive(a, drive);
    const [url, interactive] = a.fx.calls.filter((c) => c.method === 'identity.launchWebAuthFlow').at(-1)!.args as [string, boolean];
    const q = new URL(url).searchParams;
    expect(interactive).toBe(true);
    expect(Object.fromEntries(q)).toMatchObject({ client_id: DRIVE_CLIENT, response_type: 'token', redirect_uri: REDIRECT });
    expect(q.get('scope')).toMatch(/drive\.appdata$/);
    expect(await syncView(a)).toMatchObject({ drive: { state: 'connected', clientId: DRIVE_CLIENT } });
    expect(JSON.stringify(await rpc(a.engine, { type: 'GET_STATE' }))).not.toContain('drive-token-1');
  });

  it('two devices converge through their own files, and neither ever writes the other\'s', async () => {
    const drive = new FakeDrive();
    const [a, b] = [await device(new FakeSyncServer(), { connect: false }), await device(new FakeSyncServer(), { connect: false })];
    await connectDrive(a, drive);
    await connectDrive(b, drive);
    const { spaceId } = await namedSpace(a, 'Research', urls('paper', 3));
    await createSpace(b, 'From B');
    await sync(a);
    await sync(b);
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await a.fx.settle();
    for (const w of [a, b]) expect(await titles(w)).toEqual(['From B', 'Research']);
    expect(await tabUrls(b.engine, spaceId)).toEqual(urls('paper', 3));
    const names = [...drive.files.keys()].sort();
    expect(names).toEqual(['manifest.json', `ops/${a.engine.lib.deviceId}.jsonl`, `ops/${b.engine.lib.deviceId}.jsonl`].sort());
    // Every line of a device's file was written by that device, in the FolderSyncV1 shape.
    for (const w of [a, b]) for (const line of drive.files.get(`ops/${w.engine.lib.deviceId}.jsonl`)!.content.trim().split('\n')) expect(JSON.parse(line)).toMatchObject({ deviceId: w.engine.lib.deviceId, item: { encrypted: false } });
    expect(JSON.parse(drive.files.get('manifest.json')!.content).devices).toHaveProperty(a.engine.lib.deviceId);
    // Settled: nothing more is appended.
    const size = [...drive.files.values()].map((f) => f.content.length);
    await rpc(a.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    await rpc(b.engine, { type: 'SYNC_NOW', backend: 'gdrive' });
    expect([...drive.files.values()].filter((f) => f.id !== drive.files.get('manifest.json')!.id).map((f) => f.content.length)).toEqual(size.filter((_, i) => [...drive.files.keys()][i] !== 'manifest.json'));
  });

  it('a device that folded its ops into a snapshot is still read completely by one that joins later', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, drive);
    (a.engine.sync as any).drive = undefined;
    for (const n of [1, 2, 3, 4]) await createSpace(a, `Space ${n}`);
    await sync(a);
    // Force a fold with a tiny limit, as a long-lived device reaches with the real one.
    const adapter = (a.engine.sync as any).backend('gdrive');
    adapter.ctx.compactLines = 1;
    await createSpace(a, 'Space 5');
    await sync(a);
    expect(drive.files.get(`ops/${a.engine.lib.deviceId}.jsonl`)!.content).toBe('');
    expect(JSON.parse(drive.files.get(`snapshots/${a.engine.lib.deviceId}-latest.json`)!.content).items.length).toBeGreaterThanOrEqual(5);
    await createSpace(a, 'Space 6'); // written after the fold: lives in the new ops file only
    await sync(a);
    const b = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(b, drive);
    expect(await titles(b)).toEqual(['Space 1', 'Space 2', 'Space 3', 'Space 4', 'Space 5', 'Space 6']);
  });

  it('renews its sign-in silently, and asks the person to sign in again when Google refuses', async () => {
    const drive = new FakeDrive();
    const a = await device(new FakeSyncServer(), { connect: false });
    await connectDrive(a, drive);
    await a.fx.advance(61 * 60_000); // the token has run out
    drive.tokens = new Set(['drive-token-2']);
    a.fx.authFlow = (url, interactive) => (interactive ? undefined : landed('drive-token-2', url));
    await createSpace(a, 'After renewal');
    await sync(a);
    expect(await syncView(a)).toMatchObject({ drive: { state: 'connected' } });
    expect(a.fx.calls.filter((c) => c.method === 'identity.launchWebAuthFlow').at(-1)!.args[1]).toBe(false);
    expect(new URL(a.fx.calls.filter((c) => c.method === 'identity.launchWebAuthFlow').at(-1)!.args[0] as string).searchParams.get('prompt')).toBe('none');
    // Google signs Tabla out: the silent renewal fails.
    drive.tokens = new Set();
    a.fx.authFlow = () => undefined;
    const id = await createSpace(a, 'Made while signed out');
    await sync(a);
    expect(await syncView(a)).toMatchObject({ drive: { state: 'signInAgain' } });
    expect(await a.engine.lib.get('spaces', id)).toMatchObject({ state: 0 }); // tabs here are unchanged
    // Signing in again catches up.
    drive.tokens = new Set(['drive-token-3']);
    a.fx.authFlow = (url) => landed('drive-token-3', url);
    await rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect' });
    await a.fx.settle();
    expect(drive.files.get(`ops/${a.engine.lib.deviceId}.jsonl`)!.content).toContain('Made while signed out');
    await rpc(a.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' });
    expect(await syncView(a)).toMatchObject({ drive: { state: 'unset' } });
    expect(hasShareKey(JSON.stringify([...drive.files.values()].map((f) => f.content)))).toBe(false);
  });
});
