import { FolderSyncV1, GDRIVE_COMPACT_LINES, SCHEMA_VERSION, type SyncItem, type SyncPullResponse, type SyncPushRequest, type SyncPushResponse } from '@tabla/shared-schema';
import { SyncAuthError, SyncHttpError, type SyncBackend } from '../types';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
interface DriveFile { id: string; name: string; md5Checksum?: string }
/** Where this device stopped reading another device's files. */
interface DeviceCursor { snapMd5?: string; opsMd5?: string; head?: string; line: number }
type Cursor = Record<string, DeviceCursor>;

export interface DriveContext {
  fetch: Fetch;
  /** `https://www.googleapis.com` in production. */
  apiBase: string;
  /** A valid access token, refreshed silently when it is about to run out (or when `renew` asks). Throws SyncAuthError when the person must sign in again. */
  token(renew?: boolean): Promise<string>;
  deviceId: string;
  label(): string;
  now(): number;
  clientId: string;
  /** Everything this device holds, as sync items (encrypted when the person turned that on): the content of its snapshot. */
  snapshotItems(): Promise<{ items: SyncItem[]; libraryHlc: string }>;
  /** Called synchronously immediately before each Drive write request (POST/PATCH), after any await. Throwing aborts the write. */
  beforeWrite?: () => void;
  compactLines?: number;
}

const opsName = (deviceId: string) => `ops/${deviceId}.jsonl`;
const snapName = (deviceId: string) => `snapshots/${deviceId}-latest.json`;
const MANIFEST = 'manifest.json';
/** Cursor entry that says "this device's own files were there": when they are gone, the folder was emptied. Not a device id (those are ULIDs). */
const SELF = '@self';

/**
 * Google Drive's hidden app folder, in the same layout the Mac folder sync uses (`FolderSyncV1`):
 * each device appends only to its own `ops/<deviceId>.jsonl` and replaces only its own
 * `snapshots/<deviceId>-latest.json`, so no device ever overwrites another's file. Merging is done
 * by every reader, field by field; Drive itself never decides a conflict.
 */
export class GoogleDriveAppDataAdapter implements SyncBackend {
  readonly key = 'gdrive' as const;
  readonly scopeId = 'appDataFolder';
  readonly accountId: string;
  /** This device's ops file as last written, so appending does not download it each time. */
  private ownOps: string | undefined;
  private ids = new Map<string, string>();

  constructor(private readonly ctx: DriveContext) { this.accountId = ctx.clientId; }

