import { ShareCreateResponseV1, ShareListResponseV1, SyncPullResponseV1, SyncPushResponseV1, type EncryptedPayload, type SyncPullResponse, type SyncPushRequest, type SyncPushResponse } from '@tabla/shared-schema';
import type { z } from 'zod';
import { SyncHttpError, type SyncBackend } from '../types';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The Tabla sync server (tabla.pragnyalabs.com or a self-hosted one). The token is sent to
 * `origin` and nowhere else; whoever builds this adapter has already checked the token was saved
 * for this origin.
 */
export class ServerAdapter implements SyncBackend {
  readonly key = 'server' as const;
  readonly scopeId: string;

  constructor(private readonly fetch: Fetch, readonly origin: string, private readonly token: string, readonly accountId: string) {
    this.scopeId = origin;
  }

  private async call<T>(schema: { parse(v: unknown): T }, path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      // No cookies, no cache: the bearer token is the only credential, and an answer is never reused.
      res = await this.fetch(`${this.origin}${path}`, { ...init, credentials: 'omit', cache: 'no-store', headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' } });
    } catch { throw new SyncHttpError(0, 'The server could not be reached.'); }
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new SyncHttpError(res.status, body?.message ?? `The server answered ${res.status}.`, Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined);
    }
    try { return schema.parse(await res.json()); } catch { throw new SyncHttpError(502, 'The server sent an answer Tabla does not understand.'); }
  }

  // The cursor kept on the device is `<sequence>@<store id>`: where the device stopped, and in
  // which database. The server itself is only ever sent the sequence.
  async pull(cursor: string | undefined, limit: number): Promise<SyncPullResponse> {
    const page = await this.call(SyncPullResponseV1, `/api/v1/sync/pull?cursor=${encodeURIComponent(splitCursor(cursor).seq)}&limit=${limit}`);
    return typeof page.storeId === 'string' && page.storeId ? { ...page, serverCursor: `${page.serverCursor}@${page.storeId}` } : page;
  }

  push(request: SyncPushRequest): Promise<SyncPushResponse> {
    const baseServerCursor = request.baseServerCursor === undefined ? undefined : splitCursor(request.baseServerCursor).seq;
    return this.call(SyncPushResponseV1, '/api/v1/sync/push', { method: 'POST', body: JSON.stringify({ ...request, baseServerCursor }) });
  }

  /**
   * The server counts changes upward for ever and names its database. A lower number than the one
   * seen, or another database (one that was reset and may have been filled again by another
   * device up to the very same number), means what this device knew of it no longer holds.
   */
  lostData(cursor: string, page: SyncPullResponse): boolean {
    const [seen, now] = [splitCursor(cursor), splitCursor(page.serverCursor)];
    return Number(now.seq) < Number(seen.seq) || (seen.store !== undefined && now.store !== undefined && seen.store !== now.store);
  }

  /** Stores a share's ciphertext. `body` is the encoded request, already checked against the size limit. */
  createShare(body: string): Promise<z.infer<typeof ShareCreateResponseV1>> {
    return this.call(ShareCreateResponseV1, '/api/v1/shares', { method: 'POST', body });
  }

  async listShares(): Promise<z.infer<typeof ShareListResponseV1>['shares']> {
    return (await this.call(ShareListResponseV1, '/api/v1/shares')).shares;
  }

  async revokeShare(token: string): Promise<void> {
    await this.call({ parse: (v) => v }, `/api/v1/shares/${encodeURIComponent(token)}`, { method: 'DELETE' });
  }
}

function splitCursor(cursor: string | undefined): { seq: string; store?: string } {
  const [seq, store] = (cursor ?? '0').split('@');
  return { seq: seq || '0', ...(store ? { store } : {}) };
}

/** The request body of a share upload, as it will be sent. */
export function shareRequestBody(shareId: string, ciphertext: EncryptedPayload, expiresInDays: number | null, passcode?: string): string {
  return JSON.stringify({ shareId, ciphertext, expiresInDays, ...(passcode ? { passcode } : {}) });
}
