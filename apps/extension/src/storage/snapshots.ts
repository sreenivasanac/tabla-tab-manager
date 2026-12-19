import { ulid } from 'ulid';
import { GLOBAL_SNAPSHOT_SPACE_ID, MAX_SNAPSHOTS_GLOBAL, MAX_SNAPSHOTS_PER_SPACE, SNAPSHOT_CHECKPOINT_INTERVAL, SNAPSHOT_COALESCE_DELTA_TABS, SNAPSHOT_COALESCE_MIN, type SnapshotTab, type SnapshotView } from '@tabla/shared-schema';
import type { Db, SnapshotRow } from './db';

const sig = (t: SnapshotTab) => `${t.id}\u0000${t.url}\u0000${t.title}\u0000${t.pinned ? 1 : 0}\u0000${t.tabGroupId ?? ''}`;

/** Replays a run of rows (oldest first, starting at a checkpoint) into the tab list after each. */
function replay(rows: SnapshotRow[]): SnapshotTab[][] {
  const out: SnapshotTab[][] = [];
  let cur: SnapshotTab[] = [];
  for (const row of rows) {
    if (row.kind === 'checkpoint') cur = row.tabs ?? [];
    else {
      const byId = new Map(cur.map((t) => [t.id, t]));
      for (const id of row.removed ?? []) byId.delete(id);
      for (const t of row.added ?? []) byId.set(t.id, t);
      cur = (row.order ?? [...byId.keys()]).map((id) => byId.get(id)).filter((t): t is SnapshotTab => !!t);
    }
    out.push(cur);
  }
  return out;
}

/**
 * Local history of a Space's tabs: a full checkpoint every 25 snapshots with small deltas between.
 * Autosave writes at most one snapshot per 5 minutes unless 3 or more tabs changed; explicit events
 * (switch, close, import, restore) always write. Each Space keeps 500; the library keeps 500 more.
 */
export class Snapshots {
  constructor(private readonly db: Db) {}

  private rows(spaceId: string): Promise<SnapshotRow[]> {
    return this.db.getAllFromIndex('versions', 'bySpaceSeq', IDBKeyRange.bound([spaceId, 0], [spaceId, Number.MAX_SAFE_INTEGER]));
  }

  /** Records the Space's tabs. Returns the snapshot id, or null when coalesced away or unchanged. */
  async record(spaceId: string, tabs: SnapshotTab[], reason: string, now: number, explicit = false): Promise<string | null> {
    const rows = await this.rows(spaceId);
    const last = rows.at(-1);
    let kind: SnapshotRow['kind'] = 'checkpoint';
    let added: SnapshotTab[] = [];
    let removed: string[] = [];
    if (last) {
      const start = rows.findLastIndex((r) => r.kind === 'checkpoint');
      const prev = replay(rows.slice(start)).at(-1) ?? [];
      const prevSig = new Map(prev.map((t) => [t.id, sig(t)]));
      const nextIds = new Set(tabs.map((t) => t.id));
      added = tabs.filter((t) => prevSig.get(t.id) !== sig(t));
      removed = prev.filter((t) => !nextIds.has(t.id)).map((t) => t.id);
      const reordered = added.length === 0 && removed.length === 0 && prev.some((t, i) => tabs[i]?.id !== t.id);
      if (added.length === 0 && removed.length === 0 && !reordered) return null;
      const delta = added.length + removed.length;
      if (!explicit && now - last.at < SNAPSHOT_COALESCE_MIN * 60_000 && delta < SNAPSHOT_COALESCE_DELTA_TABS) return null;
      if (rows.length - start < SNAPSHOT_CHECKPOINT_INTERVAL) kind = 'delta';
    }
    const row: SnapshotRow = { id: ulid(now), spaceId, seq: (last?.seq ?? 0) + 1, at: now, reason, kind, ...(kind === 'checkpoint' ? { tabs } : { added, removed, order: tabs.map((t) => t.id) }) };
    await this.db.put('versions', row);
    await this.prune(spaceId, [...rows, row], MAX_SNAPSHOTS_PER_SPACE);
    return row.id;
  }

  /** Library-level snapshot (first-run, import, restore-backup): always a self-contained row. */
  async recordGlobal(reason: string, payload: unknown, now: number): Promise<string> {
    const rows = await this.rows(GLOBAL_SNAPSHOT_SPACE_ID);
    const row: SnapshotRow = { id: ulid(now), spaceId: GLOBAL_SNAPSHOT_SPACE_ID, seq: (rows.at(-1)?.seq ?? 0) + 1, at: now, reason, kind: 'checkpoint', tabs: [], payload };
    await this.db.put('versions', row);
    await this.prune(GLOBAL_SNAPSHOT_SPACE_ID, [...rows, row], MAX_SNAPSHOTS_GLOBAL);
    return row.id;
  }

  /** Oldest rows go first. The new oldest row is rewritten as a checkpoint so its chain stays whole. */
  private async prune(spaceId: string, rows: SnapshotRow[], max: number): Promise<void> {
    const excess = rows.length - max;
    if (excess <= 0) return;
    const keepFirst = rows[excess]!;
    const tx = this.db.transaction('versions', 'readwrite');
    if (keepFirst.kind === 'delta') {
      const start = rows.slice(0, excess + 1).findLastIndex((r) => r.kind === 'checkpoint');
      const tabs = replay(rows.slice(start, excess + 1)).at(-1) ?? [];
      void tx.store.put({ id: keepFirst.id, spaceId, seq: keepFirst.seq, at: keepFirst.at, reason: keepFirst.reason, kind: 'checkpoint', tabs });
    }
    for (const r of rows.slice(0, excess)) void tx.store.delete(r.id);
    await tx.done;
  }

  /** Every snapshot of a Space with its full tab list, newest first. */
  async list(spaceId: string, limit = MAX_SNAPSHOTS_PER_SPACE): Promise<SnapshotView[]> {
    const rows = await this.rows(spaceId);
    const states = replay(rows);
    return rows.map((r, i) => ({ id: r.id, spaceId, at: r.at, reason: r.reason, tabs: states[i]! })).reverse().slice(0, limit);
  }

  async get(spaceId: string, snapshotId: string): Promise<SnapshotView | undefined> {
    return (await this.list(spaceId)).find((s) => s.id === snapshotId);
  }

  async count(spaceId: string): Promise<number> {
    return this.db.countFromIndex('versions', 'bySpaceSeq', IDBKeyRange.bound([spaceId, 0], [spaceId, Number.MAX_SAFE_INTEGER]));
  }

  async globalRows(): Promise<SnapshotRow[]> {
    return this.rows(GLOBAL_SNAPSHOT_SPACE_ID);
  }
}
