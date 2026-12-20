import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BACKUP_DAILY_RETENTION, MAX_SNAPSHOTS_GLOBAL, MAX_SNAPSHOTS_PER_SPACE, SchemaVersionError, looseUrlKey, strictUrlKey, type SnapshotTab } from '@tabla/shared-schema';
import { generateScaleFixture, SCALE } from '../../../../tests/fixtures/generate-scale-fixture';
import { findDuplicates } from '../../src/importer/duplicates';
import { planWorkonaImport } from '../../src/importer/workona';
import { backupFolder, uninstallUrl } from '../../src/storage/backup';
import { openTablaDb } from '../../src/storage/db';
import { Snapshots } from '../../src/storage/snapshots';
import { DEFAULT_FILTERS, SearchIndex, frecencyBoost } from '../../src/search';
import { FakeChrome } from '../fake-chrome';
import { freshDb, installed, namedSpace, pages, rpc, spaces, startWorker, tabUrls, u, urls, world } from './harness';

const synthetic = readFileSync(new URL('../../../../tests/fixtures/workona-export.synthetic.json', import.meta.url), 'utf8');
const snapTabs = (n: number, from = 0): SnapshotTab[] => Array.from({ length: n }, (_, i) => ({ id: `t${from + i}`, url: u(`s/${from + i}`), title: `T${from + i}`, pinned: false }));
const MIN = 60_000;

describe('snapshots', () => {
  it('coalesces routine saves to one per 5 minutes unless 3 or more tabs changed or the event is explicit', async () => {
    const snaps = new Snapshots(await openTablaDb(freshDb()));
    let t = 1_766_000_000_000;
    expect(await snaps.record('s', { tabs: snapTabs(5) }, 'autosave', t)).toBeTruthy(); // first is always kept
    expect(await snaps.record('s', { tabs: snapTabs(6) }, 'autosave', (t += MIN))).toBeNull(); // 1 tab, 1 min later
    expect(await snaps.record('s', { tabs: snapTabs(7) }, 'autosave', (t += MIN))).toBeNull(); // 2 tabs changed since the last kept one
    expect(await snaps.record('s', { tabs: snapTabs(8) }, 'autosave', (t += MIN))).toBeTruthy(); // 3 tabs changed
    expect(await snaps.record('s', { tabs: snapTabs(9) }, 'switch', (t += MIN), true)).toBeTruthy(); // explicit
    expect(await snaps.record('s', { tabs: snapTabs(9) }, 'switch', (t += MIN), true)).toBeNull(); // nothing changed
    expect(await snaps.record('s', { tabs: snapTabs(10) }, 'autosave', (t += 6 * MIN))).toBeTruthy(); // 5 minutes passed
    expect((await snaps.list('s')).map((x) => x.tabs.length)).toEqual([10, 9, 8, 5]);
  });

  it('every snapshot is a complete record of its own: tabs, tab groups and the active tab, across adds, removals and reorders', async () => {
    const db = await openTablaDb(freshDb());
    const snaps = new Snapshots(db);
    const states: SnapshotTab[][] = [];
    let cur = snapTabs(4);
    const group = { id: 'G1', title: 'Docs', color: 'blue' as const, collapsed: false };
    for (let i = 0; i < 60; i++) {
      if (i % 3 === 0) cur = [...cur, ...snapTabs(1, 100 + i)];
      else if (i % 3 === 1) cur = cur.slice(1);
      else cur = [...cur].reverse();
      states.push(cur);
      await snaps.record('s', { tabs: cur, tabGroups: [group], activeTabId: cur[0]!.id }, 'manual', 1_766_000_000_000 + i, true);
    }
    const listed = (await snaps.list('s')).reverse();
    expect(listed.map((x) => x.tabs)).toEqual(states);
    expect(listed.map((x) => x.activeTabId)).toEqual(states.map((st) => st[0]!.id));
    // No checkpoints, no deltas: each stored row holds its whole tab list and nothing refers to another row.
    const rows = await db.getAll('versions');
    expect(rows).toHaveLength(60);
    for (const [i, r] of rows.sort((x, y) => x.seq - y.seq).entries()) {
      expect(Object.keys(r).sort()).toEqual(['activeTabId', 'createdAt', 'id', 'reason', 'seq', 'spaceId', 'tabGroups', 'tabs']);
      expect(r.tabs).toEqual(states[i]);
      expect(r.tabGroups).toEqual([group]);
    }
    // Deleting any other row leaves a snapshot readable as it was.
    const keep = listed[30]!;
    for (const r of rows) if (r.id !== keep.id) await db.delete('versions', r.id);
    expect(await snaps.get('s', keep.id)).toEqual(keep);
  });

  it('keeps 500 per Space and 100 for the library, independently, and the oldest kept one is intact', async () => {
    const snaps = new Snapshots(await openTablaDb(freshDb()));
    for (let i = 0; i < MAX_SNAPSHOTS_PER_SPACE + 37; i++) await snaps.record('s', { tabs: snapTabs(3, i) }, 'manual', 1_766_000_000_000 + i, true);
    for (let i = 0; i < 5; i++) await snaps.record('other', { tabs: snapTabs(2, i) }, 'manual', 1_766_000_000_000 + i, true);
    for (let i = 0; i < MAX_SNAPSHOTS_GLOBAL + 3; i++) await snaps.recordGlobal('import', { i }, 1_766_000_000_000 + i);
    expect(MAX_SNAPSHOTS_PER_SPACE).toBe(500);
    expect(MAX_SNAPSHOTS_GLOBAL).toBe(100);
    expect(await snaps.count('s')).toBe(MAX_SNAPSHOTS_PER_SPACE);
    expect(await snaps.count('other')).toBe(5);
    expect((await snaps.globalRows()).length).toBe(MAX_SNAPSHOTS_GLOBAL);
    const list = await snaps.list('s');
    expect(list.at(-1)!.tabs).toEqual(snapTabs(3, 37)); // the oldest survivor needs nothing that was pruned
    expect(list[0]!.tabs).toEqual(snapTabs(3, MAX_SNAPSHOTS_PER_SPACE + 36));
  });
});

