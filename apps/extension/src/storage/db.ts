import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { SCHEMA_VERSION, SchemaVersionError, type Space, type SpaceGroup, type TabGroupRecord, type TabRecord, type SnapshotTab } from '@tabla/shared-schema';

export interface SnapshotRow {
  id: string;
  spaceId: string;
  /** Monotonic per Space; the newest snapshot has the highest seq. */
  seq: number;
  at: number;
  reason: string;
  kind: 'checkpoint' | 'delta';
  /** Full tab list (checkpoint only). */
  tabs?: SnapshotTab[];
  /** Changes since the previous snapshot (delta only). */
  added?: SnapshotTab[];
  removed?: string[];
  /** Tab ids in order after this snapshot (delta only), so order changes survive. */
  order?: string[];
  /** Free-form payload for global snapshots (first-run, import, restore-backup). */
  payload?: unknown;
}

export interface UndoOp { store: 'spaceGroups' | 'spaces' | 'tabs' | 'tabGroups'; id: string; pre: Record<string, unknown> | null; post: Record<string, unknown> }
export interface UndoRow { batchId: string; at: number; expiresAt: number; label: string; ops: UndoOp[]; undoneAt?: number; windowContext?: number }

export interface WalRow {
  opId: string;
  op: 'switch' | 'close-space' | 'move-tabs';
  windowId?: number;
  fromSpaceId?: string;
  toSpaceId?: string;
  /** Tabs this operation itself opened or moved into the window: the only ones recovery may close. */
  createdTabIds?: number[];
  movedInTabIds?: number[];
  status: 'pending' | 'committed' | 'rolled-back' | 'partial';
  createdAt: number;
  note?: string;
}

export interface FrecencyRow { looseUrlKey: string; openCount: number; lastOpenedAt: number }

export interface TablaDb extends DBSchema {
  spaceGroups: { key: string; value: SpaceGroup };
  spaces: { key: string; value: Space };
  tabs: { key: string; value: TabRecord; indexes: { bySpace: string } };
  tabGroups: { key: string; value: TabGroupRecord; indexes: { bySpace: string } };
  versions: { key: string; value: SnapshotRow; indexes: { bySpaceSeq: [string, number] } };
  undoJournal: { key: string; value: UndoRow; indexes: { byAt: number } };
  wal: { key: string; value: WalRow };
  localFrecency: { key: string; value: FrecencyRow };
  meta: { key: string; value: unknown };
}
export type Db = IDBPDatabase<TablaDb>;

/**
 * Opens the database. A database written by a newer Tabla is refused without touching it: the
 * caller shows the message and the data stays as it was.
 */
export async function openTablaDb(name: string): Promise<Db> {
  let db: Db;
  try {
    db = await openDB<TablaDb>(name, 1, {
      upgrade(d) {
        d.createObjectStore('spaceGroups', { keyPath: 'id' });
        d.createObjectStore('spaces', { keyPath: 'id' });
        d.createObjectStore('tabs', { keyPath: 'id' }).createIndex('bySpace', 'spaceId');
        d.createObjectStore('tabGroups', { keyPath: 'id' }).createIndex('bySpace', 'spaceId');
        d.createObjectStore('versions', { keyPath: 'id' }).createIndex('bySpaceSeq', ['spaceId', 'seq']);
        d.createObjectStore('undoJournal', { keyPath: 'batchId' }).createIndex('byAt', 'at');
        d.createObjectStore('wal', { keyPath: 'opId' });
        d.createObjectStore('localFrecency', { keyPath: 'looseUrlKey' });
        d.createObjectStore('meta');
      },
    });
  } catch (err) {
    if ((err as DOMException)?.name === 'VersionError') throw new SchemaVersionError('newer', 'This browser profile\'s Tabla data');
    throw err;
  }
  const stored = await db.get('meta', 'schemaVersion');
  if (typeof stored === 'number' && stored > SCHEMA_VERSION) {
    db.close();
    throw new SchemaVersionError(stored, 'This browser profile\'s Tabla data');
  }
  return db;
}
