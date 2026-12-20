import {
  ALARM, BACKUP_DAILY_RETENTION, BACKUP_INTERVAL_MIN, BACKUP_EXCLUDED_KEYS, BRAND, BackupV1, SCHEMA_VERSION, UNINSTALL_URL_MAX, assertSchemaVersion, localOnlyDefaults, mergeEntity, redactShareKey, stripLocalOnly,
  type Backup, type BackupStatus, type EntityStore,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { Library } from './library';
import type { SnapshotExport, Snapshots } from './snapshots';

export class InvalidBackupError extends Error {}

interface DailyEntry { date: string; downloadId: number }

export const safeLabel = (label: string) => label.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'Chromium';
/** `Tabla/<profileLabel>-<deviceId8>`: the device id keeps two browser profiles in separate folders. */
export const backupFolder = (profileLabel: string, deviceId8: string) => `${BRAND.backupRootDir}/${safeLabel(profileLabel)}-${deviceId8}`;
/** Where Chrome sends someone who uninstalls: the README section that says the backups were kept. */
export function uninstallUrl(profileLabel: string, deviceId8: string): string {
  // Query before fragment, or the anchor would swallow the folder name.
  return `${BRAND.repoUrl}?dir=${encodeURIComponent(backupFolder(profileLabel, deviceId8)).replace(/%2F/g, '/')}#local-backups`.slice(0, UNINSTALL_URL_MAX);
}
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A backup file that parsed and passed every cross-reference check: safe to merge. */
export interface ValidatedBackup { file: Backup }

/**
 * Hourly backup to the Downloads folder: latest.json (replaced in place; Chrome writes a download
 * to a temporary file and renames it when complete, so an interrupted write leaves the previous
 * latest.json as it was) and one dated copy a day, 14 kept. Tabla never changes Chrome's download
 * UI for this. After an interruption the hourly run pauses instead of re-prompting.
 */
export class BackupManager {
  private waiters = new Map<number, (state: 'complete' | 'interrupted') => void>();
  /** Downloads that finished before their waiter was registered (a small file can finish at once). */
  private finished = new Map<number, 'complete' | 'interrupted'>();
  private running: Promise<BackupStatus> | undefined;

  constructor(private readonly p: Platform, private readonly lib: Library, private readonly snaps: Snapshots, private readonly ctx: { profileLabel(): string; status(): BackupStatus; setStatus(s: BackupStatus): Promise<void> }) {}

  folder(): string { return backupFolder(this.ctx.profileLabel(), this.lib.deviceId8); }

  async schedule(enabled: boolean): Promise<void> {
    // Creating an alarm that already exists would restart its hour, so a worker that wakes more
    // often than hourly would never back up. Keep the existing one.
    if (!enabled) await this.p.chrome.alarms.clear(ALARM.backup);
    else if (!(await this.p.chrome.alarms.get(ALARM.backup))) await this.p.chrome.alarms.create(ALARM.backup, { delayInMinutes: BACKUP_INTERVAL_MIN, periodInMinutes: BACKUP_INTERVAL_MIN });
    await this.p.chrome.runtime.setUninstallURL(uninstallUrl(this.ctx.profileLabel(), this.lib.deviceId8));
  }

  /** True when a backup is due: none was ever written, or the last one is older than the interval. */
  async isDue(): Promise<boolean> {
    if (this.ctx.status().state === 'interrupted') return false;
    const last = await this.lib.getMeta<number>('lastExternalBackupAt');
    if (last === undefined) return (await this.lib.all('spaces')).some((s) => s.state !== 2);
    return this.p.clock.now() - last >= BACKUP_INTERVAL_MIN * 60_000;
  }

  /** The library as a backup: every entity, minus the fields that belong to this profile only. */
  async payload(opts: { includeHistory?: boolean } = {}): Promise<Backup> {
    const [spaceGroups, spaces, tabs, tabGroups] = await Promise.all([this.lib.all('spaceGroups'), this.lib.all('spaces'), this.lib.all('tabs'), this.lib.all('tabGroups')]);
    const strip = <S extends EntityStore>(store: S, rows: Parameters<typeof stripLocalOnly<S>>[1][]) => rows.map((r) => stripLocalOnly(store, r));
    const backup = {
      schemaVersion: SCHEMA_VERSION, app: 'tabla', exportedAt: this.p.clock.now(), deviceId8: this.lib.deviceId8, profileLabel: this.ctx.profileLabel(),
      spaceGroups: strip('spaceGroups', spaceGroups), spaces: strip('spaces', spaces), tabs: strip('tabs', tabs), tabGroups: strip('tabGroups', tabGroups),
      ...(opts.includeHistory ? { snapshots: await this.snaps.exportAll() } : {}),
    };
    // A tab's address loses a share link's key when it is saved, but a name a person types (a Space,
    // a group) can hold one too. Every text in the backup is cleaned here, so no file and no copy
    // sent to the Mac app ever carries a key, whichever field it sat in.
    return JSON.parse(JSON.stringify(backup, (_key, value: unknown) => (typeof value === 'string' ? redactShareKey(value) : value))) as Backup;
  }

  onDownloadChanged(delta: { id: number; state?: { current?: string } }): void {
    const state = delta.state?.current;
    if (state !== 'complete' && state !== 'interrupted') return;
    const waiter = this.waiters.get(delta.id);
    if (waiter) { waiter(state); this.waiters.delete(delta.id); } else if (this.running) this.finished.set(delta.id, state);
  }

  private async write(name: string, json: string): Promise<{ id: number; ok: boolean }> {
    const url = await this.p.makeBlobUrl(json);
    try {
      const id = await this.p.chrome.downloads.download({ url, filename: `${this.folder()}/${name}`, conflictAction: 'overwrite', saveAs: false });
      let timer: unknown;
      let timedOut = false;
      const state = this.finished.get(id) ?? (await new Promise<'complete' | 'interrupted'>((resolve) => {
        this.waiters.set(id, resolve);
        timer = this.p.clock.setTimeout(() => { timedOut = true; resolve('interrupted'); }, 60_000);
      }));
      this.p.clock.clearTimeout(timer);
      this.waiters.delete(id);
      this.finished.delete(id);
      // Cancel a stalled download so it cannot finish late and race a retry against latest.json.
      if (timedOut) await this.p.chrome.downloads.cancel?.(id).catch(() => undefined);
      return { id, ok: state === 'complete' };
    } finally {
      await this.p.revokeBlobUrl(url);
    }
  }

  /** `manual` runs even while paused (the person pressed "Back up now"). */
  run(manual = false): Promise<BackupStatus> {
    return (this.running ??= this.doRun(manual).finally(() => { this.running = undefined; }));
  }

  private async doRun(manual: boolean): Promise<BackupStatus> {
    const before = this.ctx.status();
    if (before.state === 'interrupted' && !manual) return before;
    const dl = this.p.chrome.downloads;
    const payload = await this.payload();
    // A file that would not restore must never replace the last good one.
    const valid = BackupV1.safeParse(payload);
    if (!valid.success) {
      const bad: BackupStatus = { ...before, state: 'interrupted', error: 'Tabla found data it could not write to a backup safely. The previous backup files were left as they are.' };
      await this.ctx.setStatus(bad);
      return bad;
    }
    const json = JSON.stringify(payload);
    await this.ctx.setStatus({ ...before, state: 'running' });
    let status: BackupStatus;
    try {
      const latest = await this.write('latest.json', json);
      if (!latest.ok) {
        status = { ...before, state: 'interrupted', error: 'Chrome did not finish saving the backup. If "Ask where to save each file" is on, turn it off or back up manually.' };
      } else {
        const item = (await dl.search({ id: latest.id }))[0];
        const now = this.p.clock.now();
        await this.lib.setMeta('lastExternalBackupAt', now);
        const path = item?.filename?.replace(/[\\/]latest\.json$/, '');
        status = { state: 'ok', lastAt: now, path, bytes: json.length, priorFolders: before.priorFolders };
        await this.daily(json, now);
      }
      // latest.json is replaced every hour: its entry is dropped from chrome://downloads (the file stays).
      await dl.erase({ id: latest.id }).catch(() => undefined);
    } catch (err) {
      // The download call itself was refused: report it instead of staying "Backing up…" for ever.
      status = { ...before, state: 'interrupted', error: `Chrome refused to save the backup (${String((err as Error)?.message ?? err)}).` };
    }
    await this.ctx.setStatus(status);
    return status;
  }

  /**
   * One dated file per calendar day. A dated file keeps its entry in Chrome's download list for as
   * long as the file is kept: downloads.removeFile only works through that entry. Past the
   * retention, the file is removed first and its entry erased only once that worked (or the file is
   * already gone); a file that could not be removed stays listed and is tried again next run.
   */
  private async daily(json: string, now: number): Promise<void> {
    const dl = this.p.chrome.downloads;
    let list = (await this.lib.getMeta<DailyEntry[]>('dailyBackups')) ?? [];
    const today = dayOf(now);
    if (!list.some((d) => d.date === today)) {
      const r = await this.write(`${today}.json`, json);
      if (r.ok) list.push({ date: today, downloadId: r.id });
    }
    const expired = list.slice(0, Math.max(0, list.length - BACKUP_DAILY_RETENTION));
    for (const old of expired) {
      const removed = await dl.removeFile(old.downloadId).then(() => true, () => false);
      const gone = removed || (await dl.search({ id: old.downloadId }).then((rows) => rows.length === 0 || rows[0]!.exists === false, () => false));
      if (!gone) continue;
      await dl.erase({ id: old.downloadId }).catch(() => undefined);
      list = list.filter((d) => d !== old);
    }
    await this.lib.setMeta('dailyBackups', list);
  }

  /**
   * Checks a backup file completely, before anything is written: it parses, comes from a schema
   * this build reads, holds no profile-bound state, and every reference inside it resolves (a tab
   * to a Space, a tab group to a Space, a grouped tab to a tab group of its own Space).
   */
  async validate(rawJson: string): Promise<ValidatedBackup> {
    let data: unknown;
    try { data = JSON.parse(rawJson); } catch { throw new InvalidBackupError('This file is not valid JSON. Nothing was changed.'); }
    assertSchemaVersion(data, 'This backup');
    const parsed = BackupV1.safeParse(data);
    if (!parsed.success) throw new InvalidBackupError('This is not a Tabla backup file, or it is damaged. Nothing was changed.');
    const file = parsed.data;
    if (BACKUP_EXCLUDED_KEYS.some((k) => k in file)) throw new InvalidBackupError('This file carries state that belongs to one browser profile, so it is not a Tabla backup. Nothing was changed.');
    // Every tab and tab group must belong to a Space that exists in the file or here already;
    // otherwise a newer clock in the file could move a good local tab out of sight.
    const known = new Set([...file.spaces.map((s) => s.id), ...(await this.lib.all('spaces')).map((s) => s.id)]);
    const stray = [...file.tabs, ...file.tabGroups].filter((x) => !known.has(x.spaceId)).length;
    if (stray > 0) throw new InvalidBackupError(`This backup is damaged: ${stray} of its tabs belong to a space that is not in the file. Nothing was changed.`);
    // Which Space each tab group will belong to once the file is merged: the file's word where it
    // has the group, else the local group. A tab may only sit in a group of its own Space.
    const groupSpace = new Map<string, string>((await this.lib.all('tabGroups')).map((g) => [g.id, g.spaceId]));
    for (const g of file.tabGroups) groupSpace.set(g.id, g.spaceId);
    const misgrouped = file.tabs.filter((t) => t.tabGroupId && groupSpace.get(t.tabGroupId) !== t.spaceId).length;
    const ids = [...file.spaceGroups, ...file.spaces, ...file.tabs, ...file.tabGroups].map((x) => x.id);
    if (misgrouped > 0 || new Set(ids).size !== ids.length) throw new InvalidBackupError('This backup is damaged: it has repeated ids, or tabs in a tab group that is missing or belongs to another space. Nothing was changed.');
    const strayHistory = (file.snapshots ?? []).filter((s) => !known.has(s.spaceId)).length;
    if (strayHistory > 0) throw new InvalidBackupError(`This backup is damaged: ${strayHistory} of its snapshots belong to a space that is not in the file. Nothing was changed.`);
    return { file };
  }

  /**
   * Merges a validated backup into the library field by field (HLC), in one transaction, so
   * restoring an older file never overwrites newer local edits, and restoring into an empty
   * profile gives it back whole. The profile's own device id and its local-only fields stay as
   * they are; a new entity gets neutral values for them. `expectedLibraryHlc` is checked inside
   * the commit: a change that landed since the confirmation refuses the restore.
   */
  async restore(validated: ValidatedBackup, guard?: () => void): Promise<{ batchId?: string; counts: { spaceGroups: number; spaces: number; tabs: number; tabGroups: number; snapshots: number } }> {
    const { file } = validated;
    const stores: EntityStore[] = ['spaceGroups', 'spaces', 'tabs', 'tabGroups'];
    const { batchId } = await this.lib.commit(async (w) => {
      guard?.();
      for (const store of stores) for (const raw of file[store]) {
        const incoming = stripLocalOnly(store, raw as never) as { id: string; hlc: string };
        this.lib.hlc.receive(incoming.hlc);
        const local = await this.lib.get(store, incoming.id);
        const merged = (local ? mergeEntity(local as never, incoming as never) : { ...localOnlyDefaults(store, incoming), ...incoming }) as Record<string, unknown>;
        // A merge can bring in an older field and leave the entity's own clock where it was. Whatever
        // the sync destinations hold is then out of date, so their marks go and the entity is sent again.
        if (local && JSON.stringify(merged) !== JSON.stringify(local)) delete merged.pushedHlcByBackend;
        w.putRaw(store, merged as never, (local ?? null) as never);
      }
      // validate() checked the file on its own; the merge takes each field by its own clock, so a tab
      // can end up in one Space while its tab group stays in another. Such a tab leaves the group.
      const touchedGroups = new Set(file.tabGroups.map((g) => g.id));
      const check = new Set(file.tabs.map((t) => t.id));
      for (const t of await this.lib.all('tabs')) if (t.tabGroupId && touchedGroups.has(t.tabGroupId)) check.add(t.id);
      for (const id of check) {
        const tab = await w.get('tabs', id);
        if (!tab?.tabGroupId) continue;
        const group = await w.get('tabGroups', tab.tabGroupId);
        if (!group || group.spaceId !== tab.spaceId) w.patch('tabs', tab, { tabGroupId: undefined });
      }
    }, { undoLabel: 'Restore from backup' });
    const snapshots = file.snapshots?.length ? await this.snaps.importAll(file.snapshots as unknown as SnapshotExport[]) : 0;
    return { batchId, counts: { spaceGroups: file.spaceGroups.length, spaces: file.spaces.length, tabs: file.tabs.length, tabGroups: file.tabGroups.length, snapshots } };
  }
}