describe('undo journal', () => {
  it('an undo still works after 501 later saves pruned the snapshots around it', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 4));
    const victim = (await w.engine.lib.tabsOf(a.spaceId))[1]!;
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: a.spaceId, tabIds: [victim.id] });
    await w.fx.settle();
    const [{ batchId }] = await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' });
    for (let i = 0; i < 501; i++) await w.engine.snaps.record(a.spaceId, { tabs: snapTabs(3, i) }, 'manual', w.fx.clock.t + i, true);
    expect(await w.engine.snaps.count(a.spaceId)).toBe(MAX_SNAPSHOTS_PER_SPACE);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toContain(victim.url);
    expect(pages(w, a.windowId)).toContain(victim.url); // the tab is reopened, not only un-deleted
  });

  it('undo writes forward and skips fields edited since', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Original' });
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'Renamed', color: 'red' } });
    const journal = await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' });
    const edit = journal.find((j: any) => j.label.startsWith('Edit'));
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'Renamed again' } }); // a later edit of one field
    const before = (await w.engine.lib.get('spaces', spaceId))!;
    const res = await rpc(w.engine, { type: 'UNDO_BATCH', batchId: edit.batchId });
    const after = (await w.engine.lib.get('spaces', spaceId))!;
    expect(after.title).toBe('Renamed again'); // left alone
    expect(after.color).toBe('blue'); // reverted
    expect(res.skipped).toBeGreaterThanOrEqual(1);
    expect(after.hlc > before.hlc).toBe(true); // a new mutation, not a rollback of history
    expect(after.fieldHlcs.color! > before.fieldHlcs.color!).toBe(true);
    expect((await w.engine.handleMessage({ type: 'UNDO_BATCH', batchId: edit.batchId }))).toMatchObject({ ok: false }); // only once
  });

  it('deleting a Space writes one row, refuses a stale confirmation, and undo brings it back', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const b = await namedSpace(w, 'B', urls('b', 2));
    const opened = (await rpc(w.engine, { type: 'GET_STATE' })).runtime.libraryHlc;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: b.spaceId, patch: { color: 'red' } }); // the library changes while the dialog is open
    expect(await w.engine.handleMessage({ type: 'DELETE_SPACE', spaceId: a.spaceId, expectedLibraryHlc: opened })).toMatchObject({ ok: false, code: 'STALE' });
    const fresh = (await rpc(w.engine, { type: 'GET_STATE' })).runtime.libraryHlc;
    await rpc(w.engine, { type: 'DELETE_SPACE', spaceId: a.spaceId, expectedLibraryHlc: fresh });
    await w.fx.settle();
    expect((await spaces(w.engine)).map((s) => s.title)).toEqual(['B']);
    expect((await w.engine.lib.all('tabs')).filter((t) => t.spaceId === a.spaceId && t.state === 0)).toHaveLength(3); // tabs are not cascaded
    const del = (await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((j: any) => j.label.startsWith('Delete'));
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: del.batchId });
    expect((await spaces(w.engine)).map((s) => s.title).sort()).toEqual(['A', 'B']);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 3));
  });

  it('restores only the chosen tabs of a snapshot, and that restore can be undone', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 5));
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: a.spaceId, tabIds: [tabs[1]!.id, tabs[2]!.id, tabs[3]!.id] });
    await w.fx.advance(2000);
    const snapsList = await rpc(w.engine, { type: 'LIST_SNAPSHOTS', spaceId: a.spaceId });
    const full = snapsList.find((s: any) => s.tabs.length === 5);
    const res = await rpc(w.engine, { type: 'RESTORE_SNAPSHOT', spaceId: a.spaceId, snapshotId: full.id, tabIds: [tabs[1]!.id, tabs[3]!.id] });
    await w.fx.advance(2000);
    expect(res.restored).toBe(2);
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual([u('a/0'), u('a/1'), u('a/3'), u('a/4')]);
    expect(pages(w, a.windowId).sort()).toEqual([u('a/0'), u('a/1'), u('a/3'), u('a/4')]);
    const restore = (await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' })).find((j: any) => j.label.startsWith('Restore'));
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: restore.batchId });
    await w.fx.advance(2000);
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual([u('a/0'), u('a/4')]);
  });
});

