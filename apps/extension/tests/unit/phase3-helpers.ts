import type { SyncItem } from '@tabla/shared-schema';
import { installed, rpc, type World } from './harness';

export const SERVER = 'https://sync.example.com';
export const SERVER_TOKEN = 'synthetic-sync-token';
export const DRIVE_API = 'https://drive.example.com';
export const DRIVE_AUTH = 'https://accounts.example.com/auth';
export const DRIVE_CLIENT = 'synthetic-client.apps.googleusercontent.com';

interface Row { item: SyncItem; deviceId: string; seq: number }
export interface Recorded { method: string; path: string; body: any; raw: string; auth: string | undefined }
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const keyOf = (i: { entityType: string; entityId: string }) => `${i.entityType}/${i.entityId}`;

/**
 * The sync server's rules in memory: one growing sequence, and a push that has not seen another
 * device's change gets it back as a conflict. Written from docs/ARCHITECTURE.md and the Rust tests,
 * not from the extension's code, so the two are checked against each other.
 */
export class FakeSyncServer {
  seq = 0;
  rows = new Map<string, Row>();
  shares = new Map<string, { shareId: string; ciphertext: unknown; passcode?: string; createdAt: number; expiresAt: number | null; revokedAt?: number }>();
  requests: Recorded[] = [];
  /** Answer every request with this status instead (and this Retry-After). */
  fail: { status: number; retryAfter?: string; times?: number } | undefined;
  offline = false;
  /** Codes to reject items with, by entity id. */
  reject = new Map<string, 'invalid' | 'too_large' | 'schema'>();
  /** Called while a push is "in flight": after it was received, before it is answered. */
  onPush: ((body: any) => Promise<void> | void) | undefined;
  onPull: (() => Promise<void> | void) | undefined;
  now = 1_766_000_000_000;
  /** Which database this is. A server that was reset is a new one, whatever its sequence says. */
  storeId = `store-${Math.random().toString(36).slice(2)}`;
  private tokens = 0;

  /** The database is replaced by an empty one, as when its file is deleted. */
  reset(): void { this.rows.clear(); this.seq = 0; this.storeId = `store-${Math.random().toString(36).slice(2)}`; }

  /** `origin`: where this server lives. Two servers in one test get two origins. */
  constructor(readonly origin: string = SERVER) {}

  attach(w: World): void {
    const prev = w.fx.fetchHandler;
    w.fx.fetchHandler = (url, init) => (url.startsWith(`${this.origin}/`) ? this.handle(url, init) : prev ? prev(url, init) : Promise.reject(new TypeError('Failed to fetch')));
  }

  pushes(): Recorded[] { return this.requests.filter((r) => r.path === '/api/v1/sync/push'); }
  /** The item the server holds for an entity, loosely typed so a test can read into its payload. */
  stored(entityId: string): any { return [...this.rows.values()].find((r) => r.item.entityId === entityId)?.item; }

