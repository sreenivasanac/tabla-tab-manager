import {
  ALARM, E2E_PASSPHRASE_MIN, E2E_PBKDF2_ITERATIONS, GDRIVE_API_BASE, GDRIVE_AUTH_URL, GDRIVE_SCOPE, SCHEMA_VERSION, SHARE_PASSCODE_MIN, SYNC_ALARM_MIN, SYNC_DEFAULT_SERVER_URL, SYNC_INVALID_STRIKES, SYNC_PULL_LIMIT,
  SYNC_PUSH_DEBOUNCE_MS, SYNC_PUSH_MAX_BYTES, SYNC_RETRY_BASE_MS, SYNC_RETRY_MAX_MS, SYNC_SLOW_PROBE_AFTER, SYNC_SLOW_PROBE_MS, originOf, originPattern, redactShareKey, setShareLinkHosts, shareHostOf, toSyncItem,
  type DriveSyncState, type EncryptedPayload, type EntityByStore, type EntityStore, type ShareCreated, type ShareSummary, type SwRpcRequest, type SyncBackendState, type SyncItem, type SyncPushResponse, type SyncView,
} from '@tabla/shared-schema';
import { RpcError } from '../engine/core';
import type { Engine } from '../engine/engine';
import type { CommitEvent, PushedAck } from '../storage/library';
import { newId } from '../storage/fields';
import { GoogleDriveAppDataAdapter } from './adapters/gdrive';
import { ServerAdapter } from './adapters/server';
import { SyncCryptoError, decryptSyncItem, deriveKeyBytes, encryptSyncItem, formatRecoveryKey, fromB64, importKey, makeKeyCheck, parseRecoveryKey, passesKeyCheck, randomBytes, toB64, toB64Url } from './crypto';
import { ShareTooLargeError, buildShareBundle, planShareImport, sealShare } from './shares';
import { BACKEND_KEYS, SyncAuthError, SyncHttpError, clockPrint, type BackendKey, type SyncBackend } from './types';

type AnyEntity = EntityByStore[EntityStore];
type Phase3Request = Extract<SwRpcRequest, { type: `SYNC_${string}` | 'CREATE_SHARE' | 'LIST_SHARES' | 'REVOKE_SHARE' | 'IMPORT_SHARE' }>;
type EncryptedItem = Extract<SyncItem, { encrypted: true }>;

interface SyncConfig { serverUrl: string; serverEnabled: boolean; gdriveClientId: string; gdriveEnabled: boolean }
/** Kept in this browser profile's own storage only: never in a backup, a sync item, a log or the UI. */
interface SyncSecrets { serverToken?: string; /** The origin the token was saved for. It is never sent anywhere else. */ serverTokenOrigin?: string; serverAccountId?: string; gdriveAccessToken?: string; gdriveTokenExpiresAt?: number }
interface CursorRecord { cursor: string; schemaVersion: number; e2eEnabled: boolean }
/** kind -> where (server origin, Drive folder) -> which account. A cursor is never used for another one. */
type Cursors = Record<string, Record<string, Record<string, CursorRecord>>>;
interface BlockedItem { entityType: string; entityId: string; hlc: string; clockPrint?: string; code: string; message: string; blockedAt: number }
type Blocked = Record<string, Record<string, BlockedItem>>;
interface E2eConfig { enabled: boolean; saltB64?: string; /** A small ciphertext made with the key: a key offered later must open it. */ keyCheck?: EncryptedPayload; /** Encrypted data arrived that this device cannot read yet. */ locked?: boolean; /** The destination whose data locked sync: the lock is lifted only by unlocking, or when that destination goes. */ lockedBy?: BackendKey; /** The salt of the item that locked sync: the library it came from, which need not be the one this device set up earlier. */ lockSaltB64?: string }
interface E2eMigration { targetEncrypted: boolean; startedAt: number; completedStores: EntityStore[] }
/** A share link as remembered here, with the server that issued it: it is listed and turned off there and nowhere else. */
type StoredShare = ShareSummary & { origin: string };
type Failure = 'offline' | 'unauthorized' | 'tooLarge' | 'signInAgain';
interface BackendRuntime {
  running: boolean; testing: boolean; queued: boolean; error?: Failure; message?: string; lastSyncedAt?: number;
  /** Failures in a row, for the growing wait; server errors in a row, for the slow probe. */
  failures: number; serverErrors: number; notBefore: number; timer?: unknown; timerAt: number; maxBytes: number; /** The most items in one request; lowered when a batch is refused as too large, so the item at fault ends up alone. */ maxItems: number; work: Promise<void>; permission: boolean;
}

/** The session this work belonged to has ended (the destination changed): its result is dropped. */
class StaleSession extends Error {}

const PUSH_ORDER: EntityStore[] = ['spaceGroups', 'spaces', 'tabGroups', 'tabs'];
const SYNC_TYPE: Record<EntityStore, string> = { spaceGroups: 'group', spaces: 'space', tabs: 'tab', tabGroups: 'tabGroup' };
const DEFAULT_CONFIG: SyncConfig = { serverUrl: SYNC_DEFAULT_SERVER_URL, serverEnabled: false, gdriveClientId: '', gdriveEnabled: false };
/** A cycle pulls and pushes again after a conflict was merged, at most this many times. */
const MAX_ROUNDS = 5;
const MIN_BATCH_BYTES = 65_536;
const DAY_MS = 86_400_000;
const utf8 = new TextEncoder();
const bytesOf = (text: string) => utf8.encode(text).length;
const freshRuntime = (): BackendRuntime => ({ running: false, testing: false, queued: false, failures: 0, serverErrors: 0, notBefore: 0, timerAt: 0, maxBytes: SYNC_PUSH_MAX_BYTES, maxItems: Infinity, work: Promise.resolve(), permission: true });

/**
 * Everything Phase 3 adds to the service worker: sync with the Tabla server and Google Drive,
 * optional end-to-end encryption, and share links. Like `Integrations`, it only reads the library,
 * asks the engine to make changes, and talks to the outside.
 *
 * The outbox is the library itself. Each entity remembers, per destination, the clock it had when
 * that destination last took it (`pushedHlcByBackend`, never synced). An entity is owed to a
 * destination while it has no mark for it or a newer clock than the mark. Nothing here ever
 * deletes local data because a destination is empty or behind.
 */
export class SyncEngine {
  config: SyncConfig = { ...DEFAULT_CONFIG };
  private secrets: SyncSecrets = {};
  private cursors: Cursors = {};
  private blocked: Blocked = {};
  private e2e: E2eConfig = { enabled: false };
  private key: CryptoKey | undefined;
  private migration: E2eMigration | null = null;
  private progress: { done: number; total: number } | undefined;
  private unlockError: string | undefined;
  /**
   * Encryption is off here, yet these items (`<type>/<id>`) last arrived encrypted: another device
   * still has it on. While any is listed, this device sends nothing, so it never publishes in
   * readable form what that device wrote. An item leaves the list when it arrives readable.
   */
  private peerEncrypted: Record<BackendKey, Set<string>> = { server: new Set(), gdrive: new Set() };
  /** The form this device's own Drive files are known to be wholly in (encrypted or not); undefined when not known. */
  private driveForm: boolean | undefined;
  private shares: StoredShare[] = [];
  /** Hosts of every server this profile has used. Their share links lose their keys for good, whichever server is in use now. */
  private hostHistory: string[] = [];
  private strikes = new Map<string, number>();
  private rt: Record<BackendKey, BackendRuntime> = { server: freshRuntime(), gdrive: freshRuntime() };
  private drive: GoogleDriveAppDataAdapter | undefined;
  private shareBridgeWork: Promise<void> = Promise.resolve();
  private started = false;
  /** Bumped whenever a destination, its account or the encryption setting changes. Work begun before is dropped when it returns. */
  sessionEpoch = 0;
  /** Bumped only by Drive connect/disconnect requests, so an unrelated server change never cancels a Drive disconnect. */
  private driveConfigEpoch = 0;
  /** The session epoch of the Drive cycle currently running, so lock/epoch changes block Drive writes mid-flight. */
  private driveWriteEpoch: number | undefined;
  /** Tests lower this; production derives keys with the full count. */
  pbkdf2Iterations = E2E_PBKDF2_ITERATIONS;
  driveApiBase = GDRIVE_API_BASE;
  driveAuthUrl = GDRIVE_AUTH_URL;
  random: () => number = Math.random;

  constructor(private readonly e: Engine) {}