describe('Workona import', () => {
  const opts = { includeEmptyArchived: false, importLegacyResourcesAsTabs: false };

  it('imports the synthetic export with the documented counts, skipping legacy resources by default', () => {
    const plan = planWorkonaImport(synthetic, opts, 1_766_000_000_000);
    expect(plan.summary).toMatchObject({
      groups: 2, spaces: 4, archivedSpaces: 1, skippedEmptyArchived: 1, tabs: 11, archivedTabs: 2,
      resourcesSkipped: 4, resourcesImported: 0, droppedWorkonaUrls: 1, rejectedUrls: 0, warnings: { file: 1, chrome: 2 },
      // strictUrlKey drops in-page fragments, so the "#section-2" copy counts as the same address.
      duplicates: { strict: 2, loose: 2 },
    });
    expect(plan.spaces.filter((s) => s.title === 'Project Alpha')).toHaveLength(2); // same name, separate Spaces
    expect(plan.spaces.find((s) => s.title === 'Project Alpha' && s.color !== 'red')!.color).toBe('neutral'); // "chartreuse"
    expect(plan.spaces.find((s) => s.title === 'Old Research')).toMatchObject({ state: 1, color: 'neutral', groupId: null });
    expect(plan.spaces.find((s) => s.title === 'Empty Space')).toMatchObject({ state: 0, color: 'purple' });
    expect(plan.tabs.some((t) => t.url.includes('workona.com'))).toBe(false);
    expect(plan.tabs.find((t) => t.title.startsWith('🚀'))!.title).toBe('🚀 Launch checklist — 発売リスト');
    expect(plan.tabs.find((t) => t.url === 'https://example.com/long')!.title).toHaveLength(160);
  });

  it('with the toggle on, imports legacy resources as tabs', () => {
    const plan = planWorkonaImport(synthetic, { includeEmptyArchived: true, importLegacyResourcesAsTabs: true }, 1_766_000_000_000);
    expect(plan.summary).toMatchObject({ spaces: 4, archivedSpaces: 2, skippedEmptyArchived: 0, tabs: 13, archivedTabs: 4, resourcesImported: 4, resourcesSkipped: 0, warnings: { chrome: 3 } });
  });

  it('never reads the User block: no name or email reaches the library, the undo journal, the logs or a backup', async () => {
    const fx = new FakeChrome();
    const logs: unknown[] = [];
    const platform = { ...fx.platform(freshDb()), log: (...a: unknown[]) => logs.push(a) };
    const { Engine } = await import('../../src/engine/engine');
    const { wire } = await import('../../src/engine/wire');
    const engine = new Engine(platform);
    wire(engine);
    await engine.ready;
    await rpc(engine, { type: 'IMPORT_WORKONA', rawJson: synthetic, options: { includeEmptyArchived: true, importLegacyResourcesAsTabs: true } });
    await engine.idle();
    const { json } = await rpc(engine, { type: 'EXPORT_BACKUP', download: false });
    const everything = JSON.stringify([await engine.lib.view(), await engine.lib.db.getAll('undoJournal'), await engine.lib.db.getAll('versions'), logs, fx.downloadsLog]) + json;
    for (const secret of ['test.user@example.com', 'TESTUSERID', '"Test"', 'avatar.png', 'Renew license', 'Book flights', 'Review spec']) expect(everything.includes(secret), secret).toBe(false);
  });

  it('rejects files that are not a Workona export, without changing anything', async () => {
    const w = await installed();
    for (const bad of ['not json', '{"hello":1}', '[]']) expect(await w.engine.handleMessage({ type: 'IMPORT_WORKONA', rawJson: bad, options: opts })).toMatchObject({ ok: false, code: 'INVALID_FILE' });
    expect(await spaces(w.engine)).toHaveLength(0);
  });

  it('imports the full-scale export (608 Spaces, 7,351 links) in under 1.5 s for each option set', async () => {
    const raw = JSON.stringify(generateScaleFixture());
    const run = async (options: typeof opts) => {
      const w = await installed();
      const t0 = performance.now();
      const summary = await rpc(w.engine, { type: 'IMPORT_WORKONA', rawJson: raw, options });
      const ms = performance.now() - t0;
      return { w, summary, ms };
    };
    const def = await run(opts);
    expect(def.summary.spaces + def.summary.archivedSpaces).toBe(450);
    expect(def.summary).toMatchObject({ groups: SCALE.groups, spaces: SCALE.activeSpaces, skippedEmptyArchived: SCALE.emptyArchived, tabs: SCALE.activeTabs, resourcesSkipped: SCALE.resourceItems });
    const full = await run({ includeEmptyArchived: true, importLegacyResourcesAsTabs: false });
    expect(full.summary.spaces + full.summary.archivedSpaces).toBe(608);
    expect(full.summary.tabs + full.summary.archivedTabs).toBe(SCALE.totalTabs);
    const all = await run({ includeEmptyArchived: true, importLegacyResourcesAsTabs: true });
    expect(all.summary.tabs + all.summary.archivedTabs).toBe(SCALE.totalTabs + SCALE.resourceItems);
    expect((await all.w.engine.lib.all('tabs')).length).toBe(7351);
    process.stderr.write(`BENCH import ms: default=${def.ms.toFixed(0)} all-spaces=${full.ms.toFixed(0)} with-resources=${all.ms.toFixed(0)}\n`);
    for (const r of [def, full, all]) expect(r.ms).toBeLessThan(1500);

    // Duplicate cleanup preview, apply, undo on the full library.
    const groups = await rpc(full.w.engine, { type: 'LIST_DUPLICATES' });
    const strict = groups.filter((g: any) => g.match === 'strict');
    expect(strict.length).toBeGreaterThan(100);
    const removals = strict.flatMap((g: any) => g.remove);
    const before = (await full.w.engine.lib.all('tabs')).filter((t) => t.state === 0).length;
    await rpc(full.w.engine, { type: 'APPLY_DUPLICATE_CLEANUP', removals, expectedLibraryHlc: full.w.engine.lib.libraryHlc() });
    expect((await full.w.engine.lib.all('tabs')).filter((t) => t.state === 0).length).toBe(before - removals.length);
    expect((await rpc(full.w.engine, { type: 'LIST_DUPLICATES' })).filter((g: any) => g.match === 'strict')).toHaveLength(0);
    const journal = await rpc(full.w.engine, { type: 'LIST_UNDO_JOURNAL' });
    await rpc(full.w.engine, { type: 'UNDO_BATCH', batchId: journal[0].batchId });
    expect((await full.w.engine.lib.all('tabs')).filter((t) => t.state === 0).length).toBe(before);
  }, 30_000);
});

