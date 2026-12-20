import { LOCK, UNDO_RETENTION_DAYS, createHlcClock, patchChanges, patchChangesSynced, stampNew, stampPatch, type EntityByStore, type EntityStore, type HlcClock, type LibraryView, type TabGroupRecord, type TabRecord } from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { Db, UndoOp, UndoRow } from './db';
import { groupFields, newId, spaceFields, tabFields } from './fields';

type AnyEntity = EntityByStore[EntityStore];
const STORES: EntityStore[] = ['spaceGroups', 'spaces', 'tabs', 'tabGroups'];
const DAY_MS = 86_400_000;

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Buffers the writes of one commit. Nothing reaches IndexedDB until the commit function returns,
 * then every entity, the undo record and the meta keys land in a single transaction.
 */
export class Writer {
  readonly ops = new Map<string, { store: EntityStore; pre: AnyEntity | null; post: AnyEntity }>();
  readonly meta = new Map<string, unknown>();
  constructor(private readonly lib: Library) {}

  private key(store: EntityStore, id: string) {
    return `${store}/${id}`;
  }

  async get<S extends EntityStore>(store: S, id: string): Promise<EntityByStore[S] | undefined> {
    const pending = this.ops.get(this.key(store, id));
    return (pending ? pending.post : await this.lib.get(store, id)) as EntityByStore[S] | undefined;
  }

  create<S extends EntityStore>(store: S, fields: Omit<EntityByStore[S], 'hlc' | 'fieldHlcs'>): EntityByStore[S] {
    const post = stampNew<EntityByStore[S]>(fields, this.lib.hlc.tick());
    this.ops.set(this.key(store, post.id), { store, pre: null, post });
    return post;
  }

  /** Patches an entity; returns it unchanged (and records nothing) when no field differs. */
  patch<S extends EntityStore>(store: S, entity: EntityByStore[S], patch: Partial<EntityByStore[S]>): EntityByStore[S] {
    const k = this.key(store, entity.id);
    const existing = this.ops.get(k);
    const base = (existing?.post ?? entity) as EntityByStore[S];
    // Check before minting a clock: a save that changes nothing must not move the library revision,
    // and neither must a change to fields that belong to this browser profile only.
    if (!patchChanges(base, patch)) return base;
    const post = stampPatch(base, patch, patchChangesSynced(base, patch) ? this.lib.hlc.tick() : base.hlc);
    this.ops.set(k, { store, pre: existing ? existing.pre : entity, post });
    return post;
  }

  /** Writes an entity exactly as given (import of a backup, merge results). */
  putRaw<S extends EntityStore>(store: S, post: EntityByStore[S], pre: EntityByStore[S] | null): void {
    this.ops.set(this.key(store, post.id), { store, pre, post });
  }

  setMeta(key: string, value: unknown): void {
    this.meta.set(key, value);
  }
}

/**
 * Who caused a commit. `user`: a person's action in Tabla. `engine`: Tabla following the browser
 * (autosave, switching, recovery). `sync`: a change that arrived from another device. `ai` and
 * `mcp`: applied on behalf of the AI or an MCP caller.
 */
export type CommitOrigin = 'user' | 'engine' | 'sync' | 'ai' | 'mcp';
export interface CommitOptions {
  /** When set, the commit is recorded in the 7-day undo journal under this label. */
  undoLabel?: string;
  windowContext?: number;
  /** Left out, the commit is the engine's own. */
  origin?: CommitOrigin;
  /** Set on the commit that undoes an earlier batch. */
  undoOf?: string;
  /** For a `sync` commit: where the change came from (`native`, `server`, `gdrive`), so it is not sent back there. */
  syncBackendKey?: string;
}
/** One committed change set, as the listeners (the Mac bridge, the Kosha mirror) see it. */
export interface CommitEvent { ops: Array<{ store: EntityStore; pre: AnyEntity | null; post: AnyEntity }>; origin: CommitOrigin; batchId?: string; undoLabel?: string; undoOf?: string; syncBackendKey?: string }
/** One item a sync destination kept: the clock it was sent at, and the print of its field clocks then. */
export interface PushedAck { store: EntityStore; id: string; hlc: string; clockPrint: string }