  /**
   * The share hosts whose links lose their keys, read from what is saved. Called before anything
   * else in the worker can send or store the library, and again by start().
   */
  async loadHosts(): Promise<void> {
    this.config = { ...DEFAULT_CONFIG, ...((await this.e.lib.getMeta<Partial<SyncConfig>>('syncConfig')) ?? {}) };
    this.hostHistory = (await this.e.lib.getMeta<string[]>('shareHostHistory')) ?? [];
    setShareLinkHosts(this.redactionHosts());
  }

  /** Called once the library is open. Nothing is contacted unless the person set a destination up. */
  async start(): Promise<void> {
    const m = <T>(k: string) => this.e.lib.getMeta<T>(k);
    this.config = { ...DEFAULT_CONFIG, ...((await m<Partial<SyncConfig>>('syncConfig')) ?? {}) };
    this.secrets = (await m<SyncSecrets>('syncSecrets')) ?? {};
    this.cursors = (await m<Cursors>('syncCursors')) ?? {};
    this.blocked = (await m<Blocked>('syncBlocked')) ?? {};
    this.e2e = (await m<E2eConfig>('e2eConfig')) ?? { enabled: false };
    this.key = await m<CryptoKey>('e2eKey');
    this.migration = (await m<E2eMigration | null>('e2eMigration')) ?? null;
    this.shares = (await m<StoredShare[]>('shares')) ?? [];
    this.hostHistory = (await m<string[]>('shareHostHistory')) ?? [];
    const seen = (await m<Partial<Record<BackendKey, string[]>>>('e2ePeerEncrypted')) ?? {};
    for (const key of BACKEND_KEYS) this.peerEncrypted[key] = new Set(Array.isArray(seen[key]) ? seen[key] : []);
    this.driveForm = await m<boolean>('syncDriveForm');
    // A lock with nothing to prove a key against (a worker died while it was being written) could
    // never be opened: it is dropped, and the next pull raises it again with its proof.
    if (this.e2e.locked && !this.e2e.keyCheck && !(await m('e2eSample'))) await this.clearLock();
    const last = (await m<Partial<Record<BackendKey, number>>>('syncLastAt')) ?? {};
    for (const key of BACKEND_KEYS) this.rt[key].lastSyncedAt = last[key];
    // Keys of links to the person's own share server are stripped everywhere from the first moment.
    setShareLinkHosts(this.redactionHosts());
    await this.refreshPermissions();
    this.e.lib.commitListeners.push((event) => this.onCommit(event));
    try { if (!(await this.e.c.alarms.get(ALARM.sync))) await this.e.c.alarms.create(ALARM.sync, { periodInMinutes: SYNC_ALARM_MIN }); } catch (err) { this.e.p.log('sync alarm failed', err); }
    this.started = true;
    this.e.spawn(this.syncShareBridge());
    if (this.migration) this.e.spawn(this.runMigration());
    for (const key of BACKEND_KEYS) if (this.enabled(key)) this.schedule(key, SYNC_PUSH_DEBOUNCE_MS);
  }

  // ------------------------------------------------------------------------------------------
  // Destinations
  // ------------------------------------------------------------------------------------------

  private serverOrigin(): string | undefined { return originOf(this.config.serverUrl); }

  /** The server token, only while the saved address is still the server it was saved for. */
  private serverToken(): string | undefined {
    const origin = this.serverOrigin();
    return origin !== undefined && origin === this.secrets.serverTokenOrigin ? this.secrets.serverToken : undefined;
  }

  private server(): ServerAdapter | undefined {
    const [origin, token] = [this.serverOrigin(), this.serverToken()];
    return origin && token && originPattern(this.config.serverUrl) ? new ServerAdapter((u, i) => this.e.p.fetch(u, i), origin, token, this.secrets.serverAccountId ?? 'default') : undefined;
  }

  private enabled(key: BackendKey): boolean {
    return key === 'server' ? this.config.serverEnabled && !!this.serverToken() : this.config.gdriveEnabled && !!this.config.gdriveClientId;
  }

  private backend(key: BackendKey): SyncBackend | undefined {
    if (!this.enabled(key)) return undefined;
    if (key === 'server') return this.server();
    this.drive ??= new GoogleDriveAppDataAdapter({
      fetch: (u, i) => this.e.p.fetch(u, i), apiBase: this.driveApiBase, token: (renew) => this.driveToken(renew), deviceId: this.e.lib.deviceId, label: () => this.e.profileLabel, now: () => this.e.now(), clientId: this.config.gdriveClientId,
      // Asked for by a rewrite or a fold of this device's ops. Never answered while paused, locked, or superseded.
      snapshotItems: async () => { if (this.driveWriteBlocked()) throw new StaleSession(); return { items: await this.encodeAll(), libraryHlc: this.e.lib.libraryHlc() }; },
      beforeWrite: () => { if (this.driveWriteBlocked()) throw new StaleSession(); },
    });
    return this.drive;
  }

  /** The person's own server, while it is connected. A server that was disconnected is no longer trusted with anything. */
  private trustedCustomOrigin(): string | undefined {
    const origin = this.serverOrigin();
    return origin && origin !== SYNC_DEFAULT_SERVER_URL && this.enabled('server') ? origin : undefined;
  }

  /** Origins whose `/s/*` pages may hand a share to this extension: the built-in server and the person's own, while connected. */
  shareOrigins(): string[] {
    return [...new Set([SYNC_DEFAULT_SERVER_URL, this.trustedCustomOrigin()].filter((o): o is string => !!o && !!originPattern(o)))];
  }

  /**
   * Hosts whose share links lose their keys: the current server's and every earlier one's. Trust to
   * import (above) follows the current server only; redaction never forgets, because a link to an
   * earlier server still opens there and its key must not travel to the next one.
   */
  private redactionHosts(): string[] {
    return [...new Set([...this.hostHistory, ...this.customShareHosts()])];
  }

  private customShareHosts(): string[] {
    const host = shareHostOf(this.config.serverUrl);
    return host ? [host] : [];
  }

  /** The share-page content script follows the configured server: registered for it while its site is allowed, and for nothing else. */
  syncShareBridge(): Promise<void> {
    const next = this.shareBridgeWork.then(async () => {
      const origin = this.trustedCustomOrigin();
      const pattern = origin ? originPattern(origin) : null;
      const matches = pattern && (await this.e.p.hasOriginPermission(pattern)) ? [`${pattern.slice(0, -2)}/s/*`] : [];
      try { await this.e.p.registerShareBridge(matches); } catch (err) { this.e.p.log('share bridge registration failed', err); }
    });
    this.shareBridgeWork = next.catch(() => undefined);
    return next;
  }

  async refreshPermissions(): Promise<void> {
    const server = originPattern(this.config.serverUrl);
    this.rt.server.permission = !this.serverToken() || (!!server && (await this.e.p.hasOriginPermission(server)));
    this.rt.gdrive.permission = !this.config.gdriveEnabled || (await this.e.p.hasOriginPermission(`${this.driveApiBase}/*`));
  }

  async onPermissionsChanged(): Promise<void> {
    await this.refreshPermissions();
    await this.syncShareBridge();
  }

  // ------------------------------------------------------------------------------------------
  // Scheduling: one cycle at a time per destination
  // ------------------------------------------------------------------------------------------

  private onCommit(event: CommitEvent): void {
    // Only a change to something synced is owed to anyone. Marks and other local-only writes are not.
    const synced = event.ops.some(({ pre, post }) => !pre || pre.hlc !== post.hlc || clockPrint(pre) !== clockPrint(post));
    if (!synced) return;
    // A change that came from a destination is not news to it; every other destination hears of it.
    for (const key of BACKEND_KEYS) if (key !== event.syncBackendKey && this.enabled(key) && !this.needsPerson(key)) this.schedule(key, SYNC_PUSH_DEBOUNCE_MS);
  }

  /** The destination refused this device's credential. Trying again changes nothing until the person saves a token or signs in. */
  private needsPerson(key: BackendKey): boolean {
    return this.rt[key].error === 'unauthorized' || this.rt[key].error === 'signInAgain';
  }

  /** Runs a cycle after `delay`, unless one is already due sooner. */
  private schedule(key: BackendKey, delay: number): void {
    const rt = this.rt[key];
    const at = this.e.now() + delay;
    if (rt.timer !== undefined && rt.timerAt <= at) return;
    if (rt.timer !== undefined) this.e.p.clock.clearTimeout(rt.timer);
    rt.timerAt = at;
    rt.timer = this.e.p.clock.setTimeout(() => { rt.timer = undefined; this.e.spawn(this.run(key)); }, delay);
  }