describe('duplicates', () => {
  it('groups by exact address and by same page, inside a Space only, keeping the first copy', () => {
    const plan = planWorkonaImport(synthetic, { includeEmptyArchived: false, importLegacyResourcesAsTabs: false }, 1);
    const alpha = plan.spaces.find((s) => s.title === 'Project Alpha' && s.color === 'red')!;
    const groups = findDuplicates(plan.tabs as never, alpha.id);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ match: 'strict' });
    expect(groups[0]!.tabs.map((t) => t.url)).toEqual(['https://example.com/alpha/spec', 'https://example.com/alpha/spec', 'https://example.com/alpha/spec#section-2']);
    expect(groups[0]!.remove).toEqual(groups[0]!.tabs.slice(1).map((t) => t.id)); // the first copy is kept
    // "Same page" adds copies that differ only by scheme, www, a trailing slash or tracking parameters.
    const mk = (id: string, url: string, order: number) => ({ id, spaceId: 's', url, title: id, order, strictUrlKey: strictUrlKey(url), looseUrlKey: looseUrlKey(url) });
    const loose = findDuplicates([mk('a', 'https://example.org/home', 0), mk('b', 'http://www.example.org/home/?utm_source=x', 1), mk('c', 'https://example.org/other', 2)]);
    expect(loose).toMatchObject([{ match: 'loose', remove: ['b'] }]);
    // The dashboard address appears in three Spaces: that is not a duplicate.
    expect(findDuplicates(plan.tabs as never).some((g) => g.key.includes('dashboard'))).toBe(false);
  });
});

