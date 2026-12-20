import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createHlcClock, stampNew, toSyncItem, type TabRecord } from '@tabla/shared-schema';
import { expect, state, test } from './fixtures';
import { connected, swiftBin, useRealCompanion } from './native-host';

// The real thing end to end: this browser, the real tabla-bridge started by Chromium as a Native
// Messaging host, and the real TablaCompanion on a temporary socket. Build the Swift binaries
// first (`swift build` in apps/macos-companion); without them this spec is skipped, not passed.
const bin = swiftBin();

/** The real `tabla-mcp`, spoken to over stdio in JSON-RPC as Claude Code does. */
function mcpClient(env: NodeJS.ProcessEnv) {
  const child = spawn(join(bin!, 'tabla-mcp'), [], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map<number, (message: any) => void>();
  createInterface({ input: child.stdout! }).on('line', (line) => { try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch { /* not a message */ } });
  let id = 0;
  const call = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const mine = ++id;
    const timer = setTimeout(() => reject(new Error(`tabla-mcp did not answer ${method}`)), 30_000);
    waiting.set(mine, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: mine, method, params })}\n`);
  });
  return {
    async start() {
      await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tabla-e2e', version: '0' } });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    /** Calls a tool and returns the JSON it answered with. */
    async tool(name: string, args: unknown) { return JSON.parse((await call('tools/call', { name, arguments: args })).result.content[0].text); },
    stop() { child.stdin!.end(); child.kill(); },
  };
}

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
    const dump0 = await state(tabla);
    expect(dump.running).toBe(true);
    expect(dump.profiles.length).toBe(1);
    expect(dump.profiles[0].lastSnapshotSha256).toBe(snapshot.sha256);
    expect(dump.profiles[0].tabs).toBe(16 * 350);
    expect(dump.profiles[0].connected).toBe(true);
    const deviceId: string = dump.profiles[0].deviceId;

    // Claude Code moves five tabs through the real MCP server and undoes the move straight away,
    // with no pause for the Mac app to hear of the change by itself.
    const mcp = mcpClient(companion.env);
    try {
      await mcp.start();
      const [from, to] = ['Bulk 0', 'Bulk 1'].map((title) => ((dump0.spaces as any[]).find((s) => s.title === title).id as string));
      const five = (dump0.tabs as any[]).filter((t) => t.spaceId === from && t.state === 0).slice(0, 5).map((t) => t.id as string);
      const moved = await mcp.tool('tabla_apply_changes', { ops: [{ op: 'move_tabs', tabIds: five, fromSpaceId: from, toSpaceId: to }] });
      expect(moved).toMatchObject({ ok: true, status: 'applied' });
      expect(((await state(tabla)).tabs as any[]).filter((t) => five.includes(t.id)).every((t) => t.spaceId === to)).toBe(true);
      const undone = await mcp.tool('tabla_undo_batch', { batchId: moved.batchId });
      expect(undone).toMatchObject({ ok: true, status: 'undone' });
      expect(((await state(tabla)).tabs as any[]).filter((t) => five.includes(t.id)).every((t) => t.spaceId === from)).toBe(true);
    } finally { mcp.stop(); }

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