  /** Queues a cycle behind the one in flight. Two waiting cycles would do the same work, so there is at most one. */
  run(key: BackendKey, manual = false): Promise<void> {
    const rt = this.rt[key];
    if (rt.queued && !manual) return rt.work;
    rt.queued = true;
    rt.work = rt.work.then(() => { rt.queued = false; return this.cycle(key, manual); }).catch((err) => this.e.p.log('sync cycle failed', err));
    return rt.work;
  }

  async onAlarm(): Promise<void> {
    if (!this.started) return;
    await Promise.all(BACKEND_KEYS.filter((key) => this.enabled(key)).map((key) => this.run(key)));
  }

  /** Resolves when no cycle is running or waiting (tests). */
  async idle(): Promise<void> {
    await Promise.all(BACKEND_KEYS.map((key) => this.rt[key].work));
  }

  private check(epoch: number): void {
    if (epoch !== this.sessionEpoch) throw new StaleSession();
  }

  private isLocked(): boolean { return !!this.e2e.locked || (this.e2e.enabled && !this.key); }

  /** How many cycles have started (tests wait until this stops moving). */
  cyclesRun = 0;

  /** One pull, merge, push round trip with a destination. */
  private async cycle(key: BackendKey, manual: boolean): Promise<void> {
    this.cyclesRun += 1;
    const rt = this.rt[key];
    const backend = this.backend(key);
    if (!backend || this.e.frozen() || !rt.permission) { rt.testing = false; return; }
    if (!manual && this.needsPerson(key)) return;
    // Still inside a wait the destination asked for (or a back-off): the wait stands, and the retry is put back if an edit's own timer took its place.
    if (!manual && this.e.now() < rt.notBefore) { this.schedule(key, rt.notBefore - this.e.now()); return; }
    // Locked: encrypted data this device cannot read is waiting. Nothing is pulled, pushed or advanced.
    if (this.isLocked()) { rt.testing = false; this.e.scheduleEmit(); return; }
    const epoch = this.sessionEpoch;
    if (key === 'gdrive') this.driveWriteEpoch = epoch;
    rt.running = true;
    this.e.scheduleEmit();
    try {
      // After anything was sent or merged, one more pull: it moves the cursor past this device's own
      // writes (so a destination that later holds less is noticed) and brings in what others wrote meanwhile.
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (!(await this.pullAll(backend, epoch))) return;
        // This device's Drive files must be wholly in the form it sends now, whenever and however
        // they got out of step: a switch, a key change, or a reconnect after either.
        if (key === 'gdrive' && this.driveForm !== this.e2e.enabled) await this.rewriteDrive(epoch);
        if (!(await this.pushAll(backend, epoch))) break;
      }
      // A cycle that went through lets batches grow again after a "too large" answer had shrunk them.
      Object.assign(rt, { error: undefined, message: undefined, failures: 0, serverErrors: 0, notBefore: 0, lastSyncedAt: this.e.now(), maxItems: rt.maxItems * 2 });
      await this.e.lib.setMeta('syncLastAt', Object.fromEntries(BACKEND_KEYS.map((k) => [k, this.rt[k].lastSyncedAt])));
      await this.finishMigration();
    } catch (err) {
      // An error from a session that has ended (the destination was changed meanwhile, or sync
      // locked) says nothing about the destination that is configured now.
      if (!(err instanceof StaleSession) && epoch === this.sessionEpoch) this.failed(key, err);
    } finally {
      if (key === 'gdrive') this.driveWriteEpoch = undefined;
      rt.running = false;
      rt.testing = false;
      this.e.scheduleEmit();
    }
  }

  /**
   * Says what went wrong and when to try again: 2 s doubling to 60 s, each wait moved up to 20 %
   * either way so devices do not retry in step; the server's own Retry-After wins; after five
   * server errors in a row sync only probes every five minutes. A rejected token is not retried.
   */
  private failed(key: BackendKey, err: unknown): void {
    const rt = this.rt[key];
    const http = err instanceof SyncHttpError ? err : undefined;
    if (err instanceof SyncAuthError) { Object.assign(rt, { error: 'signInAgain', message: err.message }); return; }
    if (http && (http.status === 401 || http.status === 403)) { Object.assign(rt, { error: 'unauthorized', message: http.message }); return; }
    if (!http) this.e.p.log('sync failed', err);
    rt.error = http?.status === 413 ? 'tooLarge' : 'offline';
    rt.message = http?.message ?? 'Sync ran into a problem and will try again.';
    rt.serverErrors = http && http.status >= 500 ? rt.serverErrors + 1 : 0;
    const backoff = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_BASE_MS * 2 ** rt.failures) * (0.8 + 0.4 * this.random());
    const delay = Math.round(http?.retryAfterMs ?? (rt.serverErrors >= SYNC_SLOW_PROBE_AFTER ? SYNC_SLOW_PROBE_MS : backoff));
    rt.failures += 1;
    rt.notBefore = this.e.now() + delay;
    this.schedule(key, delay);
  }

  // ------------------------------------------------------------------------------------------
  // Pull
  // ------------------------------------------------------------------------------------------

  private cursorOf(backend: SyncBackend): string | undefined {
    const rec = this.cursors[backend.key]?.[backend.scopeId]?.[backend.accountId];
    // A cursor from another schema, or from before encryption was switched, starts again from nothing.
    return rec && rec.schemaVersion === SCHEMA_VERSION && rec.e2eEnabled === this.e2e.enabled ? rec.cursor : undefined;
  }

  /** The cursors as they would be with this one changed. Nothing is stored yet. */
  private cursorsWith(backend: SyncBackend, cursor: string | undefined): Cursors {
    const next = structuredClone(this.cursors);
    const scope = ((next[backend.key] ??= {})[backend.scopeId] ??= {});
    if (cursor === undefined) delete scope[backend.accountId];
    else scope[backend.accountId] = { cursor, schemaVersion: SCHEMA_VERSION, e2eEnabled: this.e2e.enabled };
    return next;
  }

  private async saveCursor(backend: SyncBackend, cursor: string | undefined): Promise<void> {
    this.cursors = this.cursorsWith(backend, cursor);
    await this.e.lib.setMeta('syncCursors', this.cursors);
  }

  /**
   * Readable items, or null when one cannot be read: sync is then locked and nothing of the page is
   * used. `owedBack` names the items that arrived in a form this device must replace: merging them
   * must not count as "the destination holds this".
   *   - Encryption on here: every readable item, always. A device that says "on" never leaves
   *     readable data behind, whoever wrote it and whenever.
   *   - Encryption off here: encrypted items only while this device is itself switching off. After
   *     that an encrypted item is another device's doing and is left alone, so two devices that
   *     disagree settle (on the encrypted form) instead of rewriting each other for ever. Such
   *     items are remembered: while any is known, this device pauses sending and says why.
   */
  private async decryptAll(items: SyncItem[], from: BackendKey, epoch: number): Promise<{ items: SyncItem[]; owedBack: Set<string> } | null> {
    const out: SyncItem[] = [];
    const owedBack = new Set<string>();
    // Kept per destination and committed only after the epoch check passes, so a stale pull never dirties a new destination.
    const peerUpdates: Array<[string, boolean]> = [];
    for (const item of items) {
      // Noted only for an item this device can read: one it cannot read locks sync instead (below).
      const note = () => {
        if (this.e2e.enabled || this.migration) return;
        peerUpdates.push([`${item.entityType}/${item.entityId}`, item.encrypted]);
      };
      if (item.encrypted !== this.e2e.enabled && (this.e2e.enabled || this.migration)) owedBack.add(`${item.entityType}/${item.entityId}`);
      if (!item.encrypted) { note(); out.push(item); continue; }
      try {
        if (!this.key) throw new SyncCryptoError('no key');
        out.push(await decryptSyncItem(this.key, item));
        note();
      } catch (err) {
        if (!(err instanceof SyncCryptoError)) throw err;
        this.check(epoch);
        await this.lock(item, from);
        return null;
      }
    }
    if (peerUpdates.length) {
      this.check(epoch);
      const peers = this.peerEncrypted[from];
      let peersChanged = false;
      for (const [k, encrypted] of peerUpdates) {
        if (encrypted ? !peers.has(k) && !!peers.add(k) : peers.delete(k)) peersChanged = true;
      }
      if (peersChanged) await this.savePeers();
    }
    return { items: out, owedBack };
  }

  /** True while this device, with encryption off, holds back its sends because another device still encrypts. */
  private pausedByPeer(): boolean { return !this.e2e.enabled && !this.migration && BACKEND_KEYS.some((k) => this.enabled(k) && this.peerEncrypted[k].size > 0); }
  private driveWriteBlocked(): boolean { return this.pausedByPeer() || this.isLocked() || (this.driveWriteEpoch !== undefined && this.driveWriteEpoch !== this.sessionEpoch); }
  private peersAsStored(): Record<BackendKey, string[]> { return { server: [...this.peerEncrypted.server], gdrive: [...this.peerEncrypted.gdrive] }; }
  private savePeers(): Promise<void> { return this.e.lib.setMeta('e2ePeerEncrypted', this.peersAsStored()); }

  private async lock(sample: EncryptedItem, from: BackendKey): Promise<void> {
    // The salt that unlocks is the one this item was encrypted with. One kept from an earlier setup
    // on this device belongs to another library and is not used for it.
    this.e2e = { ...this.e2e, locked: true, lockedBy: from, lockSaltB64: sample.payload.saltB64 || this.e2e.saltB64 };
    // Whatever any destination has in flight ends here: a cycle that began before the lock must
    // not merge, move a cursor or send readable data after it.
    this.sessionEpoch += 1;
    // The lock and the item a key will be proved against are saved together: a lock without its
    // proof could never be opened.
    await this.e.lib.setMetaMany({ e2eConfig: this.e2e, e2eSample: sample });
    this.e.scheduleEmit();
  }

  /** The destination that locked sync is gone (changed or disconnected): the lock goes with it. Local data was never touched. */
  private async clearLock(): Promise<void> {
    if (!this.e2e.locked) return;
    const { locked: _locked, lockedBy: _by, lockSaltB64: _salt, ...rest } = this.e2e;
    this.e2e = rest;
    this.unlockError = undefined;
    await this.e.lib.setMetaMany({ e2eConfig: this.e2e, e2eSample: undefined });
  }

  /** A destination or its account changed: nothing is known to be held there, and nothing is set aside for it. */
  private async forgetDestination(key: BackendKey): Promise<void> {
    await this.e.lib.clearPushed([key]);
    delete this.blocked[key];
    this.strikes.clear();
    // What was seen encrypted at this destination goes with it. What another destination still
    // holds encrypted stays known, and so does the pause it causes.
    this.peerEncrypted[key].clear();
    await this.e.lib.setMetaMany({ syncBlocked: this.blocked, e2ePeerEncrypted: this.peersAsStored() });
    // Only the destination that raised a lock takes it away with it. A lock raised by one that is
    // still connected stands, whatever else is connected or disconnected meanwhile.
    if (this.e2e.lockedBy === undefined || this.e2e.lockedBy === key) await this.clearLock();
  }

  /** Pulls and merges everything after the cursor. False when sync locked on the way. */
  private async pullAll(backend: SyncBackend, epoch: number): Promise<boolean> {
    let cursor = this.cursorOf(backend);
    for (;;) {
      const page = await backend.pull(cursor, SYNC_PULL_LIMIT);
      this.check(epoch);
      if (cursor !== undefined && backend.lostData(cursor, page)) {
        // The destination holds less than it did (reset, or replaced by an empty one). Local data
        // is never deleted for that: instead everything here is owed to it again, and any pause
        // caused by encrypted items on the old store is cleared so the new store is read from 0.
        await this.e.lib.clearPushed([backend.key]);
        if (this.peerEncrypted[backend.key].size > 0) {
          this.peerEncrypted[backend.key].clear();
          await this.savePeers();
        }
        await this.saveCursor(backend, undefined);
        cursor = undefined;
        continue;
      }
      const readable = await this.decryptAll(page.items, backend.key, epoch);
      if (!readable) return false;
      // The session is checked again inside the commit, under its lock, and the cursor is written in
      // the same transaction as the merge: a destination disconnected while this waited for the lock
      // merges nothing and moves no cursor, and a cursor never gets ahead of what was merged.
      // The new cursor map is built inside the commit too: two destinations pull at the same time,
      // and one built earlier would write an old copy of the other's cursor back over its new one.
      const before = cursor;
      try {
        await this.e.applyRemoteDelta(readable.items, { syncBackendKey: backend.key, owedBack: readable.owedBack, guard: () => this.check(epoch), meta: () => { this.cursors = this.cursorsWith(backend, page.serverCursor); return { syncCursors: this.cursors }; } });
      } catch (err) {
        // Nothing was written: the cursor in memory goes back with it.
        if (this.cursorOf(backend) === page.serverCursor && before !== page.serverCursor) this.cursors = this.cursorsWith(backend, before);
        throw err;
      }
      cursor = page.serverCursor;
      if (!page.hasMore) return true;
    }
  }

  // ------------------------------------------------------------------------------------------
  // Push
  // ------------------------------------------------------------------------------------------

  private isDirty(key: BackendKey, store: EntityStore, entity: AnyEntity): boolean {
    const mark = entity.pushedHlcByBackend?.[key];
    if (mark !== undefined && entity.hlc <= mark) return false;
    // Set aside until it changes: a new clock or field-clock print means a new version, which gets its own chance.
    const blocked = this.blocked[key]?.[`${SYNC_TYPE[store]}/${entity.id}`];
    return !(blocked && blocked.hlc === entity.hlc && (blocked.clockPrint === undefined || blocked.clockPrint === clockPrint(entity)));
  }

  /** What is owed to a destination, deletions first, then parents before the things inside them. */
  private async dirty(key: BackendKey): Promise<Array<{ store: EntityStore; entity: AnyEntity }>> {
    const rows: Array<{ store: EntityStore; entity: AnyEntity }> = [];
    for (const store of PUSH_ORDER) for (const entity of await this.e.lib.all(store)) if (this.isDirty(key, store, entity)) rows.push({ store, entity });
    return [...rows.filter((r) => r.entity.state === 2), ...rows.filter((r) => r.entity.state !== 2)];
  }

  private async encode(store: EntityStore, entity: AnyEntity): Promise<SyncItem> {
    const plain = toSyncItem(store, entity as never);
    return this.e2e.enabled ? encryptSyncItem(this.key!, this.e2e.saltB64 ?? '', plain) : plain;
  }

  private async encodeAll(): Promise<SyncItem[]> {
    const items: SyncItem[] = [];
    for (const store of PUSH_ORDER) for (const entity of await this.e.lib.all(store)) items.push(await this.encode(store, entity));
    return items;
  }

  private async block(key: BackendKey, item: { entityType: string; entityId: string; hlc: string }, code: string, message: string, print?: string): Promise<void> {
    (this.blocked[key] ??= {})[`${item.entityType}/${item.entityId}`] = { entityType: item.entityType, entityId: item.entityId, hlc: item.hlc, ...(print !== undefined ? { clockPrint: print } : {}), code, message, blockedAt: this.e.now() };
    await this.e.lib.setMeta('syncBlocked', this.blocked);
  }

  /**
   * Sends what is owed, in batches of at most 1 MiB. True when anything was sent or a conflict was
   * merged, which calls for another round. A rejection stops the batches that have not gone out
   * yet: the items in them may depend on the one refused, and they stay owed.
   */
  private async pushAll(backend: SyncBackend, epoch: number): Promise<boolean> {
    const rt = this.rt[backend.key];
    // Another device still encrypts and this one does not: sending now would publish its data readable.
    if (this.pausedByPeer()) return false;
    const owed = await this.dirty(backend.key);
    if (owed.length === 0) return false;
    const envelope = (items: SyncItem[]) => ({ schemaVersion: SCHEMA_VERSION as 1, deviceId: this.e.lib.deviceId, batchId: newId(this.e.now()), baseServerCursor: this.cursorOf(backend), items });
    const overhead = bytesOf(JSON.stringify(envelope([]))) + 64;
    const batches: Array<{ items: SyncItem[]; acks: PushedAck[]; bytes: number }> = [];
    for (const { store, entity } of owed) {
      const item = await this.encode(store, entity);
      const size = bytesOf(JSON.stringify(item)) + 1;
      if (overhead + size > SYNC_PUSH_MAX_BYTES) { await this.block(backend.key, item, 'too_large', 'This item is larger than one sync request can carry.', clockPrint(entity)); continue; }
      const ack: PushedAck = { store, id: entity.id, hlc: entity.hlc, clockPrint: clockPrint(entity) };
      const last = batches[batches.length - 1];
      if (last && last.bytes + size <= rt.maxBytes && last.items.length < rt.maxItems) { last.items.push(item); last.acks.push(ack); last.bytes += size; }
      else batches.push({ items: [item], acks: [ack], bytes: overhead + size });
    }
    let moved = false;
    for (const batch of batches) {
      this.check(epoch);
      if (this.pausedByPeer() || this.isLocked()) return false;
      let res: SyncPushResponse;
      try { res = await backend.push(envelope(batch.items)); } catch (err) {
        if (!(err instanceof SyncHttpError) || err.status !== 413) throw err;
        // An answer for a destination that is no longer the one configured changes nothing here.
        this.check(epoch);
        // Too large for the server or a proxy on the way. One item alone is set aside; a batch is
        // tried again with half as many items, down to one, so the item at fault is found.
        // Either way the cycle stops here: what follows may depend on what was refused.
        if (batch.items.length === 1) { await this.block(backend.key, batch.items[0]!, 'too_large', err.message, batch.acks[0]?.clockPrint); this.schedule(backend.key, SYNC_RETRY_BASE_MS); return false; }
        rt.maxBytes = Math.max(MIN_BATCH_BYTES, Math.floor(rt.maxBytes / 2));
        rt.maxItems = Math.ceil(batch.items.length / 2);
        throw err;
      }
      this.check(epoch);
      const keyOf = (x: { entityType: string; entityId: string }) => `${x.entityType}/${x.entityId}`;
      const sent = new Set(batch.items.map(keyOf));
      const named = [...res.rejected, ...res.conflicts].map(keyOf);
      const refused = new Set(named);
      // Every item is either kept or named as refused, once. An answer that names something that
      // was not sent, names an item twice, or does not add up is not acted on at all: no mark, no
      // merge, nothing set aside. Marking an item the server did not keep would drop it for good.
      if (named.some((k) => !sent.has(k)) || refused.size !== named.length || res.accepted !== batch.items.length - refused.size) throw new SyncHttpError(502, 'The server\'s answer did not account for every item, so nothing was marked as sent.');
      // Compare-and-set: an entity that changed while the request was in flight keeps no mark.
      if ((await this.e.lib.ackPushed(backend.key, batch.acks.filter((a) => !refused.has(`${SYNC_TYPE[a.store]}/${a.id}`)), clockPrint)) > 0) moved = true;
      // A newer version of an item that had been set aside went through: the old entry is retired.
      const retired = batch.items.map(keyOf).filter((k) => !refused.has(k) && this.blocked[backend.key]?.[k] !== undefined);
      if (retired.length) { for (const k of retired) delete this.blocked[backend.key]![k]; await this.e.lib.setMeta('syncBlocked', this.blocked); }
      this.reportProgress();
      if (res.conflicts.length) {
        const theirs = await this.decryptAll(res.conflicts.map((c) => c.serverItem), backend.key, epoch);
        if (!theirs) return false;
        await this.e.applyRemoteDelta(theirs.items, { syncBackendKey: backend.key, owedBack: theirs.owedBack, guard: () => this.check(epoch) });
        moved = true;
      }
      if (res.rejected.length) {
        const ackByKey = new Map(batch.acks.map((a) => [`${SYNC_TYPE[a.store]}/${a.id}`, a]));
        for (const r of res.rejected) {
          const print = ackByKey.get(keyOf(r))?.clockPrint;
          const strikeKey = `${backend.key}:${keyOf(r)}:${r.hlc}:${print ?? ''}`;
          const strikes = (this.strikes.get(strikeKey) ?? 0) + 1;
          this.strikes.set(strikeKey, strikes);
          // A size or schema refusal will never pass; "invalid" gets three tries; a conflict is simply pulled again.
          if (r.code === 'too_large' || r.code === 'schema' || (r.code === 'invalid' && strikes >= SYNC_INVALID_STRIKES)) await this.block(backend.key, r, r.code, r.message, print);
        }
        this.schedule(backend.key, SYNC_RETRY_BASE_MS);
        return false;
      }
    }
    return moved;
  }

  // ------------------------------------------------------------------------------------------
  // End-to-end encryption
  // ------------------------------------------------------------------------------------------

  private async prepareE2e(passphrase: string): Promise<{ recoveryKey: string; saltB64: string }> {
    if (this.isLocked()) throw new RpcError('BAD_REQUEST', 'This library is already encrypted. Unlock it with its passphrase or recovery key.');
    if (passphrase.length < E2E_PASSPHRASE_MIN) throw new RpcError('BAD_REQUEST', `Use a passphrase of at least ${E2E_PASSPHRASE_MIN} characters.`);
    // One salt per library: a second device derives the same key from the same passphrase.
    const saltB64 = this.e2e.saltB64 ?? toB64(randomBytes(16));
    return { recoveryKey: formatRecoveryKey(await deriveKeyBytes(passphrase, fromB64(saltB64), this.pbkdf2Iterations)), saltB64 };
  }

  private async setE2e(enabled: boolean, recoveryKey?: string, saltB64?: string): Promise<void> {
    if (this.isLocked()) throw new RpcError('BAD_REQUEST', 'Unlock sync on this device first.');
    if (enabled === this.e2e.enabled) return;
    let key = this.key;
    let next: E2eConfig = { ...this.e2e, enabled: false };
    if (enabled) {
      const raw = recoveryKey ? parseRecoveryKey(recoveryKey) : null;
      if (!raw || !saltB64) throw new RpcError('BAD_REQUEST', 'Set a passphrase first.');
      key = await importKey(raw);
      next = { enabled: true, saltB64, keyCheck: await makeKeyCheck(key) };
    }
    const migration: E2eMigration = { targetEncrypted: enabled, startedAt: this.e.now(), completedStores: [] };
    // The key, the mode and the work still to do are saved in one transaction. A worker that dies
    // here leaves either the old mode, or the new one with its migration to resume: never the new
    // mode with nothing to resume. The CryptoKey itself is stored: usable after a restart,
    // impossible to read back out.
    await this.e.lib.setMetaMany({ ...(enabled ? { e2eKey: key } : {}), e2eConfig: next, e2eMigration: migration, e2ePeerEncrypted: {}, syncDriveForm: undefined });
    [this.key, this.e2e, this.migration, this.driveForm] = [key, next, migration, undefined];
    for (const k of BACKEND_KEYS) this.peerEncrypted[k].clear();
    this.sessionEpoch += 1;
    await this.runMigration();
  }

  /**
   * Makes every entity owed again, so it is sent in the new form (encrypted, or readable). Done one
   * store at a time and recorded after each, so a worker that dies in the middle picks up at the
   * next store instead of starting over or stopping half way.
   */
  private async runMigration(): Promise<void> {
    while (this.migration) {
      const next = PUSH_ORDER.find((store) => !this.migration!.completedStores.includes(store));
      if (!next) break;
      await this.e.lib.clearPushed([...BACKEND_KEYS], [next]);
      if (!this.migration) return;
      this.migration = { ...this.migration, completedStores: [...this.migration.completedStores, next] };
      await this.e.lib.setMeta('e2eMigration', this.migration);
    }
    this.reportProgress();
    const active = BACKEND_KEYS.filter((key) => this.enabled(key));
    if (active.length === 0) return this.finishMigration();
    for (const key of active) this.schedule(key, 0);
  }

  /**
   * Replaces this device's own Drive files with a snapshot in the new form and an empty ops file.
   * Drive files are only ever appended to otherwise, so without this the readable lines written
   * before encryption was switched on would stay there under the encrypted ones.
   */
  private async rewriteDrive(epoch: number): Promise<void> {
    // The pause covers every write, this one included: a rewrite is a snapshot of the whole
    // library in the form this device sends, which while paused is the readable one. It waits
    // (the form stays "not known") until the pause ends.
    if (!this.drive || this.pausedByPeer()) return;
    const form = this.e2e.enabled;
    await this.drive.rewriteOwn();
    this.check(epoch);
    this.driveForm = form;
    await this.e.lib.setMeta('syncDriveForm', form);
  }

  /**
   * The migration is over once every store was marked, nothing is owed to any destination in use,
   * nothing is set aside (an item set aside is still there in its old form), and this device's
   * Drive files were rewritten.
   */
  private async finishMigration(): Promise<void> {
    if (!this.migration || this.migration.completedStores.length < PUSH_ORDER.length) return;
    for (const key of BACKEND_KEYS) if (this.enabled(key) && ((await this.dirty(key)).length > 0 || this.blockedCount(key) > 0)) return;
    if (this.enabled('gdrive') && this.driveForm !== this.e2e.enabled) return;
    this.migration = null;
    this.progress = undefined;
    await this.e.lib.setMeta('e2eMigration', null);
    this.e.scheduleEmit();
  }

  private reportProgress(): void {
    if (!this.migration) return;
    this.e.spawn((async () => {
      let total = 0;
      let owed = 0;
      for (const store of PUSH_ORDER) for (const entity of await this.e.lib.all(store)) {
        total += 1;
        // An item set aside is not done: it is still at the destination in its old form.
        // Across every destination in use: one that is done does not fill the bar for one that is not.
        if (BACKEND_KEYS.some((k) => this.enabled(k) && (this.isDirty(k, store, entity) || this.blocked[k]?.[`${SYNC_TYPE[store]}/${entity.id}`] !== undefined))) owed += 1;
      }
      this.progress = { done: total - owed, total };
      this.e.scheduleEmit();
    })());
  }

  private async unlock(secret: string): Promise<void> {
    // Exactly what was typed: the key was derived from the passphrase as given, spaces included.
    const saltB64 = this.e2e.lockSaltB64 ?? this.e2e.saltB64;
    const sample = await this.e.lib.getMeta<EncryptedItem>('e2eSample');
    const raw = parseRecoveryKey(secret) ?? (saltB64 ? await deriveKeyBytes(secret, fromB64(saltB64), this.pbkdf2Iterations) : null);
    const refuse = () => { this.unlockError = 'That passphrase does not unlock this library. Check it, or use the recovery key.'; this.e.scheduleEmit(); return new RpcError('BAD_REQUEST', this.unlockError); };
    if (!raw) throw refuse();
    const key = await importKey(raw);
    // Proven before anything is saved: against the item that locked sync, or, when the stored key
    // was lost and nothing new has arrived, against the check kept from when encryption was set up.
    // With neither there is nothing to prove a key against, and none is taken.
    if (sample) { try { await decryptSyncItem(key, sample); } catch { throw refuse(); } }
    else if (!this.e2e.keyCheck || !(await passesKeyCheck(key, this.e2e.keyCheck))) throw refuse();
    const wasOn = this.e2e.enabled;
    // The key this device used until now, if it had one, is another key when it cannot open its own check.
    const rekeyed = wasOn && !!this.e2e.keyCheck && !(await passesKeyCheck(key, this.e2e.keyCheck));
    const next: E2eConfig = { enabled: true, saltB64, keyCheck: this.e2e.keyCheck && !sample ? this.e2e.keyCheck : await makeKeyCheck(key) };
    // A device that was syncing readable data until now, or data under another key, owes all of it
    // again under this key, and its own Drive files are rewritten: the same migration as switching
    // encryption on here.
    const migrate = !wasOn || rekeyed;
    const migration: E2eMigration | null = migrate ? { targetEncrypted: true, startedAt: this.e.now(), completedStores: [] } : this.migration;
    await this.e.lib.setMetaMany({ e2eKey: key, e2eConfig: next, e2eSample: undefined, e2eMigration: migration, e2ePeerEncrypted: {}, ...(migrate ? { syncDriveForm: undefined } : {}) });
    [this.key, this.e2e, this.migration, this.unlockError] = [key, next, migration, undefined];
    if (migrate) this.driveForm = undefined;
    for (const k of BACKEND_KEYS) this.peerEncrypted[k].clear();
    this.sessionEpoch += 1;
    if (migrate) await this.runMigration();
    await Promise.all(BACKEND_KEYS.filter((k) => this.enabled(k)).map((k) => this.run(k, true)));
  }

  // ------------------------------------------------------------------------------------------
  // Google Drive sign-in
  // ------------------------------------------------------------------------------------------

  private async signIn(interactive: boolean): Promise<string> {
    // A fresh `state` per sign-in, checked on the way back: an answer to some other request is not taken.
    const state = toB64Url(randomBytes(16));
    const epoch = this.sessionEpoch;
    const params = new URLSearchParams({ client_id: this.config.gdriveClientId, response_type: 'token', redirect_uri: this.e.p.authRedirectUrl(), scope: GDRIVE_SCOPE, state, ...(interactive ? {} : { prompt: 'none' }) });
    let landed: string | undefined;
    try { landed = await this.e.p.launchWebAuthFlow(`${this.driveAuthUrl}?${params}`, interactive); } catch { landed = undefined; }
    const answer = new URLSearchParams(landed?.split('#')[1] ?? '');
    // Drive was disconnected or connected anew while this sign-in was pending: its token belongs
    // to the connection that is gone and is not kept.
    this.check(epoch);
    const token = answer.get('state') === state ? answer.get('access_token') : null;
    if (!token) throw new SyncAuthError('Google signed Tabla out. Sign in again to keep syncing.');
    this.secrets = { ...this.secrets, gdriveAccessToken: token, gdriveTokenExpiresAt: this.e.now() + (Number(answer.get('expires_in')) || 3600) * 1000 };
    await this.e.lib.setMeta('syncSecrets', this.secrets);
    return token;
  }

  /** The current access token, renewed without showing anything when it has a minute or less left. */
  private async driveToken(renew = false): Promise<string> {
    const { gdriveAccessToken: token, gdriveTokenExpiresAt: until } = this.secrets;
    return !renew && token && until !== undefined && until - this.e.now() > 60_000 ? token : this.signIn(false);
  }

  // ------------------------------------------------------------------------------------------
  // Share links
  // ------------------------------------------------------------------------------------------

  private async createShare(req: Extract<Phase3Request, { type: 'CREATE_SHARE' }>): Promise<ShareCreated> {
    const server = this.config.serverEnabled ? this.server() : undefined;
    if (!server) throw new RpcError('UNAVAILABLE', 'Sharing needs a Tabla server. Set one up in Settings → Sync & Sharing.');
    if (req.passcode !== undefined && req.passcode.length < SHARE_PASSCODE_MIN) throw new RpcError('BAD_REQUEST', `Use a passcode of at least ${SHARE_PASSCODE_MIN} characters.`);
    const space = await this.e.lib.get('spaces', req.spaceId);
    if (!space || space.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
    const tabs = await this.e.lib.tabsOf(space.id);
    const now = this.e.now();
    const shareId = `sh_${newId(now)}`;
    const expiresAt = req.expiresInDays === null ? null : now + req.expiresInDays * DAY_MS;
    let sealed: Awaited<ReturnType<typeof sealShare>>;
    try { sealed = await sealShare(shareId, buildShareBundle(shareId, space, tabs, now, expiresAt), req.expiresInDays, req.passcode); } catch (err) {
      if (err instanceof ShareTooLargeError) throw new RpcError('TOO_LARGE', err.message);
      throw err;
    }
    const made = await this.shareCall(() => server.createShare(sealed.body));
    const summary: ShareSummary = { token: made.token, shareId, title: redactShareKey(space.title), color: space.color, tabCount: tabs.length, createdAt: made.createdAt, expiresAt: made.expiresAt, hasPasscode: made.hasPasscode };
    this.shares = [{ ...summary, origin: server.origin }, ...this.shares.filter((s) => s.token !== made.token || s.origin !== server.origin)];
    await this.e.lib.setMeta('shares', this.shares);
    // The key is added here and handed to the page once. It was never sent, and it is not stored.
    return { ...summary, link: `${server.origin}/s/${made.token}#k=${sealed.keyB64Url}` };
  }

  private async shareCall<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (err) {
      if (!(err instanceof SyncHttpError)) throw err;
      if (err.status === 413) throw new RpcError('TOO_LARGE', 'The server refused this space as too large to share.');
      if (err.status === 401 || err.status === 403) throw new RpcError('PERMISSION_MISSING', 'The server rejected the access token. Check it in Settings → Sync & Sharing.');
      throw new RpcError('UNAVAILABLE', err.status === 0 ? 'Could not reach the server. Check your connection and try again.' : err.message);
    }
  }

  /** The links that still work. The server knows which exist; only this profile knows what they are called. */
  private async listShares(): Promise<ShareSummary[]> {
    const server = this.config.serverEnabled ? this.server() : undefined;
    const now = this.e.now();
    const live = (s: { expiresAt: number | null }) => s.expiresAt === null || s.expiresAt > now;
    if (!server) return [];
    // Only links this server issued: one made on another server is listed, and turned off, there.
    const summary = ({ origin: _origin, ...s }: StoredShare): ShareSummary => s;
    const mine = this.shares.filter((s) => s.origin === server.origin);
    let remote: Awaited<ReturnType<ServerAdapter['listShares']>>;
    try { remote = await server.listShares(); } catch { return mine.filter(live).map(summary); }
    const known = new Map(mine.map((s) => [s.token, s]));
    const current = remote.filter((r) => !r.revokedAt && live(r));
    // A link made in another profile has no name here, and its tab count is not known (null), which is not zero.
    const merged = current.map((r): ShareSummary => { const k = known.get(r.token); return k ? summary(k) : { token: r.token, shareId: r.shareId, title: 'Shared from another device', color: 'neutral', tabCount: null, createdAt: r.createdAt, expiresAt: r.expiresAt, hasPasscode: r.hasPasscode }; });
    this.shares = [...this.shares.filter((s) => s.origin !== server.origin), ...current.flatMap((r) => { const k = known.get(r.token); return k ? [k] : []; })];
    await this.e.lib.setMeta('shares', this.shares);
    return merged;
  }

  private async revokeShare(token: string): Promise<{ revoked: true }> {
    const server = this.config.serverEnabled ? this.server() : undefined;
    if (!server) throw new RpcError('UNAVAILABLE', 'Set up the Tabla server again to turn this link off.');
    const local = this.shares.find((s) => s.token === token);
    // A link issued by another server is still live there: this server not knowing it is not a revoke.
    if (local && local.origin !== server.origin) throw new RpcError('UNAVAILABLE', `This link was made on ${local.origin.replace(/^https?:\/\//, '')}. Connect to that server to turn it off.`);
    try { await server.revokeShare(token); } catch (err) {
      // Already gone on the server that issued it is what was asked for. A token this profile never made, and the server does not know, is an error.
      if (!(err instanceof SyncHttpError) || err.status !== 404) await this.shareCall(() => Promise.reject(err));
      else if (!local) throw new RpcError('NOT_FOUND', 'That link does not exist on this server.');
    }
    this.shares = this.shares.filter((s) => s.token !== token || s.origin !== server.origin);
    await this.e.lib.setMeta('shares', this.shares);
    return { revoked: true };
  }

  /** A decrypted share becomes a brand-new Space with new ids. It never touches an existing one, and it can be undone. */
  private async importShare(bundle: unknown): Promise<{ spaceId: string; title: string; tabCount: number; skipped: number; batchId?: string }> {
    const plan = planShareImport(bundle);
    if (!plan) throw new RpcError('INVALID_FILE', 'This is not a Tabla share. Use the .tabla-share.json file from a share link.');
    const now = this.e.now();
    const { result: spaceId, batchId } = await this.e.lib.commit((w) => {
      const space = w.create('spaces', this.e.lib.spaceFields(now, { title: plan.title, color: plan.color }));
      plan.tabs.forEach((t, order) => w.create('tabs', this.e.lib.tabFields(now, space.id, { url: t.url, title: t.title, order })));
      return space.id;
    }, { undoLabel: 'Import shared space', origin: 'user' });
    // The count is what was created; what was left out (not a web page, or over the limits) is said too.
    await this.e.emit({ message: `Imported “${plan.title.length > 40 ? `${plan.title.slice(0, 40)}…` : plan.title}” (${plan.tabs.length} tab${plan.tabs.length === 1 ? '' : 's'}${plan.skipped ? `, ${plan.skipped} skipped` : ''})`, ...(batchId ? { batchId } : {}) });
    return { spaceId, title: plan.title, tabCount: plan.tabs.length, skipped: plan.skipped, batchId };
  }

  /**
   * A share host that is new to this profile: links to it saved earlier still carry their keys.
   * Every stored text is cleaned once, in the library, the snapshots and the undo records, so no
   * later backup, sync item or request can carry one.
   */
  async redactionSweep(): Promise<number> {
    let cleaned = 0;
    const fields: Record<EntityStore, string[]> = { spaceGroups: ['title'], spaces: ['title', 'description'], tabGroups: ['title'], tabs: ['url', 'title', 'strictUrlKey', 'looseUrlKey', 'favIconUrl'] };
    await this.e.lib.commit(async (w) => {
      for (const store of PUSH_ORDER) for (const entity of await this.e.lib.all(store)) {
        const patch: Record<string, string> = {};
        for (const field of fields[store]) { const value = (entity as Record<string, unknown>)[field]; if (typeof value === 'string' && redactShareKey(value) !== value) patch[field] = redactShareKey(value); }
        if (Object.keys(patch).length) { w.patch(store, entity as never, patch as never); cleaned += 1; }
      }
    });
    const deep = <T>(row: T): T | null => { const before = JSON.stringify(row); const after = JSON.stringify(row, (_k, v: unknown) => (typeof v === 'string' ? redactShareKey(v) : v)); return after === before ? null : (JSON.parse(after) as T); };
    for (const name of ['versions', 'undoJournal'] as const) {
      const tx = this.e.lib.db.transaction(name, 'readwrite');
      for (const row of await tx.store.getAll()) { const clean = deep(row); if (clean) { await tx.store.put(clean as never); cleaned += 1; } }
      await tx.done;
    }
    // Local bookkeeping holds text too: the Kosha log, and Kosha sends that are queued to go out.
    // Secrets and the encryption key are left alone (they are not text a page or a person wrote).
    for (const key of await this.e.lib.db.getAllKeys('meta')) {
      if (key === 'secrets' || key === 'syncSecrets' || key === 'e2eKey') continue;
      const value = await this.e.lib.db.get('meta', key);
      const clean = value === undefined || value instanceof CryptoKey ? null : deep(value);
      if (clean !== null) { await this.e.lib.setMeta(key, clean); cleaned += 1; }
    }
    // The Kosha mirror holds its queue and log in memory; redact share summaries in place without overwriting concurrent adds.
    const cleanedShares = deep(this.shares);
    if (cleanedShares !== null) this.shares = cleanedShares;
    await this.e.integrations.kosha.load();
    return cleaned;
  }

  // ------------------------------------------------------------------------------------------
  // What the UI is told, and what it may ask
  // ------------------------------------------------------------------------------------------

  private blockedCount(key: BackendKey): number { return Object.keys(this.blocked[key] ?? {}).length; }

  view(): SyncView {
    const [s, d] = [this.rt.server, this.rt.gdrive];
    const locked = this.isLocked();
    const stuck = BACKEND_KEYS.reduce((n, k) => n + (this.enabled(k) ? this.blockedCount(k) : 0), 0);
    const tokenSaved = !!this.serverToken();
    const serverState: SyncBackendState = !tokenSaved || !this.config.serverEnabled ? 'unset' : !s.permission ? 'permissionRemoved' : locked ? 'locked' : s.testing ? 'testing' : s.running ? 'syncing'
      : s.error === 'unauthorized' ? 'unauthorized' : s.error === 'tooLarge' ? 'tooLarge' : s.error ? 'offline' : 'connected';
    const driveState: DriveSyncState = !this.config.gdriveEnabled ? 'unset' : !d.permission ? 'permissionRemoved' : d.testing ? 'connecting' : d.error === 'signInAgain' ? 'signInAgain' : locked ? 'locked' : d.running ? 'syncing' : d.error ? 'offline' : 'connected';
    return {
      server: { url: this.config.serverUrl, tokenSaved, state: serverState, blocked: this.blockedCount('server'), ...(s.lastSyncedAt ? { lastSyncedAt: s.lastSyncedAt } : {}), ...(s.message && s.error ? { message: s.message } : {}) },
      drive: { clientId: this.config.gdriveClientId, redirectUri: this.e.p.authRedirectUrl(), state: driveState, blocked: this.blockedCount('gdrive'), ...(d.lastSyncedAt ? { lastSyncedAt: d.lastSyncedAt } : {}), ...(d.message && d.error ? { message: d.message } : {}) },
      e2e: { state: locked ? 'locked' : this.migration ? 'migrating' : this.e2e.enabled ? 'on' : 'off', ...(this.migration ? { encrypting: this.migration.targetEncrypted } : {}), ...(this.migration && this.progress ? { migration: this.progress } : {}),
        ...(!locked && this.pausedByPeer() ? { error: 'Another device still has encryption on. Sending from this device is paused, so nothing that device wrote is published in readable form. Turn encryption off there as well, or turn it back on here.' } : {}), ...(locked && this.unlockError ? { error: this.unlockError } : !locked && this.migration && stuck > 0 ? { error: `${stuck} item${stuck === 1 ? '' : 's'} could not be sent in ${stuck === 1 ? 'its' : 'their'} new form, so the switch is not finished: ${stuck === 1 ? 'it is' : 'they are'} still on the server as before. Shorten or remove ${stuck === 1 ? 'it' : 'them'}, then press Retry blocked items.` } : {}) },
    };
  }

  handles(req: SwRpcRequest): req is Phase3Request {
    return req.type.startsWith('SYNC_') || ['CREATE_SHARE', 'LIST_SHARES', 'REVOKE_SHARE', 'IMPORT_SHARE'].includes(req.type);
  }

  async rpc(req: Phase3Request): Promise<unknown> {
    switch (req.type) {
      case 'SYNC_NOW': {
        const keys = BACKEND_KEYS.filter((k) => (req.backend ? k === req.backend : true) && this.enabled(k));
        if (keys.length === 0) throw new RpcError('UNAVAILABLE', 'Set up a sync destination in Settings → Sync & Sharing first.');
        await Promise.all(keys.map((k) => this.run(k, true)));
        await this.e.emit();
        return this.view();
      }
      case 'SYNC_CONFIGURE_SERVER': return this.configureServer(req.url, req.token);
      case 'SYNC_CONFIGURE_GDRIVE': return this.configureDrive(req.action, req.clientId);
      case 'SYNC_PREPARE_E2E': return this.prepareE2e(req.passphrase);
      case 'SYNC_SET_E2E': await this.setE2e(req.enabled, req.recoveryKey, req.saltB64); await this.e.emit(); return this.view();
      case 'SYNC_UNLOCK_E2E': await this.unlock(req.secret); await this.e.emit(); return this.view();
      case 'SYNC_CLEAR_BLOCKED': {
        for (const key of BACKEND_KEYS) if (!req.backend || req.backend === key) delete this.blocked[key];
        this.strikes.clear();
        await this.e.lib.setMeta('syncBlocked', this.blocked);
        await Promise.all(BACKEND_KEYS.filter((k) => this.enabled(k)).map((k) => this.run(k, true)));
        await this.e.emit();
        return this.view();
      }
      case 'CREATE_SHARE': return this.createShare(req);
      case 'LIST_SHARES': return this.listShares();
      case 'REVOKE_SHARE': return this.revokeShare(req.token);
      case 'IMPORT_SHARE': return this.importShare(req.bundle);
    }
  }

  /** Saves the server's address and token, then tries them. A refused save leaves everything as it was. */
  private async configureServer(rawUrl: string, token: string | null | undefined): Promise<SyncView> {
    const url = rawUrl.trim().replace(/\/+$/, '');
    const pattern = originPattern(url);
    if (!pattern) throw new RpcError('BAD_REQUEST', 'A server address starts with https:// (http:// only for a server on this computer).');
    const origin = originOf(url)!;
    const keepsToken = token === undefined && origin === this.secrets.serverTokenOrigin && !!this.secrets.serverToken;
    if (typeof token === 'string' || keepsToken) {
      // The page asked the browser for the site inside the click. Without it the token could never be used.
      if (!(await this.e.p.hasOriginPermission(pattern))) throw new RpcError('PERMISSION_MISSING', `Tabla needs your permission to reach ${pattern.replace(/^https?:\/\/|\/\*$/g, '')}.`);
    }
    const next: SyncSecrets = { ...this.secrets };
    if (token === null || (token === undefined && !keepsToken)) { delete next.serverToken; delete next.serverTokenOrigin; delete next.serverAccountId; }
    else if (typeof token === 'string') {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(token.trim())));
      // Tied to this server and no other: a later change of address leaves the token unusable until a new one is saved.
      Object.assign(next, { serverToken: token.trim(), serverTokenOrigin: origin, serverAccountId: [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('') });
    }
    // Another server, another account on it, or none: what the old one held says nothing about this one.
    const changed = next.serverTokenOrigin !== this.secrets.serverTokenOrigin || next.serverAccountId !== this.secrets.serverAccountId;
    this.secrets = next;
    this.config = { ...this.config, serverUrl: url, serverEnabled: !!next.serverToken };
    this.sessionEpoch += 1;
    if (changed) await this.forgetDestination('server');
    const host = shareHostOf(url);
    if (host && !this.hostHistory.includes(host)) { this.hostHistory = [...this.hostHistory, host]; await this.e.lib.setMeta('shareHostHistory', this.hostHistory); }
    await this.e.lib.setMeta('syncConfig', this.config);
    await this.e.lib.setMeta('syncSecrets', this.secrets);
    Object.assign(this.rt.server, { error: undefined, message: undefined, failures: 0, serverErrors: 0, notBefore: 0, maxBytes: SYNC_PUSH_MAX_BYTES, maxItems: Infinity });
    // A host that is new here may already sit in saved tabs with its keys: those are cleaned before anything is sent.
    if (setShareLinkHosts(this.redactionHosts()).length > 0 && (await this.redactionSweep()) > 0 && this.e.settings.backupEnabled) {
      // The newest backup file is written again now, so it no longer holds what was just cleaned.
      // Daily files from before today cannot be rewritten; they age out with the 14-day retention.
      this.e.spawn(this.e.backup.run());
    }
    await this.onPermissionsChanged();
    if (this.enabled('server')) { this.rt.server.testing = true; await this.run('server', true); }
    // A switch that was waiting on a destination that is gone now has nothing left to wait for.
    await this.finishMigration();
    await this.e.emit();
    return this.view();
  }

  private async configureDrive(action: 'connect' | 'disconnect', clientId?: string): Promise<SyncView> {
    this.drive = undefined;
    const driveEpoch = (this.driveConfigEpoch += 1);
    this.sessionEpoch += 1;
    if (action === 'disconnect') {
      // The next connection may be another Google account behind the same client ID: nothing is assumed held there.
      await this.forgetDestination('gdrive');
      delete this.cursors.gdrive;
      await this.e.lib.setMeta('syncCursors', this.cursors);
      if (driveEpoch !== this.driveConfigEpoch) return this.view();
      this.config = { ...this.config, gdriveEnabled: false };
      const { gdriveAccessToken: _token, gdriveTokenExpiresAt: _until, ...rest } = this.secrets;
      this.secrets = rest;
    } else {
      const id = (clientId ?? this.config.gdriveClientId).trim();
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) throw new RpcError('BAD_REQUEST', 'Paste the OAuth client ID from Google Cloud. It ends in .apps.googleusercontent.com.');
      if (!(await this.e.p.hasOriginPermission(`${this.driveApiBase}/*`))) throw new RpcError('PERMISSION_MISSING', 'Tabla needs your permission to reach Google Drive.');
      if (driveEpoch !== this.driveConfigEpoch) return this.view();
      // Signing in may reach another Google account, behind this client ID or another: which one
      // cannot be told. So nothing is assumed held there, no cursor is kept, and this device's
      // files there are rewritten in the form it sends now.
      await this.forgetDestination('gdrive');
      delete this.cursors.gdrive;
      this.driveForm = undefined;
      await this.e.lib.setMetaMany({ syncCursors: this.cursors, syncDriveForm: undefined });
      if (driveEpoch !== this.driveConfigEpoch) return this.view();
      this.config = { ...this.config, gdriveClientId: id, gdriveEnabled: true };
      this.rt.gdrive.testing = true;
      this.e.scheduleEmit();
      try { await this.signIn(true); } catch (err) {
        if (err instanceof StaleSession || driveEpoch !== this.driveConfigEpoch) {
          if (driveEpoch === this.driveConfigEpoch) this.rt.gdrive.testing = false;
          throw new RpcError('UNAVAILABLE', 'Google sign-in was superseded. Try again.');
        }
        this.config = { ...this.config, gdriveEnabled: false };
        this.rt.gdrive.testing = false;
        await this.e.lib.setMeta('syncConfig', this.config);
        throw new RpcError('UNAVAILABLE', err instanceof SyncAuthError ? 'Google sign-in did not finish. Try again.' : 'Google sign-in failed.');
      }
    }
    if (driveEpoch !== this.driveConfigEpoch) return this.view();
    await this.e.lib.setMeta('syncConfig', this.config);
    await this.e.lib.setMeta('syncSecrets', this.secrets);
    Object.assign(this.rt.gdrive, { error: undefined, message: undefined, failures: 0, serverErrors: 0, notBefore: 0 });
    await this.refreshPermissions();
    if (this.enabled('gdrive')) await this.run('gdrive', true);
    // A switch that was waiting on a destination that is gone now has nothing left to wait for.
    await this.finishMigration();
    await this.e.emit();
    return this.view();
  }
}
