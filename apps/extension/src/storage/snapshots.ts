import { ulid } from 'ulid';
import { GLOBAL_SNAPSHOT_SPACE_ID, MAX_SNAPSHOTS_GLOBAL, MAX_SNAPSHOTS_PER_SPACE, SNAPSHOT_COALESCE_DELTA_TABS, SNAPSHOT_COALESCE_MIN, type SnapshotTab, type SnapshotTabGroup, type SnapshotView } from '@tabla/shared-schema';
import type { Db, SnapshotRow } from './db';

const sig = (t: SnapshotTab) => `${t.id}\u0000${t.url}\u0000${t.title}\u0000${t.pinned ? 1 : 0}\u0000${t.tabGroupId ?? ''}\u0000${t.splitViewPairId ?? ''}`;
const view = (r: SnapshotRow): SnapshotView => ({ id: r.id, spaceId: r.spaceId, at: r.createdAt, reason: r.reason, activeTabId: r.activeTabId, tabGroups: r.tabGroups, tabs: r.tabs });

/** A snapshot as it travels in a backup file: the stored row without its per-profile sequence number. */
export type SnapshotExport = Omit<SnapshotRow, 'seq' | 'payload'>;

export interface SnapshotInput { tabs: SnapshotTab[]; tabGroups?: SnapshotTabGroup[]; activeTabId?: string | null }

/**
 * Local history of a Space's tabs. Every snapshot is a complete record of its own (tabs, tab
 * groups, active tab), so the oldest ones can be dropped without touching the rest. Autosave writes
 * at most one per 5 minutes unless 3 or more tabs changed; explicit events (switch, close, import,
 * restore) always write. Each Space keeps 500; the library keeps 100 of its own.
 */
export class Snapshots {
  constructor(private readonly db: Db) {}

  private rows(spaceId: string): Promise<SnapshotRow[]> {
    return this.db.getAllFromIndex('versions', 'bySpaceSeq', IDBKeyRange.bound([spaceId, 0], [spaceId, Number.MAX_SAFE_INTEGER]));
  }

  /** Records the Space as it is. Returns the snapshot id, or null when coalesced away or unchanged. */
  async record(spaceId: string, input: SnapshotInput, reason: string, now: number, explicit = false): Promise<string | null> {
    const { tabs } = input;
    const rows = await this.rows(spaceId);
    const last = rows.at(-1);
    if (last) {
      const prevSig = new Map(last.tabs.map((t) => [t.id, sig(t)]));
      const nextIds = new Set(tabs.map((t) => t.id));
      const changed = tabs.filter((t) => prevSig.get(t.id) !== sig(t)).length + last.tabs.filter((t) => !nextIds.has(t.id)).length;
      const reordered = changed === 0 && last.tabs.some((t, i) => tabs[i]?.id !== t.id);
      if (changed === 0 && !reordered) return null;
      if (!explicit && now - last.createdAt < SNAPSHOT_COALESCE_MIN * 60_000 && changed < SNAPSHOT_COALESCE_DELTA_TABS) return null;
    }
    const row: SnapshotRow = { id: ulid(now), spaceId, seq: (last?.seq ?? 0) + 1, createdAt: now, reason, activeTabId: input.activeTabId ?? null, tabGroups: input.tabGroups ?? [], tabs };
    await this.db.put('versions', row);
    await this.prune([...rows, row], MAX_SNAPSHOTS_PER_SPACE);
    return row.id;
  }

  /** Library-level snapshot (first-run, import, restore-backup). */
  async recordGlobal(reason: string, payload: unknown, now: number): Promise<string> {
    const rows = await this.rows(GLOBAL_SNAPSHOT_SPACE_ID);
    const row: SnapshotRow = { id: ulid(now), spaceId: GLOBAL_SNAPSHOT_SPACE_ID, seq: (rows.at(-1)?.seq ?? 0) + 1, createdAt: now, reason, activeTabId: null, tabGroups: [], tabs: [], payload };
    await this.db.put('versions', row);
    await this.prune([...rows, row], MAX_SNAPSHOTS_GLOBAL);
    return row.id;
  }

  /** Oldest rows go first. */
  private async prune(rows: SnapshotRow[], max: number): Promise<void> {
    const excess = rows.length - max;
    if (excess <= 0) return;
    const tx = this.db.transaction('versions', 'readwrite');
    for (const r of rows.slice(0, excess)) void tx.store.delete(r.id);
    await tx.done;
  }

  /** Snapshots of a Space, newest first. */
  async list(spaceId: string, limit = MAX_SNAPSHOTS_PER_SPACE): Promise<SnapshotView[]> {
    return (await this.rows(spaceId)).map(view).reverse().slice(0, limit);
  }

  async get(spaceId: string, snapshotId: string): Promise<SnapshotView | undefined> {
    const row = await this.db.get('versions', snapshotId);
    return row && row.spaceId === spaceId ? view(row) : undefined;
  }

  async count(spaceId: string): Promise<number> {
    return this.db.countFromIndex('versions', 'bySpaceSeq', IDBKeyRange.bound([spaceId, 0], [spaceId, Number.MAX_SAFE_INTEGER]));
  }

  async globalRows(): Promise<SnapshotRow[]> {
    return this.rows(GLOBAL_SNAPSHOT_SPACE_ID);
  }

  /** Every per-Space snapshot, for a backup that was asked to include history. */
  async exportAll(): Promise<SnapshotExport[]> {
    return (await this.db.getAll('versions')).filter((r) => r.spaceId !== GLOBAL_SNAPSHOT_SPACE_ID)
      .map((r) => ({ id: r.id, spaceId: r.spaceId, createdAt: r.createdAt, reason: r.reason, activeTabId: r.activeTabId, tabGroups: r.tabGroups, tabs: r.tabs }));
  }

  /** Adds snapshots from a backup that this profile does not have yet, then applies the per-Space cap. */
  async importAll(snapshots: SnapshotExport[]): Promise<number> {
    const bySpace = new Map<string, SnapshotExport[]>();
    for (const s of snapshots) bySpace.set(s.spaceId, [...(bySpace.get(s.spaceId) ?? []), s]);
    let added = 0;
    for (const [spaceId, incoming] of bySpace) {
      const rows = await this.rows(spaceId);
      const have = new Set(rows.map((r) => r.id));
      const fresh = incoming.filter((s) => !have.has(s.id));
      if (fresh.length === 0) continue;
      // Order by time, then renumber, so "newest" stays right whichever profile a snapshot came from.
      const merged = [...rows, ...fresh.map((s) => ({ ...s, seq: 0 }) as SnapshotRow)].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
      const tx = this.db.transaction('versions', 'readwrite');
      merged.forEach((r, i) => { r.seq = i + 1; void tx.store.put(r); });
      await tx.done;
      await this.prune(merged, MAX_SNAPSHOTS_PER_SPACE);
      added += fresh.length;
    }
    return added;
  }
}