describe('external backup', () => {
  it('isolates two browser profiles in separate folders and builds the uninstall address', () => {
    expect(backupFolder('Work', '7f3a00aa')).toBe('Tabla/Work-7f3a00aa');
    expect(backupFolder('Work', '11112222')).not.toBe(backupFolder('Work', '7f3a00aa')); // same label, different profile
    expect(backupFolder('My Profile / 2', 'abcd1234')).toBe('Tabla/My-Profile-2-abcd1234');
    const url = uninstallUrl('Work', '7f3a00aa');
    expect(url).toBe('https://github.com/sreenivasanac/tabla-tab-manager?dir=Tabla/Work-7f3a00aa#local-backups');
    expect(url.indexOf('?')).toBeLessThan(url.indexOf('#')); // query before fragment
    expect(uninstallUrl('x'.repeat(2000), '7f3a00aa').length).toBeLessThanOrEqual(1023);
  });

  it('writes latest.json and one dated file, never touches the download UI, and sets the uninstall URL', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 3));
    const folder = `Tabla/Chromium-${w.engine.lib.deviceId8}`;
    expect(w.fx.uninstallUrl).toBe(`https://github.com/sreenivasanac/tabla-tab-manager?dir=${folder}#local-backups`);
    // Naming the first Space triggers the first backup at once; nobody has to wait an hour for it.
    await w.fx.settle();
    expect(w.engine.backupStatus).toMatchObject({ state: 'ok', path: `/Users/test/Downloads/${folder}` });
    expect(w.fx.downloadsLog.map((d) => d.filename)).toEqual([`${folder}/latest.json`, `${folder}/${new Date(w.fx.clock.t).toISOString().slice(0, 10)}.json`]);
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Later' });
    await w.fx.advance(60 * 60_000); // the hourly alarm
    const names = w.fx.downloadsLog.map((d) => d.filename.split('/').pop());
    expect(names).toEqual(['latest.json', expect.stringMatching(/^\d{4}-\d\d-\d\d\.json$/), 'latest.json']); // no prev-good.json
    expect(JSON.parse(w.fx.downloadsLog.at(-1)!.body!).spaces.map((s: any) => s.title).sort()).toEqual(['A', 'Later']);
    // Chrome's download bubble is the browser's own: Tabla never switches it off (it would hide every other download too).
    expect(w.fx.calls.filter((c) => c.method === 'downloads.setUiOptions')).toEqual([]);
    expect(w.fx.downloadsLog.every((d) => d.filename.startsWith(`${folder}/`))).toBe(true);
    // No copy of the backup is kept inside the database.
    expect(await w.engine.lib.getMeta('lastGoodBackupBlob')).toBeUndefined();
  });

  it('an interrupted latest.json pauses the hourly run, and a manual run resumes it', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 2));
    await rpc(w.engine, { type: 'EXPORT_BACKUP' });
    const lastGood = await w.engine.lib.getMeta<number>('lastExternalBackupAt');
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'New work' });
    w.fx.interruptDownloads = 'USER_CANCELED';
    await w.fx.advance(60 * 60_000);
    expect(w.engine.backupStatus.state).toBe('interrupted');
    expect(await w.engine.lib.getMeta('lastExternalBackupAt')).toBe(lastGood); // a failed write is not counted as a backup
    const count = w.fx.downloadsLog.length;
    await w.fx.advance(3 * 60 * 60_000);
    expect(w.fx.downloadsLog.length).toBe(count); // paused: no dialog spam
    w.fx.interruptDownloads = false;
    expect(await rpc(w.engine, { type: 'EXPORT_BACKUP' })).toMatchObject({ state: 'ok' });
    expect(JSON.parse(w.fx.downloadsLog.at(-1)!.body!).spaces).toHaveLength(2);
  });

  it('keeps 14 dated files; an older one is removed from disk first and only then dropped from the download list', async () => {
    const w = await installed();
    await namedSpace(w, 'A', urls('a', 1));
    const daily = async () => (await w.engine.lib.getMeta<Array<{ date: string; downloadId: number }>>('dailyBackups'))!;
    for (let day = 0; day < BACKUP_DAILY_RETENTION; day++) { await rpc(w.engine, { type: 'EXPORT_BACKUP' }); w.fx.clock.t += 86_400_000; }
    expect(await daily()).toHaveLength(BACKUP_DAILY_RETENTION);
    const erased = () => w.fx.calls.filter((c) => c.method === 'downloads.erase').map((c) => (c.args[0] as { id: number }).id);
    // While a dated file is kept, its download entry is kept too: removeFile only works through it.
    for (const d of await daily()) expect(erased()).not.toContain(d.downloadId);
    const [oldest, second] = await daily();
    // Day 15: the oldest file cannot be removed (say it is open in another program). It stays on record.
    w.fx.unremovable.add(oldest!.downloadId);
    await rpc(w.engine, { type: 'EXPORT_BACKUP' });
    w.fx.clock.t += 86_400_000;
    expect((await daily()).map((d) => d.downloadId)).toContain(oldest!.downloadId);
    expect(erased()).not.toContain(oldest!.downloadId);
    // Day 16: it can be removed now, and so can the next one. Each is erased only after its file is gone.
    w.fx.unremovable.clear();
    await rpc(w.engine, { type: 'EXPORT_BACKUP' });
    const order = w.fx.calls.filter((c) => c.method === 'downloads.removeFile' || c.method === 'downloads.erase').map((c) => `${c.method.split('.')[1]}:${typeof c.args[0] === 'number' ? c.args[0] : (c.args[0] as { id: number }).id}`);
    for (const id of [oldest!.downloadId, second!.downloadId]) expect(order.lastIndexOf(`removeFile:${id}`)).toBeLessThan(order.indexOf(`erase:${id}`));
    const kept = await daily();
    expect(kept).toHaveLength(BACKUP_DAILY_RETENTION);
    expect(kept.map((d) => d.downloadId)).not.toContain(oldest!.downloadId);
    expect(new Set(kept.map((d) => d.date)).size).toBe(BACKUP_DAILY_RETENTION);
  });

  it('a renamed profile label writes to a new folder and remembers the old one', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { profileLabel: 'Work' } });
    await rpc(w.engine, { type: 'EXPORT_BACKUP' });
    expect(w.fx.downloadsLog.at(-1)!.filename.startsWith(`Tabla/Work-${w.engine.lib.deviceId8}/`)).toBe(true);
    expect(w.engine.backupStatus.priorFolders).toEqual([`Tabla/Chromium-${w.engine.lib.deviceId8}`]);
    expect(w.fx.uninstallUrl).toContain(`?dir=Tabla/Work-${w.engine.lib.deviceId8}#local-backups`);
  });

  it('restores a backup into a wiped profile with the exact Space and tab counts', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'IMPORT_WORKONA', rawJson: synthetic, options: { includeEmptyArchived: true, importLegacyResourcesAsTabs: false } });
    await namedSpace(w, 'Live', urls('live', 3));
    const { json } = await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false });
    const before = await w.engine.lib.view();
    const fresh = await world(); // a brand-new profile
    const res = await rpc(fresh.engine, { type: 'RESTORE_BACKUP', rawJson: json });
    const after = await fresh.engine.lib.view();
    expect(res.counts.spaces).toBe(before.spaces.length);
    for (const store of ['spaceGroups', 'spaces', 'tabs', 'tabGroups'] as const) expect(after[store].map((x) => x.id).sort()).toEqual(before[store].map((x) => x.id).sort());
    expect(after.tabs.find((t) => t.url === u('live/1'))).toMatchObject({ title: u('live/1') });
    expect((await fresh.engine.snaps.globalRows()).map((r) => r.reason)).toEqual(['first-run', 'restore-backup']);
  });

  it('restoring an older backup never overwrites newer local edits', async () => {
    const w = await installed();
    const { spaceId } = await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Old title' });
    const { json } = await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false });
    w.fx.clock.t += 1000;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId, patch: { title: 'New title' } });
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: json });
    expect((await w.engine.lib.get('spaces', spaceId))!.title).toBe('New title');
  });

  it('refuses a backup from a newer schema without touching local data, and keeps unknown additive fields', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'CREATE_SPACE', title: 'Mine' });
    const { json } = await rpc(w.engine, { type: 'EXPORT_BACKUP', download: false });
    const newer = JSON.stringify({ ...JSON.parse(json), schemaVersion: 99 });
    expect(await w.engine.handleMessage({ type: 'RESTORE_BACKUP', rawJson: newer })).toMatchObject({ ok: false, code: 'SCHEMA_VERSION' });
    expect((await spaces(w.engine)).map((s) => s.title)).toEqual(['Mine']);
    const additive = JSON.parse(json);
    additive.spaces[0].futureField = { kept: true };
    additive.spaces[0].id = '01JFUTURE0000000000000000X';
    await rpc(w.engine, { type: 'RESTORE_BACKUP', rawJson: JSON.stringify(additive) });
    expect((await w.engine.lib.get('spaces', '01JFUTURE0000000000000000X')) as unknown).toMatchObject({ futureField: { kept: true } });
  });

  it('refuses to open a database written by a newer schema and leaves it intact', async () => {
    const name = freshDb();
    const db = await openTablaDb(name);
    await db.put('meta', 99, 'schemaVersion');
    await db.put('meta', 'precious', 'marker');
    db.close();
    await expect(openTablaDb(name)).rejects.toBeInstanceOf(SchemaVersionError);
    const fx = new FakeChrome();
    const engine = await startWorker(fx, name);
    expect(await engine.handleMessage({ type: 'GET_STATE' })).toMatchObject({ ok: false, code: 'SCHEMA_VERSION' });
    const raw = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const marker = await new Promise((res) => { const r = raw.transaction('meta').objectStore('meta').get('marker'); r.onsuccess = () => res(r.result); });
    expect(marker).toBe('precious');
    raw.close();
  });
});

