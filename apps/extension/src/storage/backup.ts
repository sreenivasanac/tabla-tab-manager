import {
  ALARM, BACKUP_DAILY_RETENTION, BACKUP_INTERVAL_MIN, BRAND, BackupFileV1, SCHEMA_VERSION, UNINSTALL_URL_MAX, assertSchemaVersion, mergeEntity,
  type BackupFile, type BackupStatus, type EntityStore,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { Library } from './library';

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

/**
 * Hourly backup to the Downloads folder. Each run writes the previous good payload to
 * prev-good.json, then the new one to latest.json, and once a day a dated copy (14 kept). The
 * cached "last good" payload only advances when latest.json finishes, so an interrupted write can
 * never leave both files bad. After an interruption the hourly run pauses instead of re-prompting.
 */
export class BackupManager {
  private waiters = new Map<number, (state: 'complete' | 'interrupted') => void>();
  /** Downloads that finished before their waiter was registered (a small file can finish at once). */
  private finished = new Map<number, 'complete' | 'interrupted'>();
  private running: Promise<BackupStatus> | undefined;

  constructor(private readonly p: Platform, private readonly lib: Library, private readonly ctx: { profileLabel(): string; status(): BackupStatus; setStatus(s: BackupStatus): Promise<void> }) {}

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

  async payload(): Promise<BackupFile> {
    const [spaceGroups, spaces, tabs, tabGroups] = await Promise.all([this.lib.all('spaceGroups'), this.lib.all('spaces'), this.lib.all('tabs'), this.lib.all('tabGroups')]);
    return { schemaVersion: SCHEMA_VERSION, app: 'tabla', exportedAt: this.p.clock.now(), deviceId8: this.lib.deviceId8, profileLabel: this.ctx.profileLabel(), spaceGroups, spaces, tabs, tabGroups };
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
      const state = this.finished.get(id) ?? (await new Promise<'complete' | 'interrupted'>((resolve) => {
        this.waiters.set(id, resolve);
        timer = this.p.clock.setTimeout(() => resolve('interrupted'), 60_000);
      }));
      this.p.clock.clearTimeout(timer);
      this.waiters.delete(id);
      this.finished.delete(id);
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
    const valid = BackupFileV1.safeParse(payload);
    if (!valid.success) {
      const bad: BackupStatus = { ...before, state: 'interrupted', error: 'Tabla found data it could not write to a backup safely. The previous backup files were left as they are.' };
      await this.ctx.setStatus(bad);
      return bad;
    }
    const json = JSON.stringify(payload);
    await this.ctx.setStatus({ ...before, state: 'running' });
    // Hide Chrome's download bubble only for the duration of our own writes.
    await dl.setUiOptions({ enabled: false }).catch(() => undefined);
    let status: BackupStatus;
    try {
      const prev = await this.lib.getMeta<string>('lastGoodBackupBlob');
      const ids: number[] = [];
      // prev-good.json first; if it cannot be written, latest.json (still the good copy on disk) is not touched.
      let prevOk = true;
      if (prev) { const r = await this.write('prev-good.json', prev); ids.push(r.id); prevOk = r.ok; }
      const latest = prevOk ? await this.write('latest.json', json) : { id: -1, ok: false };
      if (latest.id >= 0) ids.push(latest.id);
      if (!latest.ok) {
        status = { ...before, state: 'interrupted', error: 'Chrome did not finish saving the backup. If "Ask where to save each file" is on, turn it off or back up manually.' };
      } else {
        const item = (await dl.search({ id: latest.id }))[0];
        const now = this.p.clock.now();
        await this.lib.setMeta('lastGoodBackupBlob', json);
        await this.lib.setMeta('lastExternalBackupAt', now);
        const path = item?.filename?.replace(/[\\/]latest\.json$/, '');
        status = { state: 'ok', lastAt: now, path, bytes: json.length, priorFolders: before.priorFolders };
        await this.daily(json, now);
      }
      // Keep chrome://downloads clean; the files themselves stay on disk.
      for (const id of ids) await dl.erase({ id }).catch(() => undefined);
    } catch (err) {
      // The download call itself was refused: report it instead of staying "Backing up…" for ever.
      status = { ...before, state: 'interrupted', error: `Chrome refused to save the backup (${String((err as Error)?.message ?? err)}).` };
    } finally {
      await dl.setUiOptions({ enabled: true }).catch(() => undefined);
    }
    await this.ctx.setStatus(status);
    return status;
  }

  /** One dated file per calendar day; older ones beyond the retention are removed best-effort. */
  private async daily(json: string, now: number): Promise<void> {
    const list = (await this.lib.getMeta<DailyEntry[]>('dailyBackups')) ?? [];
    const today = dayOf(now);
    if (list.some((d) => d.date === today)) return;
    const r = await this.write(`${today}.json`, json);
    if (!r.ok) return;
    list.push({ date: today, downloadId: r.id });
    while (list.length > BACKUP_DAILY_RETENTION) {
      const old = list.shift()!;
      // The dated entries stay in Chrome's download list until now: removeFile needs them there.
      await this.p.chrome.downloads.removeFile(old.downloadId).catch(() => undefined);
      await this.p.chrome.downloads.erase({ id: old.downloadId }).catch(() => undefined);
    }
    await this.lib.setMeta('dailyBackups', list);
  }

  /**
   * Restores a backup by merging it into the library field by field (HLC), so restoring an older
   * file never overwrites newer local edits, and restoring into an empty profile gives it back whole.
   */
  async restore(rawJson: string): Promise<{ batchId?: string; counts: { spaceGroups: number; spaces: number; tabs: number; tabGroups: number } }> {
    let data: unknown;
    try { data = JSON.parse(rawJson); } catch { throw new Error('This file is not valid JSON.'); }
    assertSchemaVersion(data, 'This backup');
    const parsed = BackupFileV1.safeParse(data);
    if (!parsed.success) throw new InvalidBackupError('This is not a Tabla backup file, or it is damaged. Nothing was changed.');
    const file = parsed.data;
    // Every tab and tab group must belong to a Space that exists in the file or here already;
    // otherwise a newer clock in the file could move a good local tab out of sight.
    const known = new Set([...file.spaces.map((s) => s.id), ...(await this.lib.all('spaces')).map((s) => s.id)]);
    const stray = [...file.tabs, ...file.tabGroups].filter((x) => !known.has(x.spaceId)).length;
    if (stray > 0) throw new InvalidBackupError(`This backup is damaged: ${stray} of its tabs belong to a space that is not in the file. Nothing was changed.`);
    const groups = new Set([...file.tabGroups.map((g) => g.id), ...(await this.lib.all('tabGroups')).map((g) => g.id)]);
    const ungrouped = file.tabs.filter((t) => t.tabGroupId && !groups.has(t.tabGroupId)).length;
    const ids = [...file.spaceGroups, ...file.spaces, ...file.tabs, ...file.tabGroups].map((x) => x.id);
    if (ungrouped > 0 || new Set(ids).size !== ids.length) throw new InvalidBackupError('This backup is damaged: it has repeated ids or tabs in a tab group that is not in the file. Nothing was changed.');
    const stores: EntityStore[] = ['spaceGroups', 'spaces', 'tabs', 'tabGroups'];
    const { batchId } = await this.lib.commit(async (w) => {
      for (const store of stores) for (const incoming of file[store]) {
        this.lib.hlc.receive(incoming.hlc);
        const local = await this.lib.get(store, incoming.id);
        w.putRaw(store, (local ? mergeEntity(local as never, incoming as never) : incoming) as never, (local ?? null) as never);
      }
    }, { undoLabel: 'Restore from backup' });
    return { batchId, counts: { spaceGroups: file.spaceGroups.length, spaces: file.spaces.length, tabs: file.tabs.length, tabGroups: file.tabGroups.length } };
  }
}
