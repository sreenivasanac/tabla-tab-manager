import {
  ALARM, BACKUP_DAILY_RETENTION, BACKUP_INTERVAL_MIN, BRAND, BackupFileV1, SCHEMA_VERSION, UNINSTALL_URL_MAX, assertSchemaVersion, mergeEntity,
  type BackupFile, type BackupStatus, type EntityStore,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { Library } from './library';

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
    if (enabled) await this.p.chrome.alarms.create(ALARM.backup, { delayInMinutes: BACKUP_INTERVAL_MIN, periodInMinutes: BACKUP_INTERVAL_MIN });
    else await this.p.chrome.alarms.clear(ALARM.backup);
    await this.p.chrome.runtime.setUninstallURL(uninstallUrl(this.ctx.profileLabel(), this.lib.deviceId8));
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
      const state = this.finished.get(id) ?? (await new Promise<'complete' | 'interrupted'>((resolve) => {
        this.waiters.set(id, resolve);
        this.p.clock.setTimeout(() => resolve('interrupted'), 60_000);
      }));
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
    const json = JSON.stringify(await this.payload());
    await this.ctx.setStatus({ ...before, state: 'running' });
    // Hide Chrome's download bubble only for the duration of our own writes.
    await dl.setUiOptions({ enabled: false }).catch(() => undefined);
    let status: BackupStatus;
    try {
      const prev = await this.lib.getMeta<string>('lastGoodBackupBlob');
      const ids: number[] = [];
      if (prev) { const r = await this.write('prev-good.json', prev); ids.push(r.id); }
      const latest = await this.write('latest.json', json);
      ids.push(latest.id);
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
    const file = BackupFileV1.parse(data);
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