describe('search', () => {
  const NOW = 1_766_000_000_000;
  async function indexOf(raw: string) {
    const w = await installed();
    await rpc(w.engine, { type: 'IMPORT_WORKONA', rawJson: raw, options: { includeEmptyArchived: true, importLegacyResourcesAsTabs: false } });
    const state = await rpc(w.engine, { type: 'GET_STATE' });
    const index = new SearchIndex();
    index.setLibrary(state);
    return { w, state, index };
  }

  it('ranks a page opened often and recently above an equal match', async () => {
    const { index, state } = await indexOf(synthetic);
    const hits = index.search('shared dashboard', DEFAULT_FILTERS, NOW);
    expect(hits.filter((h) => h.kind === 'tab')).toHaveLength(2); // the archived copy is filtered out
    const second = hits.filter((h) => h.kind === 'tab')[1]!;
    index.setFrecency([{ looseUrlKey: second.looseKey, openCount: 9, lastOpenedAt: NOW - 1000 }]);
    // Both copies share one loose key here, so give the boost to a different page instead.
    const spec = index.search('alpha spec', DEFAULT_FILTERS, NOW);
    const long = state.tabs.find((t: any) => t.url === 'https://example.com/long');
    index.setFrecency([{ looseUrlKey: long.looseUrlKey, openCount: 20, lastOpenedAt: NOW }]);
    const plain = index.search('page', DEFAULT_FILTERS, NOW).map((h) => h.url);
    expect(plain[0]).toBe('https://example.com/long');
    expect(spec[0]!.title).toContain('Alpha spec');
    expect(frecencyBoost(undefined, NOW)).toBe(1);
    expect(frecencyBoost({ looseUrlKey: 'k', openCount: 8, lastOpenedAt: NOW }, NOW)).toBeGreaterThan(frecencyBoost({ looseUrlKey: 'k', openCount: 8, lastOpenedAt: NOW - 90 * 86_400_000 }, NOW));
  });

  it('filters by archived, Work and Knowledge, finds Spaces by name, and tolerates a typo', async () => {
    const { w, index } = await indexOf(synthetic);
    expect(index.search('history', DEFAULT_FILTERS, NOW)).toHaveLength(0); // only in an archived Space
    expect(index.search('history', { ...DEFAULT_FILTERS, archived: true }, NOW).map((h) => h.spaceTitle)).toEqual(['Old Research']);
    expect(index.search('beta', DEFAULT_FILTERS, NOW)[0]).toMatchObject({ kind: 'space', title: 'Project Beta' });
    expect(index.search('intranett', DEFAULT_FILTERS, NOW)[0]).toMatchObject({ title: 'Old intranet page' });
    const beta = (await spaces(w.engine)).find((s) => s.title === 'Project Beta')!;
    await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: beta.id, patch: { spaceKind: 'knowledge' } });
    const patched = await rpc(w.engine, { type: 'GET_STATE' });
    index.applyPatch({ spaces: patched.spaces.filter((s: any) => s.id === beta.id) }, () => patched.tabs);
    expect(index.search('dashboard', { ...DEFAULT_FILTERS, knowledge: true }, NOW).map((h) => h.spaceTitle)).toEqual(['Project Beta']);
    // Unchanged Spaces default to Work, so Project Alpha stays under Work while Project Beta moved to Knowledge.
    expect(index.search('dashboard', { ...DEFAULT_FILTERS, work: true }, NOW).map((h) => h.spaceTitle)).toEqual(['Project Alpha']);
  });

  it('indexes closed tabs from recent snapshots once per page, and never indexes tabs that are still open', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', [u('keep'), u('gone?utm_source=x'), u('gone')]);
    const tabs = await w.engine.lib.tabsOf(a.spaceId);
    await rpc(w.engine, { type: 'CLOSE_TABS', spaceId: a.spaceId, tabIds: [tabs[1]!.id, tabs[2]!.id] });
    await w.fx.advance(2000);
    const closed = await rpc(w.engine, { type: 'LIST_SEARCH_SNAPSHOT_TABS' });
    expect(closed.map((c: any) => c.url)).toEqual([u('gone?utm_source=x')]); // one entry for the page, none for /keep
    const index = new SearchIndex();
    index.setLibrary(await rpc(w.engine, { type: 'GET_STATE' }));
    index.setSnapshotTabs(closed);
    expect(index.search('gone', DEFAULT_FILTERS, NOW).map((h) => h.kind)).toEqual(['snapshot']);
    expect(index.search('gone', { ...DEFAULT_FILTERS, snapshots: false }, NOW)).toHaveLength(0);
  });

  it('searching and recording an open never writes an HLC to the library', async () => {
    const { w, index, state } = await indexOf(synthetic);
    const hlc = w.engine.lib.libraryHlc();
    const rev = w.engine.stateRev;
    index.search('alpha', DEFAULT_FILTERS, NOW);
    await rpc(w.engine, { type: 'RECORD_FRECENCY', looseUrlKey: state.tabs[0].looseUrlKey });
    await rpc(w.engine, { type: 'RECORD_FRECENCY', looseUrlKey: state.tabs[0].looseUrlKey });
    expect(w.engine.lib.libraryHlc()).toBe(hlc);
    expect(w.engine.stateRev).toBe(rev);
    expect(await rpc(w.engine, { type: 'LIST_FRECENCY' })).toMatchObject([{ openCount: 2 }]);
    expect(JSON.stringify(await w.engine.lib.view()).includes('openCount')).toBe(false);
  });

  it('answers warm queries on 608 Spaces / 6,729 tabs with p95 under 10 ms', async () => {
    const { index } = await indexOf(JSON.stringify(generateScaleFixture()));
    expect(index.size).toBe(608 + 6729);
    const queries = ['queue', 'harbor sig', 'atlas 4', 'space 12', 'kestrel', 'page-300', 'docs example', 'ember fjord', 'archived 9', 'ledger'];
    for (const q of queries) index.search(q, DEFAULT_FILTERS, NOW); // warm up
    const times: number[] = [];
    for (let i = 0; i < 200; i++) { const t0 = performance.now(); index.search(queries[i % queries.length]!, { ...DEFAULT_FILTERS, archived: true }, NOW); times.push(performance.now() - t0); }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    process.stderr.write(`BENCH search warm p50=${times[100]!.toFixed(2)}ms p95=${p95.toFixed(2)}ms (Node, not Chrome)\n`);
    expect(p95).toBeLessThan(10);
  }, 30_000);
});