export class Library {
  hlc!: HlcClock;
  deviceId = '';
  private changed: { [S in EntityStore]: Map<string, EntityByStore[S]> } = { spaceGroups: new Map(), spaces: new Map(), tabs: new Map(), tabGroups: new Map() };
  /** Called after each commit that wrote an entity, once it is durable. A listener must not throw or commit. */
  readonly commitListeners: Array<(event: CommitEvent) => void> = [];

  constructor(readonly db: Db, private readonly p: Platform) {}

  get deviceId8(): string {
    return this.deviceId.slice(-8).toLowerCase();
  }

  /** Call once the device id is known; seeds the clock past everything already stored. */
  async init(deviceId: string): Promise<void> {
    this.deviceId = deviceId;
    const seed = await this.getMeta<string>('libraryHlc');
    this.hlc = createHlcClock(this.deviceId8, () => this.p.clock.now(), seed);
  }

  getMeta<T>(key: string): Promise<T | undefined> {
    return this.db.get('meta', key) as Promise<T | undefined>;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.db.put('meta', value, key);
  }

  /** Writes several meta values in one transaction: all of them are saved, or none is. */
  async setMetaMany(entries: Record<string, unknown>): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    for (const [key, value] of Object.entries(entries)) void tx.store.put(value, key);
    await tx.done;
  }

  get<S extends EntityStore>(store: S, id: string): Promise<EntityByStore[S] | undefined> {
    return this.db.get(store, id) as Promise<EntityByStore[S] | undefined>;
  }

  all<S extends EntityStore>(store: S): Promise<EntityByStore[S][]> {
    return this.db.getAll(store) as Promise<EntityByStore[S][]>;
  }

  /** Live (state 0) tabs of a Space in display order. */
  async tabsOf(spaceId: string): Promise<TabRecord[]> {
    const rows = await this.db.getAllFromIndex('tabs', 'bySpace', spaceId);
    return rows.filter((t) => t.state === 0).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  }

  async tabGroupsOf(spaceId: string): Promise<TabGroupRecord[]> {
    return (await this.db.getAllFromIndex('tabGroups', 'bySpace', spaceId)).filter((g) => g.state === 0);
  }

  async view(): Promise<LibraryView> {
    const [spaceGroups, spaces, tabs, tabGroups] = await Promise.all([this.all('spaceGroups'), this.all('spaces'), this.all('tabs'), this.all('tabGroups')]);
    const alive = <T extends { state: number }>(rows: T[]) => rows.filter((r) => r.state !== 2);
    return { spaceGroups: alive(spaceGroups), spaces: alive(spaces), tabs: alive(tabs), tabGroups: alive(tabGroups) };
  }

  /** Entities written since the last call, for the next STATE_PATCH. */
  takeChanged(): Partial<LibraryView> {
    const out: Partial<LibraryView> = {};
    for (const store of STORES) {
      if (this.changed[store].size) (out as Record<string, unknown>)[store] = [...this.changed[store].values()];
      this.changed[store].clear();
    }
    return out;
  }

  libraryHlc(): string {
    return this.hlc.last() ?? '';
  }

  /**
   * Runs `fn` under the short global commit lock and writes everything it buffered in one
   * transaction. Not re-entrant: `fn` must not call commit().
   */
  async commit<T>(fn: (w: Writer) => Promise<T> | T, opts: CommitOptions = {}): Promise<{ result: T; batchId?: string }> {
    return this.p.locks.request(LOCK.commit, async () => {
      const w = new Writer(this);
      // Every write mints a clock value. If the work is then refused or fails, or the database does
      // not take the transaction, nothing was written, so the clock goes back too: the library's
      // revision must only move when the library did.
      const clock = this.hlc.state();
      let result!: T;
      let batchId: string | undefined;
      try {
        result = await fn(w);
        if (w.ops.size === 0 && w.meta.size === 0) return { result };
        const now = this.p.clock.now();
        const tx = this.db.transaction(['spaceGroups', 'spaces', 'tabs', 'tabGroups', 'undoJournal', 'meta'], 'readwrite');
        for (const { store, post } of w.ops.values()) void tx.objectStore(store).put(post as never);
        if (opts.undoLabel && w.ops.size) {
          batchId = newId(now); // monotonic, so two commits in one millisecond still list newest first
          const ops: UndoOp[] = [...w.ops.values()].map(({ store, pre, post }) => ({ store, id: post.id, pre: pre as Record<string, unknown> | null, post: post as Record<string, unknown> }));
          const row: UndoRow = { batchId, at: now, expiresAt: now + UNDO_RETENTION_DAYS * DAY_MS, label: opts.undoLabel, ops, windowContext: opts.windowContext };
          void tx.objectStore('undoJournal').put(row);
        }
        for (const [k, v] of w.meta) void tx.objectStore('meta').put(v, k);
        if (w.ops.size) void tx.objectStore('meta').put(this.libraryHlc(), 'libraryHlc');
        await tx.done;
      } catch (err) { this.hlc.restore(clock); throw err; }
      for (const { store, post } of w.ops.values()) (this.changed[store] as Map<string, AnyEntity>).set(post.id, post);
      if (w.ops.size) {
        const event: CommitEvent = { ops: [...w.ops.values()], origin: opts.origin ?? 'engine', batchId, undoLabel: opts.undoLabel, undoOf: opts.undoOf, ...(opts.syncBackendKey ? { syncBackendKey: opts.syncBackendKey } : {}) };
        for (const listener of this.commitListeners) { try { listener(event); } catch (err) { this.p.log('commit listener failed', err); } }
      }
      return { result, batchId };
    });
  }

  /**
   * Forward undo: writes new mutations with fresh clocks, field by field, and only where the
   * current value is still what the original operation left. Fields edited since are skipped.
   */
  async undo(batchId: string, check?: () => void): Promise<{ reverted: number; skipped: number; affectedSpaceIds: string[] } | null> {
    const row = await this.db.get('undoJournal', batchId);
    if (!row || row.undoneAt || row.expiresAt < this.p.clock.now()) return null;
    let reverted = 0;
    let skipped = 0;
    const spaces = new Set<string>();
    await this.commit(async (w) => {
      // The caller's own condition (the revision an approval was given for), tested under the commit lock.
      check?.();
      const changedSince = (cur: Record<string, unknown>, op: UndoOp, fields: string[]) => fields.some((f) => (cur.fieldHlcs as Record<string, string>)[f] !== (op.post.fieldHlcs as Record<string, string>)[f]);
      // First decide which of the Spaces this operation created must stay. A Space that was renamed,
      // recoloured or retyped later is someone's work now. So is one that holds a tab this operation
      // did not create, or one of its own tabs that has since been taken to another page: removing
      // the Space would take that tab out of sight. Such a Space is left whole, with every tab the
      // operation put in it, and never ends up deleted around a tab that is still live.
      const mine = new Map(row.ops.filter((o) => o.store === 'tabs' && o.pre === null).map((o) => [o.id, o]));
      const keptSpaces = new Set<string>();
      for (const op of row.ops) {
        if (op.store !== 'spaces' || op.pre !== null) continue;
        const cur = (await w.get('spaces', op.id)) as Record<string, unknown> | undefined;
        if (!cur) continue;
        const tabs = await this.tabsOf(op.id);
        const worked = tabs.some((t) => { const made = mine.get(t.id); return !made || changedSince(t as unknown as Record<string, unknown>, made, ['url']); });
        if (cur.state !== op.post.state || worked || changedSince(cur, op, ['title', 'color', 'spaceKind', 'groupId'])) keptSpaces.add(op.id);
      }
      for (const op of row.ops) {
        const cur = (await w.get(op.store, op.id)) as Record<string, unknown> | undefined;
        if (!cur) { skipped += 1; continue; }
        const spaceId = op.store === 'spaces' ? op.id : (cur.spaceId as string | undefined);
        if (spaceId) spaces.add(spaceId);
        const patch: Record<string, unknown> = {};
        if (op.pre === null) {
          // The operation created this entity: undo removes it unless it was removed, restored or
          // edited since, or it belongs to a Space that stays (see above).
          let keep = cur.state !== op.post.state;
          if (!keep && op.store === 'spaces') keep = keptSpaces.has(op.id);
          // A created tab that was moved to another Space or now shows another page is someone's work.
          if (!keep && op.store === 'tabs') keep = changedSince(cur, op, ['spaceId', 'url']) || keptSpaces.has(cur.spaceId as string);
          if (keep) skipped += 1;
          else patch.state = 2;
        } else {
          const postClocks = (op.post.fieldHlcs ?? {}) as Record<string, string>;
          const curClocks = (cur.fieldHlcs ?? {}) as Record<string, string>;
          for (const key of Object.keys(op.post)) {
            if (key === 'id' || key === 'hlc' || key === 'fieldHlcs') continue;
            if (same(op.pre[key], op.post[key])) continue;
            // A synced field is untouched only while its clock is still the one this operation set:
            // a later edit that happened to put back the same value (B -> C -> B) is still an edit.
            // Local-only fields carry no clock, so their value is compared.
            const untouched = key in postClocks ? curClocks[key] === postClocks[key] : same(cur[key], op.post[key]);
            if (untouched) patch[key] = op.pre[key];
            else skipped += 1;
          }
          // A tab is never moved back into a Space that has since been deleted: it would vanish from
          // sight. It stays where it is now (and so does its tab group, which belongs to that Space).
          if (op.store === 'tabs' && 'spaceId' in patch) {
            const home = await w.get('spaces', patch.spaceId as string);
            if (!home || home.state === 2) {
              delete patch.spaceId;
              delete patch.tabGroupId;
              skipped += 1;
            }
          }
          // A tab only ever ends up in a live tab group of the Space it ends up in.
          if (op.store === 'tabs' && ('tabGroupId' in patch || 'spaceId' in patch)) {
            const fits = async (groupId: unknown, spaceId: unknown) => {
              const g = typeof groupId === 'string' ? await w.get('tabGroups', groupId) : undefined;
              return !!g && g.state !== 2 && g.spaceId === spaceId;
            };
            // A tab that joined a group in its new Space after the move is someone's later work: it
            // stays there, in that group, instead of being moved back and ungrouped.
            if ('spaceId' in patch && !('tabGroupId' in patch) && (await fits(cur.tabGroupId, cur.spaceId))) {
              delete patch.spaceId;
              skipped += 1;
            }
            const endSpace = 'spaceId' in patch ? patch.spaceId : cur.spaceId;
            // A group is not restored onto a tab that stays in another Space (its move back was skipped).
            if (typeof patch.tabGroupId === 'string' && !(await fits(patch.tabGroupId, endSpace))) {
              delete patch.tabGroupId;
              skipped += 1;
            }
            const endGroup = 'tabGroupId' in patch ? patch.tabGroupId : cur.tabGroupId;
            if (typeof endGroup === 'string' && !(await fits(endGroup, endSpace))) patch.tabGroupId = undefined;
          }
          if (op.store !== 'spaces' && typeof op.pre.spaceId === 'string') spaces.add(op.pre.spaceId);
        }
        if (Object.keys(patch).length) {
          w.patch(op.store, cur as never, patch as never);
          reverted += 1;
        }
      }
    }, { origin: 'user', undoOf: batchId });
    // Read again under the commit lock: ops appended meanwhile (appendUndoOps) are kept, not overwritten.
    await this.p.locks.request(LOCK.commit, async () => {
      const latest = (await this.db.get('undoJournal', batchId)) ?? row;
      await this.db.put('undoJournal', { ...latest, undoneAt: this.p.clock.now() });
    });
    return { reverted, skipped, affectedSpaceIds: [...spaces] };
  }

  /**
   * Records that a sync destination now holds these entities. Compare-and-set: the mark is written
   * only while the entity is still exactly what was sent (same clock, same field clocks). One that
   * changed while the request was in flight, by an edit here or a merge from elsewhere, keeps no
   * mark and is sent again. Marks belong to this profile only: no clock moves and no listener runs.
   */
  async ackPushed(backendKey: string, acks: PushedAck[], print: (entity: AnyEntity) => string): Promise<number> {
    if (acks.length === 0) return 0;
    return this.p.locks.request(LOCK.commit, async () => {
      const tx = this.db.transaction(STORES, 'readwrite');
      let marked = 0;
      for (const ack of acks) {
        const store = tx.objectStore(ack.store);
        const row = (await store.get(ack.id)) as AnyEntity | undefined;
        if (!row || row.hlc !== ack.hlc || print(row) !== ack.clockPrint) continue;
        await store.put({ ...row, pushedHlcByBackend: { ...row.pushedHlcByBackend, [backendKey]: ack.hlc } } as never);
        marked += 1;
      }
      await tx.done;
      return marked;
    });
  }

  /** Forgets what a destination holds, for one store or all: every entity there is then sent again. Nothing else changes. */
  async clearPushed(backendKeys: string[], stores: EntityStore[] = STORES): Promise<void> {
    await this.p.locks.request(LOCK.commit, async () => {
      const tx = this.db.transaction(stores, 'readwrite');
      for (const name of stores) {
        const store = tx.objectStore(name);
        for (const row of (await store.getAll()) as AnyEntity[]) {
          if (!row.pushedHlcByBackend || !backendKeys.some((k) => k in row.pushedHlcByBackend!)) continue;
          const marks = Object.fromEntries(Object.entries(row.pushedHlcByBackend).filter(([k]) => !backendKeys.includes(k)));
          const { pushedHlcByBackend: _dropped, ...rest } = row;
          await store.put({ ...rest, ...(Object.keys(marks).length ? { pushedHlcByBackend: marks } : {}) } as never);
        }
      }
      await tx.done;
    });
  }

  /** Adds entities created as part of an operation to its undo record (adoption saves its tabs in a second commit). */
  async appendUndoOps(batchId: string, ops: UndoOp[]): Promise<void> {
    // Under the commit lock, so it cannot interleave with another read-modify-write of the record.
    await this.p.locks.request(LOCK.commit, async () => {
      const row = await this.db.get('undoJournal', batchId);
      if (row) await this.db.put('undoJournal', { ...row, ops: [...row.ops, ...ops] });
    });
  }

  /** Finished switch logs older than the undo window are dropped, so the log stays small. */
  async pruneWal(): Promise<void> {
    const cutoff = this.p.clock.now() - UNDO_RETENTION_DAYS * DAY_MS;
    const tx = this.db.transaction('wal', 'readwrite');
    for (const row of await tx.store.getAll()) if (row.status !== 'pending' && row.createdAt < cutoff) void tx.store.delete(row.opId);
    await tx.done;
  }

  async listUndo(): Promise<UndoRow[]> {
    const now = this.p.clock.now();
    return (await this.db.getAllFromIndex('undoJournal', 'byAt')).filter((r) => r.expiresAt >= now).reverse();
  }

  /** Drops undo records older than the retention window. Snapshot pruning never touches them. */
  async pruneUndo(): Promise<number> {
    const now = this.p.clock.now();
    const tx = this.db.transaction('undoJournal', 'readwrite');
    let n = 0;
    for (const row of await tx.store.getAll()) if (row.expiresAt < now) { void tx.store.delete(row.batchId); n += 1; }
    await tx.done;
    return n;
  }

  // Entity builders live in ./fields; these aliases keep call sites short.
  spaceFields = spaceFields;
  tabFields = tabFields;
  groupFields = groupFields;
}