  async handle(url: string, init?: RequestInit): Promise<Response> {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const raw = typeof init?.body === 'string' ? init.body : '';
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    const body = raw ? JSON.parse(raw) : undefined;
    this.requests.push({ method, path: u.pathname, body, raw, auth });
    if (this.offline) throw new TypeError('Failed to fetch');
    if (this.fail && (this.fail.times === undefined || this.fail.times-- > 0)) return json(this.fail.status, { error: 'x', message: `status ${this.fail.status}` }, this.fail.retryAfter ? { 'retry-after': this.fail.retryAfter } : {});
    if (auth !== `Bearer ${SERVER_TOKEN}`) return json(401, { error: 'unauthorized', message: 'A valid access token is required.' });
    if (u.pathname === '/api/v1/sync/pull') {
      await this.onPull?.();
      const cursor = Number(u.searchParams.get('cursor') ?? '0');
      const limit = Number(u.searchParams.get('limit') ?? '500');
      const after = [...this.rows.values()].filter((r) => r.seq > cursor).sort((a, b) => a.seq - b.seq);
      const page = after.slice(0, limit);
      const hasMore = after.length > limit;
      return json(200, { schemaVersion: 1, serverCursor: String(hasMore ? page[page.length - 1]!.seq : this.seq), hasMore, isEmptyStore: this.seq === 0, storeId: this.storeId, items: page.map((r) => r.item) });
    }
    if (u.pathname === '/api/v1/sync/push') {
      if (raw.length > 1_048_576) return json(413, { error: 'too_large', message: 'A push batch is at most 1 MiB.' });
      await this.onPush?.(body);
      const base = body.baseServerCursor === undefined ? undefined : Number(body.baseServerCursor);
      const out = { accepted: 0, serverCursor: '', rejected: [] as unknown[], conflicts: [] as unknown[] };
      for (const item of body.items as SyncItem[]) {
        const code = this.reject.get(item.entityId);
        if (code) { out.rejected.push({ entityType: item.entityType, entityId: item.entityId, hlc: item.hlc, code, message: `refused: ${code}` }); continue; }
        const cur = this.rows.get(keyOf(item));
        if (cur) {
          if (JSON.stringify(cur.item) === JSON.stringify(item)) { out.accepted += 1; continue; }
          if (cur.item.hlc > item.hlc || (base !== undefined && cur.seq > base && cur.deviceId !== body.deviceId)) { out.conflicts.push({ entityType: item.entityType, entityId: item.entityId, serverItem: cur.item }); continue; }
        }
        this.rows.set(keyOf(item), { item, deviceId: body.deviceId, seq: ++this.seq });
        out.accepted += 1;
      }
      out.serverCursor = String(this.seq);
      return json(200, out);
    }
    if (u.pathname === '/api/v1/shares' && method === 'POST') {
      if (raw.length > 6_291_456) return json(413, { error: 'too_large', message: 'too large' });
      const token = `tok${++this.tokens}`;
      const expiresAt = body.expiresInDays === null ? null : this.now + (body.expiresInDays ?? 30) * 86_400_000;
      this.shares.set(token, { shareId: body.shareId, ciphertext: body.ciphertext, passcode: body.passcode, createdAt: this.now, expiresAt });
      return json(201, { token, shareId: body.shareId, url: `${this.origin}/s/${token}`, createdAt: this.now, expiresAt, hasPasscode: !!body.passcode });
    }
    if (u.pathname === '/api/v1/shares') return json(200, { shares: [...this.shares].filter(([, s]) => !s.revokedAt).map(([token, s]) => ({ token, shareId: s.shareId, createdAt: s.createdAt, expiresAt: s.expiresAt, hasPasscode: !!s.passcode })) });
    const revoke = /^\/api\/v1\/shares\/([^/]+)$/.exec(u.pathname);
    if (revoke && method === 'DELETE') {
      const share = this.shares.get(revoke[1]!);
      if (!share || share.revokedAt) return json(404, { error: 'not_found', message: 'Not found.' });
      share.revokedAt = this.now;
      return json(200, { revoked: true });
    }
    return json(404, { error: 'not_found', message: 'Not found.' });
  }
}

/** A fresh browser profile with Tabla installed whose server sync is set up (the first sync has run). */
export async function device(server: FakeSyncServer, opts: { connect?: boolean } = {}): Promise<World & { win: number }> {
  const w = await installed();
  server.attach(w);
  // Tests derive keys with a low count; the real count is checked against the golden vector.
  w.engine.sync.pbkdf2Iterations = 1_000;
  w.engine.sync.random = () => 0.5;
  if (opts.connect !== false) await connect(w);
  return w;
}

export async function connect(w: World, url = SERVER, token: string | null = SERVER_TOKEN): Promise<any> {
  w.fx.grantedOrigins.add(`${new URL(url).protocol}//${new URL(url).hostname}/*`);
  const view = await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url, token });
  await w.fx.settle();
  return view;
}

