import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { SAVE_DEBOUNCE_MS, SCHEMA_VERSION, SchemaVersionError, setShareLinkHosts } from '@tabla/shared-schema';
import { decryptShare } from '../../src/sync/crypto';
import { openTablaDb } from '../../src/storage/db';
import { freshDb, namedSpace, rpc, startWorker, u, urls } from './harness';
import { connectKosha, fakeKosha, flush, withCompanion } from './phase2-helpers';
import { FakeSyncServer, SERVER, connect, sync } from './phase3-helpers';

const KEY = 'SENTINELKEY42';
const builtIn = `https://tabla.pragnyalabs.com/s/tokA#k=${KEY}`;
const custom = `${SERVER}/s/tokB#k=${KEY}`;

async function everythingStored(w: Awaited<ReturnType<typeof withCompanion>>): Promise<string> {
  const db = w.engine.lib.db;
  const parts: unknown[] = [];
  for (const store of ['spaceGroups', 'spaces', 'tabs', 'tabGroups', 'versions', 'undoJournal', 'wal', 'localFrecency'] as const) parts.push(await db.getAll(store));
  for (const key of await db.getAllKeys('meta')) { const v = await db.get('meta', key); if (!(v instanceof CryptoKey)) parts.push(v); }
  return JSON.stringify(parts);
}

describe('a share key never survives, wherever it sat and whenever it was saved', () => {
  afterEach(() => { setShareLinkHosts([]); });

  it('keys in every text field, for the built-in host and for a self-hosted one saved before it was configured, reach no storage and no outgoing payload', async () => {
    const w = await withCompanion();
    const kosha = fakeKosha(w);
    const server = new FakeSyncServer();
    server.attach(w);
    await connectKosha(w);
    w.engine.sync.pbkdf2Iterations = 1_000;

    // Saved while sync.example.com was just another website: its share link is an ordinary address.
    const { windowId, spaceId } = await namedSpace(w, 'Keyed', [builtIn, custom, u('plain')]);
    const tabs = await w.engine.lib.tabsOf(spaceId);
    // Titles a page can set, and names and notes a person can type, all carrying both links.
    for (const t of w.fx.windows.get(windowId)!.tabs.filter((t) => !t.url.startsWith('chrome-extension://'))) t.title = `Shared ${builtIn} and ${custom}`;
    await w.fx.userOpenTab(windowId, u('trigger-save'));
    await w.fx.advance(SAVE_DEBOUNCE_MS + 100);
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: `Plans ${builtIn} ${custom}`, description: `notes ${builtIn} then ${custom}`, spaceKind: 'knowledge' } });
    const { result: groupId } = await w.engine.lib.commit((x) => x.create('spaceGroups', w.engine.lib.groupFields(w.fx.clock.t, `Group ${builtIn} ${custom}`, 1)).id, { origin: 'user' });
    await w.engine.lib.commit((x) => { x.create('tabGroups', { id: 'TG1', state: 0, spaceId, title: `Tabs ${builtIn} ${custom}`, color: 'blue', collapsed: false }); }, { origin: 'user' });
    await w.engine.lib.commit(async (x) => { x.patch('tabs', (await x.get('tabs', tabs[2]!.id))!, { favIconUrl: custom, title: `icon ${custom}` }); }, { origin: 'user' });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { groupId } });
    await flush(w);
    // Before the server is configured the self-hosted key is stored, like any other fragment would be.
    expect(await everythingStored(w)).toContain(`${SERVER}/s/tokB#k=${KEY}`);

    // The person points Tabla at their own server. From this moment its links are share links.
    w.companion.received.length = 0;
    kosha.posts.length = 0;
    const filesBefore = w.fx.downloadsLog.length;
    await connect(w);
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { color: 'green' } }); // a later edit, to make every path send again
    await sync(w);
    await flush(w);
    await rpc(w.engine, { type: 'KOSHA_SYNC_SPACE', spaceId });
    await rpc(w.engine, { type: 'TRIGGER_FOLDER_SYNC' });
    await flush(w);

    // Storage: the library, every snapshot, every undo record, every meta value.
    const stored = await everythingStored(w);
    expect(stored).not.toContain(KEY);
    expect(stored).toContain(`${SERVER}/s/tokB`); // the links themselves are kept, only the keys went
    expect(stored).toContain('https://tabla.pragnyalabs.com/s/tokA');

    // Server sync: every push body.
    expect(server.pushes().length).toBeGreaterThan(0);
    expect(server.requests.map((r) => r.raw).join('\n')).not.toContain(KEY);
    expect(JSON.stringify([...server.rows.values()])).not.toContain(KEY);
    // The Mac bridge: the whole-library snapshot and every delta, chunked or not.
    expect(w.companion.of('library.syncSnapshot').length + w.companion.of('library.delta').length).toBeGreaterThan(0);
    const frames = JSON.stringify(w.companion.received);
    expect(frames).not.toContain(KEY);
    expect(Buffer.from(w.companion.received.filter((m) => m.type === 'chunk.data').map((m) => m.dataB64).join(''), 'base64').toString('utf8')).not.toContain(KEY);
    // Kosha.
    expect(kosha.ofKind('space_upsert').length).toBeGreaterThan(0);
    expect(JSON.stringify(kosha.posts)).not.toContain(KEY);
    // Backups: the file a person exports and the hourly one.
    const exported = await rpc<{ json: string }>(w.engine, { type: 'EXPORT_BACKUP', download: false, includeHistory: true });
    expect(exported.json).not.toContain(KEY);
    await rpc(w.engine, { type: 'EXPORT_BACKUP' });
    // Files written from the moment the host was configured (the newest one was rewritten at once).
    const written = w.fx.downloadsLog.slice(filesBefore);
    expect(written.some((d) => d.filename.endsWith('latest.json'))).toBe(true);
    expect(JSON.stringify(written.map((d) => d.body))).not.toContain(KEY);
    // A share of this very Space: the decrypted bundle a recipient would import.
    const made = await rpc<{ link: string; token: string }>(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 30 });
    const held = server.shares.get(made.token)!;
    const bundle = JSON.stringify(await decryptShare(held.shareId, held.ciphertext, made.link.split('#k=')[1]!));
    expect(bundle).toContain('/s/tokB');
    expect(bundle).not.toContain(KEY);
    // What the UI is sent.
    expect(JSON.stringify(await rpc(w.engine, { type: 'GET_STATE' }))).not.toContain(KEY);
  });

  it('after a restart the self-hosted host is a share host again before anything is saved or sent', async () => {
    const w = await withCompanion();
    const server = new FakeSyncServer();
    server.attach(w);
    await connect(w);
    setShareLinkHosts([]); // a new service worker starts with only the built-in host
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    const windowId = await w.fx.userOpenWindow([custom]);
    await w.fx.advance(4_000);
    const b = engine.bindings.get(windowId)!;
    expect((await engine.lib.tabsOf(b.spaceId)).map((t) => t.url)).toEqual([`${SERVER}/s/tokB`]);
  });
});