  private async call(path: string, init: RequestInit = {}, isWrite = false): Promise<Response> {
    const send = async (token: string) => {
      // Checked synchronously with no await between the check and fetch(), outside the network catch so a pause error propagates.
      if (isWrite) this.ctx.beforeWrite?.();
      try {
        return await this.ctx.fetch(`${this.ctx.apiBase}${path}`, { ...init, credentials: 'omit', cache: 'no-store', headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) } });
      } catch { throw new SyncHttpError(0, 'Google Drive could not be reached.'); }
    };
    let res = await send(await this.ctx.token());
    // A token Google no longer takes (revoked, or expired early) is renewed once, without showing anything.
    if (res.status === 401) res = await send(await this.ctx.token(true));
    if (res.status === 401) throw new SyncAuthError('Google signed Tabla out.');
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw new SyncHttpError(res.status, `Google Drive answered ${res.status}.`, Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined);
    }
    return res;
  }

  private async list(): Promise<Map<string, DriveFile>> {
    const files = new Map<string, DriveFile>();
    // What is listed now is what exists: an id remembered for a file that was since deleted is forgotten.
    const ids = new Map<string, string>();
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '1000', fields: 'nextPageToken,files(id,name,md5Checksum)', ...(pageToken ? { pageToken } : {}) });
      const page = (await (await this.call(`/drive/v3/files?${q}`)).json()) as { files?: DriveFile[]; nextPageToken?: string };
      for (const f of page.files ?? []) { files.set(f.name, f); ids.set(f.name, f.id); }
      pageToken = page.nextPageToken;
    } while (pageToken);
    this.ids = ids;
    // This device's ops file is gone (the app folder was emptied): what was cached of it is too.
    if (!files.has(opsName(this.ctx.deviceId))) this.ownOps = undefined;
    return files;
  }

  private async read(file: DriveFile): Promise<string> {
    return (await this.call(`/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`)).text();
  }

  /** Replaces a file's content, creating the file in the app folder first when it is new. */
  private async write(name: string, content: string, type: string): Promise<void> {
    let id = this.ids.get(name);
    if (!id) {
      const made = (await (await this.call('/drive/v3/files?fields=id', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, parents: ['appDataFolder'] }) }, true)).json()) as { id: string };
      id = made.id;
      this.ids.set(name, id);
    }
    await this.call(`/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media`, { method: 'PATCH', headers: { 'content-type': type }, body: content }, true);
  }

  async pull(cursor: string | undefined): Promise<SyncPullResponse> {
    const seen = parseCursor(cursor);
    const files = await this.list();
    const items: SyncItem[] = [];
    const next: Cursor = {};
    if (files.has(opsName(this.ctx.deviceId)) || files.has(snapName(this.ctx.deviceId))) next[SELF] = { line: 0 };
    const devices = new Set<string>();
    for (const name of files.keys()) {
      const m = /^ops\/(.+)\.jsonl$/.exec(name) ?? /^snapshots\/(.+)-latest\.json$/.exec(name);
      if (m && m[1] !== this.ctx.deviceId) devices.add(m[1]!);
    }
    for (const device of devices) {
      const cur: DeviceCursor = { ...(seen[device] ?? { line: 0 }) };
      const snap = files.get(snapName(device));
      // A snapshot never seen in this form: read it whole. It holds everything the device had when
      // it folded its ops file into it, so the ops are read from their start again as well.
      if (snap && (snap.md5Checksum === undefined || snap.md5Checksum !== cur.snapMd5)) {
        const parsed = FolderSyncV1.shape.snapshot.safeParse(safeJson(await this.read(snap)));
        if (parsed.success) items.push(...parsed.data.items);
        cur.snapMd5 = snap.md5Checksum;
        cur.line = 0;
        cur.head = undefined;
      }
      const ops = files.get(opsName(device));
      if (ops && (ops.md5Checksum === undefined || ops.md5Checksum !== cur.opsMd5)) {
        const lines = (await this.read(ops)).split('\n').filter((l) => l.trim());
        const head = lines[0] === undefined ? '' : headOf(lines[0]);
        // The file was started again (its first line changed, or it is shorter than what was read):
        // everything in it is new.
        const from = head === cur.head && lines.length >= cur.line ? cur.line : 0;
        for (const line of lines.slice(from)) {
          const op = FolderSyncV1.shape.op.safeParse(safeJson(line)); // a damaged line is skipped, never written
          if (op.success) items.push(op.data.item);
        }
        cur.line = lines.length;
        cur.head = head;
        cur.opsMd5 = ops.md5Checksum;
      }
      next[device] = cur;
    }
    return { schemaVersion: SCHEMA_VERSION, serverCursor: JSON.stringify(next), hasMore: false, isEmptyStore: files.size === 0, items };
  }

  async push(request: SyncPushRequest): Promise<SyncPushResponse> {
    if (this.ownOps === undefined) {
      const mine = (await this.list()).get(opsName(this.ctx.deviceId));
      this.ownOps = mine ? await this.read(mine) : '';
    }
    const lines = request.items.map((item) => JSON.stringify({ deviceId: this.ctx.deviceId, hlc: item.hlc, item }));
    const appended = this.ownOps + lines.map((l) => `${l}\n`).join('');
    await this.write(opsName(this.ctx.deviceId), appended, 'application/x-ndjson');
    this.ownOps = appended;
    if (appended.split('\n').length - 1 > (this.ctx.compactLines ?? GDRIVE_COMPACT_LINES)) await this.compact();
    await this.touchManifest();
    return { accepted: request.items.length, serverCursor: request.baseServerCursor ?? '{}', rejected: [], conflicts: [] };
  }

  /**
   * Folds this device's ops into its snapshot. The snapshot is written first: a reader that sees the
   * new snapshot but still the old ops file only reads some items twice, which merging ignores.
   */
  /** Rewrites this device's files now (see compact). Used when the form of every item changes: nothing of the old form stays in them. */
  async rewriteOwn(): Promise<void> {
    await this.list();
    await this.compact();
  }

  private async compact(): Promise<void> {
    const { items, libraryHlc } = await this.ctx.snapshotItems();
    await this.write(snapName(this.ctx.deviceId), JSON.stringify({ schemaVersion: SCHEMA_VERSION, deviceId: this.ctx.deviceId, libraryHlc, writtenAt: this.ctx.now(), items }), 'application/json');
    await this.write(opsName(this.ctx.deviceId), '', 'application/x-ndjson');
    this.ownOps = '';
  }

  private async touchManifest(): Promise<void> {
    const file = (await this.list()).get(MANIFEST);
    const current = file ? FolderSyncV1.shape.manifest.safeParse(safeJson(await this.read(file))) : undefined;
    const devices = current?.success ? current.data.devices : {};
    await this.write(MANIFEST, JSON.stringify({ schemaVersion: SCHEMA_VERSION, devices: { ...devices, [this.ctx.deviceId]: { label: this.ctx.label(), lastSeenAt: this.ctx.now() } } }), 'application/json');
  }

  /**
   * The app folder was emptied, or belongs to another account (the person removed Tabla's data in
   * Google's settings, or signed in as someone else): files this device had seen, its own included,
   * are not there any more. Everything is then sent again.
   */
  lostData(cursor: string, page: SyncPullResponse): boolean {
    const [before, after] = [parseCursor(cursor), parseCursor(page.serverCursor)];
    return (SELF in before && !(SELF in after)) || (page.isEmptyStore && Object.keys(before).length > 0);
  }
}

function safeJson(text: string): unknown { try { return JSON.parse(text); } catch { return undefined; } }
function parseCursor(cursor: string | undefined): Cursor {
  const v = cursor ? safeJson(cursor) : undefined;
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Cursor) : {};
}
/** What identifies the start of an ops file: its first line's clock and length. */
function headOf(line: string): string {
  const op = safeJson(line) as { hlc?: string } | undefined;
  return `${op?.hlc ?? ''}/${line.length}`;
}
