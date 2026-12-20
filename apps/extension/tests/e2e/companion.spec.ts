import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHlcClock, stampNew, toSyncItem, type TabRecord } from '@tabla/shared-schema';
import { expect, state, test } from './fixtures';
import { connected, swiftBin, useRealCompanion } from './native-host';

// The real thing end to end: this browser, the real tabla-bridge started by Chromium as a Native
// Messaging host, and the real TablaCompanion on a temporary socket. Build the Swift binaries
// first (`swift build` in apps/macos-companion); without them this spec is skipped, not passed.
const bin = swiftBin();

test('a 5 MB library syncs through the real bridge in verified chunks, a >1 MiB change comes back, and it survives the Mac app restarting', async ({ tabla }) => {
  test.skip(!bin, 'Swift binaries are not built: run `swift build` in apps/macos-companion');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const companion = useRealCompanion(tabla, bin!);
  try {
    await companion.start();
    await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
    const worker = await tabla.worker();
    worker.on('console', (m) => { if (m.type() === 'error') errors.push(`sw: ${m.text()}`); });

    // About 5 MB of synthetic library: 16 Spaces of 350 tabs with long titles.
    const filler = 'synthetic filler '.repeat(40);
    const workspaces = Array.from({ length: 16 }, (_, s) => ({ title: `Bulk ${s}`, color: 'blue', resources: [], notes: [], tasks: [], tabs: Array.from({ length: 350 }, (_, i) => ({ title: `Page ${s}-${i} ${filler}`, url: `https://bulk${s}.example.com/page/${i}?ref=${'x'.repeat(40)}` })) }));
    await tabla.rpc({ type: 'IMPORT_WORKONA', rawJson: JSON.stringify({ Workspaces: [{ title: 'Bulk', workspaces }], 'Archived Workspaces': [] }), options: { includeEmptyArchived: false, importLegacyResourcesAsTabs: false } });
    await connected(tabla);

    // hello: the extension knows what this Mac can do.
    const view = (await state(tabla)).runtime;
    expect(view.companion.status.version).toBe('0.2.0');
    expect(typeof view.companion.status.capabilities.foundationModels).toBe('boolean');

    // The whole library went over in chunks and the Mac app verified the same bytes.
    await expect.poll(async () => (await state(tabla)).runtime.companion.snapshot?.verified, { timeout: 60_000 }).toBe(true);
    const snapshot = (await state(tabla)).runtime.companion.snapshot;
    expect(snapshot.bytes).toBeGreaterThan(5 * 1024 * 1024);
    const dump = companion.dump();
    expect(dump.running).toBe(true);
    expect(dump.profiles.length).toBe(1);
    expect(dump.profiles[0].lastSnapshotSha256).toBe(snapshot.sha256);
    expect(dump.profiles[0].tabs).toBe(16 * 350);
    expect(dump.profiles[0].connected).toBe(true);
    const deviceId: string = dump.profiles[0].deviceId;

    // The Mac app quits. The extension notices, and nothing errors.
    await companion.stop();
    await expect.poll(async () => (await state(tabla)).runtime.companion.state, { timeout: 20_000 }).not.toBe('connected');

    // While it is away another device writes about 1.4 MB of new tabs into a sync folder this profile uses.
    const folder = join(companion.home, 'sync');
    mkdirSync(join(folder, 'ops'), { recursive: true });
    const target = ((await state(tabla)).spaces as any[]).find((s) => s.title === 'Bulk 0').id as string;
    const clock = createHlcClock('otherdev', () => Date.now() + 60_000);
    for (let i = 0; i < 500; i++) {
      const url = `https://remote.example.com/page/${i}`;
      const tab = stampNew<TabRecord>({ id: `01REMOTE${String(i).padStart(18, '0')}`, state: 0, spaceId: target, url, strictUrlKey: url, looseUrlKey: `remote.example.com/page/${i}`, title: `Remote ${i} ${'r'.repeat(2030)}`, order: 1000 + i, pinned: false, pinnedScope: 'window', keepRunning: false, lastActiveAt: 0 }, clock.tick());
      const item = toSyncItem('tabs', tab);
      appendFileSync(join(folder, 'ops', 'OTHERDEVICE0000000000000001.jsonl'), `${JSON.stringify({ deviceId: 'OTHERDEVICE0000000000000001', hlc: item.hlc, item })}\n`);
    }
    writeFileSync(join(companion.home, 'config.json'), JSON.stringify({ folderSync: { [deviceId]: { mode: 'folder', path: folder } } }));

    // It comes back: the extension reconnects by itself, and the remote tabs arrive, chunked past Chrome's 1 MiB limit.
    await companion.start();
    await expect.poll(async () => (await state(tabla)).runtime.companion.state, { timeout: 45_000 }).toBe('connected');
    await expect.poll(async () => ((await state(tabla)).tabs as any[]).filter((x) => x.spaceId === target && x.state === 0).length, { timeout: 60_000 }).toBe(850);
    const arrived = ((await state(tabla)).tabs as any[]).find((x) => x.id === '01REMOTE000000000000000007');
    expect(arrived.url).toBe('https://remote.example.com/page/7');
    await expect.poll(() => companion.dump().profiles[0].tabs, { timeout: 30_000 }).toBe(16 * 350 + 500);
    expect((await state(tabla)).runtime.companion.status.folderSync.mode).toBe('folder');
    expect(errors).toEqual([]);
  } finally {
    await companion.cleanUp();
  }
});