describe('databases from earlier phases', () => {
  it('a library written before Phase 3 opens unchanged, version 1, with every row, snapshot and the device id intact', async () => {
    const w = await withCompanion();
    const { spaceId } = await namedSpace(w, 'Research', urls('paper', 4));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { color: 'purple' } });
    await flush(w);
    // What an earlier build left: none of the Phase 3 meta keys.
    for (const key of ['syncConfig', 'syncSecrets', 'syncCursors', 'syncBlocked', 'e2eConfig', 'e2eKey', 'e2eMigration', 'shares', 'syncLastAt']) await w.engine.lib.db.delete('meta', key);
    const dump = async (db: Awaited<ReturnType<typeof openTablaDb>>) => JSON.stringify(await Promise.all((['spaceGroups', 'spaces', 'tabs', 'tabGroups', 'versions', 'undoJournal'] as const).map((s) => db.getAll(s))));
    const before = await dump(w.engine.lib.db);
    const deviceId = w.engine.lib.deviceId;
    w.fx.killWorker();
    w.engine.lib.db.close();

    const engine = await startWorker(w.fx, w.db);
    expect(engine.lib.db.version).toBe(1);
    expect([...engine.lib.db.objectStoreNames].sort()).toEqual(['localFrecency', 'meta', 'spaceGroups', 'spaces', 'tabGroups', 'tabs', 'undoJournal', 'versions', 'wal']);
    expect(engine.lib.deviceId).toBe(deviceId);
    expect(await dump(engine.lib.db)).toBe(before);
    expect((await rpc<any>(engine, { type: 'GET_STATE' })).runtime.sync).toMatchObject({ server: { state: 'unset' }, e2e: { state: 'off' } });
  });

  it('data written by a newer Tabla is refused and left exactly as it was', async () => {
    const name = freshDb();
    const db = await openTablaDb(name);
    await db.put('spaces', { id: 'S1', title: 'From the future' } as never);
    await db.put('meta', SCHEMA_VERSION + 1, 'schemaVersion');
    db.close();
    await expect(openTablaDb(name)).rejects.toBeInstanceOf(SchemaVersionError);
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(['spaces', 'meta']);
        const space = tx.objectStore('spaces').get('S1');
        space.onsuccess = () => { expect(space.result).toEqual({ id: 'S1', title: 'From the future' }); open.result.close(); resolve(); };
      };
    });
  });
});