/** Lets the debounced push after an edit run, and everything it starts finish. */
export async function sync(w: World): Promise<void> {
  await w.fx.advance(2_100);
  await w.fx.settle();
}

/** Runs a full cycle now, as "Sync now" does. */
export async function syncNow(w: World): Promise<void> {
  await rpc(w.engine, { type: 'SYNC_NOW' });
  await w.fx.settle();
}

export async function createSpace(w: World, title: string): Promise<string> {
  const { spaceId } = await rpc<{ spaceId: string }>(w.engine, { type: 'CREATE_SPACE', title });
  await w.fx.settle();
  return spaceId;
}

export const titles = async (w: World): Promise<string[]> => (await w.engine.lib.all('spaces')).filter((s) => s.state === 0 && !s.isTemporary).map((s) => s.title).sort();
export const marks = async (w: World, spaceId: string) => (await w.engine.lib.get('spaces', spaceId))?.pushedHlcByBackend ?? {};
export const syncView = async (w: World) => (await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.sync;

// A stand-in for Google Drive's app folder: files by name, with ids and checksums.
export class FakeDrive {
  files = new Map<string, { id: string; content: string; rev: number }>();
  tokens = new Set<string>(['drive-token-1']);
  calls: string[] = [];
  /** Answer every request with this status instead. */
  fail: number | undefined;
  private n = 0;
  attach(w: World): void {
    const prev = w.fx.fetchHandler;
    w.fx.fetchHandler = (url, init) => (url.startsWith(DRIVE_API) ? this.handle(url, init) : prev ? prev(url, init) : Promise.reject(new TypeError('Failed to fetch')));
    w.fx.grantedOrigins.add(`${DRIVE_API}/*`);
    w.engine.sync.driveApiBase = DRIVE_API;
    w.engine.sync.driveAuthUrl = DRIVE_AUTH;
  }
  handle(url: string, init?: RequestInit): Response {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}`);
    const token = ((init?.headers as Record<string, string>)?.authorization ?? '').replace('Bearer ', '');
    if (!this.tokens.has(token)) return new Response('{}', { status: 401 });
    if (this.fail) return new Response('{}', { status: this.fail });
    const byId = (id: string) => [...this.files.values()].find((f) => f.id === id);
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      if (u.searchParams.get('spaces') !== 'appDataFolder') return new Response('{}', { status: 400 });
      return Response.json({ files: [...this.files].map(([name, f]) => ({ id: f.id, name, md5Checksum: `${f.id}-${f.rev}` })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init!.body));
      if (meta.parents?.[0] !== 'appDataFolder') return new Response('{}', { status: 400 });
      const id = `f${++this.n}`;
      this.files.set(meta.name, { id, content: '', rev: 0 });
      return Response.json({ id });
    }
    const media = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (media && method === 'GET') return new Response(byId(media[1]!)?.content ?? '', { status: byId(media[1]!) ? 200 : 404 });
    const upload = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (upload && method === 'PATCH') { const f = byId(upload[1]!)!; f.content = String(init!.body); f.rev += 1; return Response.json({ id: f.id }); }
    return new Response('{}', { status: 404 });
  }
}
// Where a sign-in returns to: the browser's own address for this extension's id.
export const EXT_ID = 'fakeextensionidfakeextensionidfa';
export const REDIRECT = `https://${EXT_ID}.chromiumapp.org/`;
/** Where Google sends the browser back to: the token, and the `state` the request carried. */
export const landed = (token: string, request: string) => `${REDIRECT}#access_token=${token}&token_type=Bearer&expires_in=3600&state=${encodeURIComponent(new URL(request).searchParams.get('state') ?? '')}`;
export async function connectDrive(w: World, drive: FakeDrive): Promise<void> {
  drive.attach(w);
  w.fx.authFlow = (url) => landed('drive-token-1', url);
  await rpc(w.engine, { type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: DRIVE_CLIENT });
  await w.fx.settle();
}