describe('shortcuts and intents', () => {
  it('a command stores a durable intent first, so a cold worker still opens the right overlay', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const content = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/1'))!;
    await w.fx.api.tabs.update(content.id, { active: true });
    await w.fx.settle();
    w.fx.killWorker(); // the worker went to sleep
    const engine = await startWorker(w.fx, w.db);
    await w.fx.ev.command.emit('quick-save-move', { id: content.id, windowId: a.windowId, url: content.url });
    await w.fx.settle();
    expect(w.fx.windows.get(a.windowId)!.tabs.find((t) => t.active)!.url).toBe(engine.homeUrl); // Home Tab focused
    const state = await rpc(engine, { type: 'GET_STATE', windowId: a.windowId });
    expect(state.intent).toMatchObject({ intent: 'quick-move', windowId: a.windowId, subjectTabId: content.id }); // captured before focus moved
    expect((await rpc(engine, { type: 'GET_STATE', windowId: a.windowId })).intent).toBeUndefined(); // consumed once
    expect(w.fx.calls.filter((c) => c.method === 'sidePanel.open')).toHaveLength(1); // tried inside the gesture; disabled in Home Tab mode
  });

  it('a command pressed while the Home Tab is active acts on the last real page, and stale intents expire', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const content = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/2'))!;
    await w.fx.api.tabs.update(content.id, { active: true });
    await w.fx.settle();
    const home = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.pinned)!;
    await w.fx.api.tabs.update(home.id, { active: true });
    await w.fx.settle();
    await w.fx.ev.command.emit('quick-save-move', { id: home.id, windowId: a.windowId, url: home.url });
    await w.fx.settle();
    const state = await rpc(w.engine, { type: 'GET_STATE', windowId: a.windowId });
    expect(state.intent.subjectTabId).toBe(content.id);
    expect(state.runtime.lastActiveContentTabByWindow[a.windowId]).toMatchObject({ chromeTabId: content.id });
    await w.fx.ev.command.emit('universal-search', { id: home.id, windowId: a.windowId, url: home.url });
    await w.fx.settle();
    w.fx.clock.t += 11_000;
    expect((await rpc(w.engine, { type: 'GET_STATE', windowId: a.windowId })).intent).toBeUndefined();
  });

  it('moves the current browser tab to another Space and can undo it', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    const b = await namedSpace(w, 'B', urls('b', 1));
    const tab = w.fx.windows.get(a.windowId)!.tabs.find((t) => t.url === u('a/1'))!;
    await rpc(w.engine, { type: 'MOVE_CHROME_TAB', chromeTabId: tab.id, toSpaceId: b.spaceId });
    await w.fx.advance(2000);
    expect(await tabUrls(w.engine, a.spaceId)).toEqual([u('a/0'), u('a/2')]);
    expect(await tabUrls(w.engine, b.spaceId)).toEqual([u('b/0'), u('a/1')]);
    expect(w.fx.tab(tab.id)!.windowId).toBe(b.windowId); // the live tab moved with it
    const [last] = await rpc(w.engine, { type: 'LIST_UNDO_JOURNAL' });
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: last.batchId });
    await w.fx.advance(2000);
    expect((await tabUrls(w.engine, a.spaceId)).sort()).toEqual(urls('a', 3));
    expect(await tabUrls(w.engine, b.spaceId)).toEqual([u('b/0')]);
  });

  it('close-space pauses the Space: its tabs stay saved', async () => {
    const w = await installed();
    const a = await namedSpace(w, 'A', urls('a', 3));
    await w.fx.ev.command.emit('close-space', { id: 1, windowId: a.windowId });
    await w.fx.settle();
    expect(w.fx.windows.has(a.windowId)).toBe(false);
    expect(w.engine.windowOfSpace(a.spaceId)).toBeUndefined();
    expect(await tabUrls(w.engine, a.spaceId)).toEqual(urls('a', 3));
  });

  it('settings: theme presets, custom themes with bad colours, and persistence across worker restarts', async () => {
    const w = await installed();
    await rpc(w.engine, { type: 'UPDATE_THEME', presetId: 'tokyo-night' });
    await rpc(w.engine, { type: 'UPDATE_SETTINGS', patch: { appearance: 'light', showTabCounts: false, shortcuts: { 'close-space': { code: 'KeyW', alt: true, ctrl: false, meta: false, shift: false } } } });
    const golden = JSON.parse(readFileSync(new URL('../../../../tests/fixtures/golden-theme.json', import.meta.url), 'utf8'));
    expect(await w.engine.handleMessage({ type: 'UPDATE_THEME', customTheme: { ...golden, variants: { ...golden.variants, dark: { ...golden.variants.dark, accent: 'red; background:url(x)' } } } })).toMatchObject({ ok: false });
    expect(await w.engine.handleMessage({ type: 'UPDATE_THEME', customTheme: { ...golden, schemaVersion: 99 } })).toMatchObject({ ok: false, code: 'SCHEMA_VERSION' });
    w.fx.killWorker();
    const engine = await startWorker(w.fx, w.db);
    const state = await rpc(engine, { type: 'GET_STATE' });
    expect(state.runtime.themeConfig).toEqual({ presetId: 'tokyo-night' });
    expect(state.runtime.settings).toMatchObject({ appearance: 'light', showTabCounts: false, hostMode: 'homeTab', switchMode: 'vault', shortcuts: { 'close-space': { code: 'KeyW', alt: true } } });
    await rpc(engine, { type: 'UPDATE_THEME', customTheme: { ...golden, id: 'mine', name: 'Mine' } });
    expect((await rpc(engine, { type: 'GET_STATE' })).runtime.themeConfig).toMatchObject({ presetId: 'mine', customTheme: { name: 'Mine' } });
  });
});
