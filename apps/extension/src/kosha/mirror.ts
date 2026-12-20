import {
  ALARM, BRAND, KOSHA_LOG_MAX, KOSHA_SWEEP_MIN, KoshaCaptureEnvelopeV1, SCHEMA_VERSION, SYNC_RETRY_BASE_MS, SYNC_RETRY_MAX_MS, UNDO_TOAST_MS, originPattern, redactShareKey,
  type KoshaCaptureEnvelope, type KoshaLogEntry, type KoshaTestResult, type KoshaView, type Space, type TabRecord,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { CommitEvent, Library } from '../storage/library';

type Kind = KoshaCaptureEnvelope['kind'];
/** A send waiting to go out (or to be retried). Kept in the database so a worker restart loses none. */
interface QueuedSend { id: string; kind: Kind; spaceId: string; tabIds?: string[]; attempts: number; nextAt: number }
/** Tabs a person took out of a Knowledge Space, waiting out the undo window before Kosha is told. */
interface PendingArchive { id: string; spaceId: string; tabIds: string[]; fireAt: number }

export interface KoshaHost {
  settings(): { koshaUrl: string; koshaAutoSync: boolean };
  token(): string | undefined;
  /** Something the Settings page shows has changed. */
  changed(): void;
  /** Spaces were mirrored: one calm note, however many. */
  synced(count: number): void;
  /** Random number in [0, 1), for retry jitter. */
  random(): number;
}

const liveIn = (t: TabRecord | null | undefined, spaceId: string) => !!t && t.state === 0 && t.spaceId === spaceId;
const mirrored = (s: Space | null | undefined) => !!s && s.state === 0 && !s.isTemporary && s.spaceKind === 'knowledge' && s.koshaSyncEnabled;

/**
 * The one-way Tabla -> Kosha mirror, run by the extension alone. A Knowledge Space with syncing on
 * is sent to the person's Kosha server; tabs they close or move out are archived there once the
 * undo window has passed; a Space flipped back to Work, archived or deleted is archived whole.
 *
 * What never reaches Kosha: unnamed (Unsaved) Spaces, tabs imported from Workona's saved
 * resources, and a share link's key. What never triggers an archive: anything Tabla did itself
 * (switching, the Vault, recovery, the mass-shrink guard), a change from another device, or
 * pausing a Space's window. Nothing Kosha does ever closes a browser tab.
 */
export class KoshaMirror {
  private queue: QueuedSend[] = [];
  private pending: PendingArchive[] = [];
  private log: KoshaLogEntry[] = [];
  private unsupported = false;
  private lastState: KoshaView['state'] | undefined;
  private lastMessage: string | undefined;
  private permission = true;
  private draining: Promise<void> | undefined;
  private timer: unknown;
  private seq = 0;
  /** Spaces whose next successful upsert should be announced (an AI or manual first sync). */
  private announce = new Set<string>();

  constructor(private readonly p: Platform, private readonly lib: Library, private readonly host: KoshaHost) {}

  async load(): Promise<void> {
    const m = <T>(k: string) => this.lib.getMeta<T>(k);
    this.queue = (await m<QueuedSend[]>('koshaQueue')) ?? [];
    this.pending = (await m<PendingArchive[]>('koshaPendingArchives')) ?? [];
    this.log = (await m<KoshaLogEntry[]>('koshaSyncLog')) ?? [];
    this.unsupported = (await m<boolean>('koshaServerUnsupported')) ?? false;
    await this.refreshPermission();
    // Timers died with the previous worker: whatever is owed is picked up now, and by the alarm.
    if (this.pending.length || this.queue.length) this.arm();
  }

  private async persist(): Promise<void> {
    await this.lib.setMeta('koshaQueue', this.queue);
    await this.lib.setMeta('koshaPendingArchives', this.pending);
    await this.lib.setMeta('koshaSyncLog', this.log);
    await this.lib.setMeta('koshaServerUnsupported', this.unsupported);
  }

  /** An address and a token are the person's consent; the browser must also allow the site. */
  configured(): boolean { return !!this.host.settings().koshaUrl && !!this.host.token(); }
  ready(): boolean { return this.configured() && this.permission && !this.unsupported; }

  async refreshPermission(): Promise<void> {
    const pattern = originPattern(this.host.settings().koshaUrl);
    this.permission = !pattern ? false : await this.p.hasOriginPermission(pattern);
  }

  view(): KoshaView {
    const { koshaUrl, koshaAutoSync } = this.host.settings();
    const state: KoshaView['state'] = !this.configured() ? 'unset' : !this.permission ? 'permissionRemoved' : this.unsupported ? 'unsupported' : this.lastState ?? 'connected';
    const lastOk = this.log.find((e) => e.status === 'ok' && e.kind !== 'probe');
    const message = state === 'unsupported' ? 'This Kosha server does not accept Tabla yet' : state === 'permissionRemoved' ? 'Permission removed' : this.lastMessage;
    return { url: koshaUrl, tokenSaved: !!this.host.token(), state, ...(message ? { message } : {}), autoSync: koshaAutoSync, ...(lastOk ? { lastSyncAt: lastOk.at } : {}), pending: this.queue.length + this.pending.length, log: this.log };
  }

  private note(entry: Omit<KoshaLogEntry, 'at'>): void {
    this.log = [{ at: this.p.clock.now(), ...entry }, ...this.log].slice(0, KOSHA_LOG_MAX);
  }

  // ------------------------------------------------------------------------------------------
  // What a commit means for Kosha
  // ------------------------------------------------------------------------------------------

  /** Called after every commit. Decides only what to queue; it reads nothing and sends nothing here. */
  onCommit(event: CommitEvent): void {
    if (event.origin === 'sync' || event.origin === 'engine') return;
    this.work = this.work.then(() => this.react(event)).catch((err) => this.p.log('kosha mirror failed', err));
  }
  private work: Promise<void> = Promise.resolve();
  /** Resolves when every commit seen so far has been dealt with (tests). */
  settled(): Promise<void> { return this.work.then(() => this.draining); }

  private async react(event: CommitEvent): Promise<void> {
    if (!this.configured()) return;
    const upserts = new Set<string>();
    const archives = new Map<string, string[]>();
    for (const op of event.ops) {
      if (op.store === 'spaces') {
        const [pre, post] = [op.pre as Space | null, op.post as Space];
        if (mirrored(pre) && !mirrored(post)) {
          // Back to Work, archived or deleted: the whole Space leaves Kosha, and nothing about it is still owed.
          this.pending = this.pending.filter((x) => x.spaceId !== post.id);
          this.queue = this.queue.filter((x) => x.spaceId !== post.id);
          this.enqueue('space_archive', post.id);
        } else if (mirrored(post) && (!mirrored(pre) || pre!.title !== post.title || pre!.color !== post.color)) {
          if (!mirrored(pre)) this.announce.add(post.id);
          upserts.add(post.id);
        }
        continue;
      }
      if (op.store !== 'tabs') continue;
      const [pre, post] = [op.pre as TabRecord | null, op.post as TabRecord];
      if (post.importedFrom === 'workona-resource') continue;
      // Left a Space: closed, or moved elsewhere. Only a person's own action counts, and never its undo.
      if (pre && pre.state === 0 && !liveIn(post, pre.spaceId) && event.origin === 'user' && !event.undoOf) archives.set(pre.spaceId, [...(archives.get(pre.spaceId) ?? []), post.id]);
      // Arrived in, or changed inside, a Space (an undo bringing a tab back lands here too).
      if (post.state === 0 && (!liveIn(pre, post.spaceId) || pre!.url !== post.url || pre!.title !== post.title)) upserts.add(post.spaceId);
    }
    for (const [spaceId, tabIds] of archives) {
      if (!mirrored(await this.lib.get('spaces', spaceId))) continue;
      this.pending.push({ id: `a${this.p.clock.now()}-${++this.seq}`, spaceId, tabIds, fireAt: this.p.clock.now() + UNDO_TOAST_MS });
    }
    for (const spaceId of upserts) if (mirrored(await this.lib.get('spaces', spaceId))) this.enqueue('space_upsert', spaceId);
    await this.persist();
    this.arm();
    this.host.changed();
    // What can go now goes now; the timer and the alarm are for what must wait.
    if (this.ready() && this.queue.some((q) => q.nextAt <= this.p.clock.now())) void this.sweep();
  }

  private enqueue(kind: Kind, spaceId: string, tabIds?: string[]): void {
    // One whole-Space send is enough however many edits asked for it.
    if (kind !== 'space_archive_items' && this.queue.some((q) => q.kind === kind && q.spaceId === spaceId && q.attempts === 0)) return;
    this.queue.push({ id: `q${this.p.clock.now()}-${++this.seq}`, kind, spaceId, ...(tabIds ? { tabIds } : {}), attempts: 0, nextAt: this.p.clock.now() });
  }

  /** "Sync now", and the first sync of a Space the AI or the person just made Knowledge. */
  async syncSpace(spaceId: string): Promise<void> {
    this.announce.add(spaceId);
    this.enqueue('space_upsert', spaceId);
    await this.persist();
    await this.sweep();
  }

  // ------------------------------------------------------------------------------------------
  // Timers
  // ------------------------------------------------------------------------------------------

  /** Sets the timer for the next thing owed, and the alarm that covers a worker that sleeps through it. */
  private arm(): void {
    if (this.timer) { this.p.clock.clearTimeout(this.timer); this.timer = undefined; }
    const times = [...this.pending.map((x) => x.fireAt), ...(this.ready() ? this.queue.map((x) => x.nextAt) : [])];
    if (times.length === 0) { void this.p.chrome.alarms.clear(ALARM.koshaSweep); return; }
    const wait = Math.max(0, Math.min(...times) - this.p.clock.now());
    this.timer = this.p.clock.setTimeout(() => { this.timer = undefined; void this.sweep(); }, wait);
    // Chrome will not fire an alarm sooner than 30 s: this is the upper bound after a restart, the timer is the 8 s.
    void this.p.chrome.alarms.get(ALARM.koshaSweep).then((a) => (a ? undefined : this.p.chrome.alarms.create(ALARM.koshaSweep, { periodInMinutes: KOSHA_SWEEP_MIN })));
  }

  /** Turns archives whose undo window has passed into sends, then sends what is due. */
  sweep(): Promise<void> {
    this.draining = (this.draining ?? Promise.resolve()).then(() => this.drain()).catch((err) => this.p.log('kosha sweep failed', err));
    return this.draining;
  }

  private async drain(): Promise<void> {
    const now = this.p.clock.now();
    for (const due of this.pending.filter((x) => x.fireAt <= now)) {
      this.pending = this.pending.filter((x) => x !== due);
      // The library is the truth: a tab the person brought back (undo) is in its Space again and is left alone.
      const gone: string[] = [];
      for (const id of due.tabIds) if (!liveIn(await this.lib.get('tabs', id), due.spaceId)) gone.push(id);
      if (gone.length && mirrored(await this.lib.get('spaces', due.spaceId))) this.enqueue('space_archive_items', due.spaceId, gone);
    }
    let sent = 0;
    while (this.ready()) {
      const next = this.queue.filter((q) => q.nextAt <= this.p.clock.now())[0];
      if (!next) break;
      const outcome = await this.send(next);
      if (outcome === 'retry') {
        next.attempts += 1;
        const base = Math.min(SYNC_RETRY_BASE_MS * 2 ** (next.attempts - 1), SYNC_RETRY_MAX_MS);
        next.nextAt = this.p.clock.now() + Math.round(base * (0.8 + 0.4 * this.host.random()));
      } else {
        this.queue = this.queue.filter((q) => q !== next);
        if (outcome === 'ok' && next.kind === 'space_upsert' && this.announce.delete(next.spaceId)) sent += 1;
      }
    }
    await this.persist();
    this.arm();
    this.host.changed();
    if (sent) this.host.synced(sent);
  }

  // ------------------------------------------------------------------------------------------
  // Sending
  // ------------------------------------------------------------------------------------------

  /** The envelope for a queued send, built from the library as it is now. Null when there is nothing to say. */
  private async envelope(q: QueuedSend): Promise<KoshaCaptureEnvelope | null> {
    const space = await this.lib.get('spaces', q.spaceId);
    if (!space || space.isTemporary) return null;
    if (q.kind === 'space_upsert' && !mirrored(space)) return null;
    const now = new Date(this.p.clock.now()).toISOString();
    let tabs: TabRecord[] = [];
    if (q.kind === 'space_upsert') tabs = await this.lib.tabsOf(space.id);
    else if (q.kind === 'space_archive_items') tabs = (await Promise.all((q.tabIds ?? []).map((id) => this.lib.get('tabs', id)))).filter((t): t is TabRecord => !!t);
    const items = tabs
      .filter((t) => t.importedFrom !== 'workona-resource' && /^https?:\/\//i.test(t.url))
      .map((t) => { const url = redactShareKey(t.url); return { tabId: t.id, url, strictUrlKey: redactShareKey(t.strictUrlKey), title: redactShareKey(t.title), capturedAt: now }; });
    if (q.kind === 'space_archive_items' && items.length === 0) return null;
    const built = { source: 'tabla' as const, kind: q.kind, meta: { captured_at: now, client: BRAND.clientId, schema_version: SCHEMA_VERSION }, payload: { spaceId: space.id, spaceTitle: redactShareKey(space.title), spaceColor: space.color, spaceKindSource: space.spaceKindSource === 'ai' ? 'ai' as const : 'user' as const, items } };
    // The schema is the last gate: an envelope that still carries a share key is never sent.
    const checked = KoshaCaptureEnvelopeV1.safeParse(built);
    return checked.success ? checked.data : null;
  }

  private async post(envelope: unknown): Promise<{ status: number } | 'network'> {
    try {
      const res = await this.p.fetch(`${this.host.settings().koshaUrl.replace(/\/+$/, '')}/api/captures`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.host.token()}` }, body: JSON.stringify(envelope) });
      return { status: res.status };
    } catch { return 'network'; }
  }

  private async send(q: QueuedSend): Promise<'ok' | 'dropped' | 'retry'> {
    const envelope = await this.envelope(q);
    if (!envelope) return 'dropped';
    const entry = { spaceId: q.spaceId, spaceTitle: envelope.payload.spaceTitle, kind: q.kind, count: envelope.payload.items.length };
    const res = await this.post(envelope);
    if (res === 'network') { this.lastState = 'network'; this.lastMessage = 'Could not reach the Kosha server'; this.note({ ...entry, status: 'retry', error: 'Could not reach the Kosha server' }); return 'retry'; }
    if (res.status >= 200 && res.status < 300) {
      this.lastState = 'connected'; this.lastMessage = undefined;
      this.note({ ...entry, status: 'ok' });
      if (q.kind === 'space_upsert') await this.lib.commit(async (w) => { const s = await w.get('spaces', q.spaceId); if (s) w.patch('spaces', s, { koshaLastSyncedAt: this.p.clock.now() }); }, { origin: 'engine' });
      return 'ok';
    }
    // Asked to slow down or wait: try again later. Any other refusal will not change by repeating it.
    if (res.status === 408 || res.status === 429 || res.status >= 500) { this.note({ ...entry, status: 'retry', error: `The server answered ${res.status}` }); return 'retry'; }
    if (res.status === 422) { this.unsupported = true; this.note({ ...entry, status: 'error', error: 'This Kosha server does not accept Tabla yet' }); return 'dropped'; }
    if (res.status === 401 || res.status === 403) { this.lastState = 'unauthorized'; this.lastMessage = 'Kosha did not accept this token'; }
    this.note({ ...entry, status: 'error', error: res.status === 401 || res.status === 403 ? 'Kosha did not accept this token' : `The server refused it (${res.status})` });
    return 'dropped';
  }

  /** "Save & test": asks the server whether it takes Tabla captures at all, with a capture that holds no tabs. */
  async test(): Promise<KoshaTestResult> {
    await this.refreshPermission();
    if (!this.configured()) return { state: 'unset' };
    if (!this.permission) return { state: 'permissionRemoved', message: 'Permission removed' };
    const now = new Date(this.p.clock.now()).toISOString();
    const probe = { source: 'tabla', kind: 'space_upsert', meta: { captured_at: now, client: BRAND.clientId, schema_version: SCHEMA_VERSION }, payload: { spaceId: 'tabla-connection-test', spaceTitle: 'Tabla connection test', spaceColor: 'neutral', spaceKindSource: 'user', items: [] } };
    const res = await this.post(probe);
    const entry = { spaceId: '', spaceTitle: 'Connection test', kind: 'probe' as const, count: 0 };
    let out: KoshaTestResult;
    if (res === 'network') out = { state: 'network', message: 'Could not reach the Kosha server' };
    else if (res.status >= 200 && res.status < 300) out = { state: 'connected' };
    else if (res.status === 422) out = { state: 'unsupported', message: 'This Kosha server does not accept Tabla yet' };
    else if (res.status === 401 || res.status === 403) out = { state: 'unauthorized', message: 'Kosha did not accept this token' };
    else out = { state: 'network', message: `The server answered ${res.status}` };
    // A server that takes Tabla now (after an update) lifts the pause; one that does not sets it.
    this.unsupported = out.state === 'unsupported';
    this.lastState = out.state === 'unsupported' ? undefined : out.state;
    this.lastMessage = out.message;
    this.note({ ...entry, status: out.state === 'connected' ? 'ok' : 'error', ...(out.message ? { error: out.message } : {}) });
    await this.persist();
    this.arm();
    this.host.changed();
    if (out.state === 'connected') void this.sweep();
    return out;
  }

  /** The address or token changed: what was learned about the old server no longer holds. */
  async reset(): Promise<void> {
    this.unsupported = false;
    this.lastState = undefined;
    this.lastMessage = undefined;
    await this.refreshPermission();
    await this.persist();
    this.host.changed();
  }
}
