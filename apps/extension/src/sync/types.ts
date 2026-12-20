import type { EntityByStore, EntityStore, SyncPullResponse, SyncPushRequest, SyncPushResponse } from '@tabla/shared-schema';

/** The sync destinations that pull and push on their own. The Mac folder is not one: it rides the native bridge. */
export type BackendKey = 'server' | 'gdrive';
export const BACKEND_KEYS: readonly BackendKey[] = ['server', 'gdrive'];
/** What a change that came through the Mac app's bridge is marked with, so it is not sent back there. */
export const NATIVE_BACKEND_KEY = 'native';

/** A request that did not succeed. `status` 0: the network failed before any answer. */
export class SyncHttpError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterMs?: number) { super(message); }
}
/** The destination no longer accepts this device's sign-in (Google signed Tabla out). */
export class SyncAuthError extends Error {}

/**
 * One place the library syncs with. `pull` answers with what changed after `cursor`; `push` takes a
 * batch and says which items it kept, refused, or would not overwrite.
 */
export interface SyncBackend {
  readonly key: BackendKey;
  /** What a cursor belongs to. Another server, folder or account starts from nothing. */
  readonly scopeId: string;
  readonly accountId: string;
  pull(cursor: string | undefined, limit: number): Promise<SyncPullResponse>;
  push(request: SyncPushRequest): Promise<SyncPushResponse>;
  /** True when the destination holds less than this cursor has seen: it was reset or replaced. */
  lostData(cursor: string, page: SyncPullResponse): boolean;
}

type AnyEntity = EntityByStore[EntityStore];

/** JSON with object keys in a fixed order, so two values with the same content give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));
}

/** The field clocks of an entity as one string. It changes whenever any synced field does, even when the entity's own clock stays. */
export function clockPrint(entity: Pick<AnyEntity, 'fieldHlcs'>): string {
  return canonicalJson(entity.fieldHlcs);
}
