import {
  ALARM, BRAND, KOSHA_LOG_MAX, KOSHA_SWEEP_MIN, KoshaCaptureEnvelopeV1, SCHEMA_VERSION, SYNC_RETRY_BASE_MS, SYNC_RETRY_MAX_MS, UNDO_TOAST_MS, originPattern, redactShareKey,
  type KoshaCaptureEnvelope, type KoshaLogEntry, type KoshaTestResult, type KoshaView, type Space, type TabRecord,
} from '@tabla/shared-schema';
import type { Platform } from '../platform';
import type { CommitEvent, Library } from '../storage/library';

type Kind = KoshaCaptureEnvelope['kind'];
/** A send waiting to go out (or to be retried). Kept in the database so a worker restart loses none. */
interface QueuedSend { id: string; kind: Kind; spaceId: string; /** For the archive of a whole Space: the Space as Kosha knew it, when it stopped being mirrored. */ was?: { title: string; color: Space['color']; byAi: boolean }; /** For an archive of tabs: each tab as it last was in this Space. */ items?: Left[]; attempts: number; nextAt: number; /** Asked for by the person ("Sync now"): sent even while automatic syncing is off. */ explicit?: true }
/** Tabs a person took out of a Knowledge Space, waiting out the undo window before Kosha is told. */
interface PendingArchive { id: string; spaceId: string; items: Left[]; fireAt: number }
/**
 * A tab as it was when it left a mirrored Space. Kosha is told about that page, the one it holds.
 * Where the tab went and what it shows now is not Kosha's to know: it may be in a Work Space.
 */
interface Left { tabId: string; url: string; strictUrlKey: string; title: string }
const left = (t: TabRecord): Left => ({ tabId: t.id, url: t.url, strictUrlKey: t.strictUrlKey, title: t.title });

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

/** How long the browser's own changes to a mirrored Space are gathered before one send. */
const ENGINE_COALESCE_MS = 5_000;
/** How long after the last mirrored Space the summary note waits for another. */
const ANNOUNCE_QUIET_MS = 4_000;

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
  /** Counts changes of server or token (see reset). A send begun under an earlier count is abandoned. */
  private configuration = 0;
  /** The send whose request is out right now. */
  private sending: QueuedSend | undefined;
  /** Spaces whose next successful upsert should be announced (an AI or manual first sync). */
  private announce = new Set<string>();

  constructor(private readonly p: Platform, private readonly lib: Library, private readonly host: KoshaHost) {}

  async load(): Promise<void> {
    const m = <T>(k: string) => this.lib.getMeta<T>(k);
    // An archive saved by an earlier build named its tabs by id only. It is dropped: what it would
    // send can only be read from where those tabs are now, which is the very thing never to send.
    this.queue = ((await m<QueuedSend[]>('koshaQueue')) ?? []).filter((q) => (q.kind !== 'space_archive_items' || Array.isArray(q.items)) && (q.kind !== 'space_archive' || !!q.was));
    this.pending = ((await m<PendingArchive[]>('koshaPendingArchives')) ?? []).filter((x) => Array.isArray(x.items));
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
  /** May Tabla send on its own? Only with the "Sync Knowledge spaces" switch on. "Sync now" does not ask this. */
  automatic(): boolean { return this.ready() && this.host.settings().koshaAutoSync; }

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
    // A change from another device is that device's to mirror. Everything else is looked at: what the
    // browser did (a page opened or navigated) can add to Kosha, but only a person's action can take away.
    if (event.origin === 'sync') return;
    this.work = this.work.then(() => this.react(event)).catch((err) => this.p.log('kosha mirror failed', err));
  }
  private work: Promise<void> = Promise.resolve();
  /** Resolves when every commit seen so far has been dealt with (tests). */
  settled(): Promise<void> { return this.work.then(() => this.draining); }

  private async react(event: CommitEvent): Promise<void> {
    if (!this.configured()) return;
    // An undo brings tabs back: they are no longer waiting to be archived, and a later close starts its own window.
    if (event.undoOf) {
      const back = new Map(event.ops.filter((op) => op.store === 'tabs' && op.post.state === 0).map((op) => [op.post.id, (op.post as TabRecord).spaceId]));
      this.pending = this.pending.map((x) => ({ ...x, items: x.items.filter((i) => back.get(i.tabId) !== x.spaceId) })).filter((x) => x.items.length > 0);
      // An archive already past its window but not delivered yet (the server was down) is withdrawn
      // the same way. Left queued, it would go out the moment the tab is closed again, inside the new undo window.
      // The one on its way this moment is withdrawn too: its request cannot be called back, but if
      // it fails there must be nothing left of the restored tab to try again with (see drain).
      for (const q of this.queue) if (q.kind === 'space_archive_items') q.items = (q.items ?? []).filter((i) => back.get(i.tabId) !== q.spaceId);
      this.queue = this.queue.filter((q) => q.kind !== 'space_archive_items' || q === this.sending || (q.items ?? []).length > 0);
    }
    const auto = this.automatic();
    const byPerson = event.origin !== 'engine';
    const upserts = new Set<string>();
    const archives = new Map<string, Left[]>();
    for (const op of event.ops) {
      if (op.store === 'spaces') {
        const [pre, post] = [op.pre as Space | null, op.post as Space];
        if (byPerson && mirrored(pre) && !mirrored(post)) {
          // Back to Work, archived or deleted: the whole Space leaves Kosha, and nothing about it is still owed.
          // Recorded even while automatic sync is paused so resuming sends the removal instead of dropping it.
          this.pending = this.pending.filter((x) => x.spaceId !== post.id);
          this.queue = this.queue.filter((x) => x.spaceId !== post.id);
          // Kosha is told under the name it knows. What the Space is called or coloured afterwards, as a
          // Work Space, is not Kosha's to learn from a retry.
          this.enqueue('space_archive', post.id, { was: { title: pre!.title, color: pre!.color, byAi: pre!.spaceKindSource === 'ai' } });
        } else if (byPerson && mirrored(post) && (!mirrored(pre) || pre!.title !== post.title || pre!.color !== post.color)) {
          // Mirrored again: an archive of it that never went out is no longer wanted.
          this.queue = this.queue.filter((x) => !(x.spaceId === post.id && x.kind === 'space_archive'));
          if (auto) {
            if (!mirrored(pre)) this.announce.add(post.id);
            upserts.add(post.id);
          }
        }
        continue;
      }
      if (op.store !== 'tabs') continue;
      const [pre, post] = [op.pre as TabRecord | null, op.post as TabRecord];
      if (post.importedFrom === 'workona-resource') continue;
      // Left a Space: closed, or moved elsewhere. Only a person's own action counts, and never its undo.
      // Recorded even while automatic sync is paused; maySend() holds delivery until sync resumes.
      if (pre && pre.state === 0 && !liveIn(post, pre.spaceId) && event.origin === 'user' && !event.undoOf) archives.set(pre.spaceId, [...(archives.get(pre.spaceId) ?? []), left(pre)]);
      // Arrived in, or changed inside, a Space (an undo bringing a tab back lands here too).
      if (auto && post.state === 0 && (!liveIn(pre, post.spaceId) || pre!.url !== post.url || pre!.title !== post.title)) upserts.add(post.spaceId);
    }
    for (const [spaceId, items] of archives) {
      if (!mirrored(await this.lib.get('spaces', spaceId))) continue;
      this.pending.push({ id: `a${this.p.clock.now()}-${++this.seq}`, spaceId, items, fireAt: this.p.clock.now() + UNDO_TOAST_MS });
    }
    // What the browser did on its own (a page loading, a title arriving) comes in bursts: one send a few seconds later covers them.
    if (auto) for (const spaceId of upserts) if (mirrored(await this.lib.get('spaces', spaceId))) this.enqueue('space_upsert', spaceId, { delay: byPerson ? 0 : ENGINE_COALESCE_MS });
    await this.persist();
    this.arm();
    this.host.changed();
    // What can go now goes now; the timer and the alarm are for what must wait.
    if (this.ready() && this.queue.some((q) => q.nextAt <= this.p.clock.now())) void this.sweep();
  }

  private enqueue(kind: Kind, spaceId: string, { items, was, delay = 0, explicit = false }: { items?: Left[]; was?: QueuedSend['was']; delay?: number; explicit?: boolean } = {}): void {
    // One whole-Space send is enough however many edits asked for it. A person's request makes a waiting one go now.
    // The one being sent this moment does not count: its body is already built, so a later edit needs a send of its own.
    const waiting = kind === 'space_archive_items' ? undefined : this.queue.find((q) => q.kind === kind && q.spaceId === spaceId && q.attempts === 0 && q !== this.sending);
    if (waiting) { if (delay === 0) waiting.nextAt = Math.min(waiting.nextAt, this.p.clock.now()); if (explicit) waiting.explicit = true; return; }
    this.queue.push({ id: `q${this.p.clock.now()}-${++this.seq}`, kind, spaceId, ...(items ? { items } : {}), ...(was ? { was } : {}), attempts: 0, nextAt: this.p.clock.now() + delay, ...(explicit ? { explicit: true as const } : {}) });
  }

  /** Sends every mirrored Space again: after syncing is switched back on, to catch up on what changed meanwhile. */
  async catchUp(): Promise<void> {
    for (const s of await this.lib.all('spaces')) if (mirrored(s)) this.enqueue('space_upsert', s.id);
    await this.persist();
    await this.sweep();
  }

  /** "Sync now", and the first sync of a Space the AI or the person just made Knowledge. */
  async syncSpace(spaceId: string): Promise<void> {
    this.announce.add(spaceId);
    this.enqueue('space_upsert', spaceId, { explicit: true });
    await this.persist();
    await this.sweep();
  }

  // ------------------------------------------------------------------------------------------
  // Timers
  // ------------------------------------------------------------------------------------------

  /** Sets the timer for the next thing owed, and the alarm that covers a worker that sleeps through it. */
  private arm(): void {
    if (this.timer) { this.p.clock.clearTimeout(this.timer); this.timer = undefined; }
    const times = [...this.pending.map((x) => x.fireAt), ...(this.ready() ? this.queue.filter((x) => this.maySend(x)).map((x) => x.nextAt) : [])];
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
      const gone: Left[] = [];
      for (const item of due.items) if (!liveIn(await this.lib.get('tabs', item.tabId), due.spaceId)) gone.push(item);
      // Queued even while automatic syncing is paused: it then waits (see maySend) and goes out when
      // syncing is switched on again. Dropped here, Kosha would keep a tab the person closed.
      if (gone.length && this.configured() && mirrored(await this.lib.get('spaces', due.spaceId))) this.enqueue('space_archive_items', due.spaceId, { items: gone });
    }
    let sent = 0;
    while (this.ready()) {
      const next = this.queue.filter((q) => q.nextAt <= this.p.clock.now() && this.maySend(q))[0];
      if (!next) break;
      this.sending = next;
      let outcome: 'ok' | 'dropped' | 'retry';
      try { outcome = await this.send(next); } finally { this.sending = undefined; }
      // Every tab of this archive was brought back while it was on its way: nothing is left to retry.
      if (outcome === 'retry' && next.kind === 'space_archive_items' && (next.items ?? []).length === 0) outcome = 'dropped';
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
    if (sent) this.announceSoon(sent);
  }

  private maySend(q: QueuedSend): boolean { return !!q.explicit || this.host.settings().koshaAutoSync; }

  /** Spaces mirrored close together (the AI sorting a library) are announced once, with their count. */
  private announceSoon(count: number): void {
    this.announced += count;
    if (this.announceTimer) this.p.clock.clearTimeout(this.announceTimer);
    this.announceTimer = this.p.clock.setTimeout(() => { const n = this.announced; this.announced = 0; this.announceTimer = undefined; if (n) this.host.synced(n); }, ANNOUNCE_QUIET_MS);
  }
  private announced = 0;
  private announceTimer: unknown;

  // ------------------------------------------------------------------------------------------
  // Sending
  // ------------------------------------------------------------------------------------------

  /** The envelope for a queued send, built from one consistent read snapshot of Space and tabs. Null when there is nothing to say. */
  private async envelope(q: QueuedSend): Promise<KoshaCaptureEnvelope | null> {
    const tx = this.lib.db.transaction(['spaces', 'tabs'], 'readonly');
    const space = await tx.objectStore('spaces').get(q.spaceId);
    if (!space || space.isTemporary) { await tx.done; return null; }
    if (q.kind === 'space_upsert' && !mirrored(space)) { await tx.done; return null; }
    // Checked again at every try: an archive that failed earlier must not go out after the Space or the tab came back.
    if (q.kind === 'space_archive' && (mirrored(space) || !q.was)) { await tx.done; return null; }
    if (q.kind === 'space_archive_items' && !mirrored(space)) { await tx.done; return null; }
    const now = new Date(this.p.clock.now()).toISOString();
    let tabs: Left[] = [];
    if (q.kind === 'space_upsert') {
      const all = await tx.objectStore('tabs').index('bySpace').getAll(space.id);
      tabs = all.filter((t) => t.state === 0 && t.importedFrom !== 'workona-resource').sort((a, b) => a.order - b.order).map(left);
    } else if (q.kind === 'space_archive_items') {
      // The library is asked one thing only: is the tab back in this Space? What is sent is the page
      // as it was here. The tab's record now may describe another Space and another page.
      for (const item of q.items ?? []) if (!liveIn(await tx.objectStore('tabs').get(item.tabId), space.id)) tabs.push(item);
    }
    await tx.done;
    const items = tabs
      .filter((t) => /^https?:\/\//i.test(t.url))
      .map((t) => { const url = redactShareKey(t.url); return { tabId: t.tabId, url, strictUrlKey: redactShareKey(t.strictUrlKey), title: redactShareKey(t.title), capturedAt: now }; });
    if (q.kind === 'space_archive_items' && items.length === 0) return null;
    const built = { source: 'tabla' as const, kind: q.kind, meta: { captured_at: now, client: BRAND.clientId, schema_version: SCHEMA_VERSION }, payload: { spaceId: space.id, spaceTitle: redactShareKey(q.was?.title ?? space.title), spaceColor: q.was?.color ?? space.color, spaceKindSource: (q.was ? q.was.byAi : space.spaceKindSource === 'ai') ? 'ai' as const : 'user' as const, items } };
    // The schema is the last gate: an envelope that still carries a share key is never sent.
    const checked = KoshaCaptureEnvelopeV1.safeParse(built);
    return checked.success ? checked.data : null;
  }

  private async post(envelope: unknown, to = { url: this.host.settings().koshaUrl, token: this.host.token() }): Promise<{ status: number } | 'network'> {
    try {
      const res = await this.p.fetch(`${to.url.replace(/\/+$/, '')}/api/captures`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${to.token}` }, body: JSON.stringify(envelope) });
      return { status: res.status };
    } catch { return 'network'; }
  }

  private async send(q: QueuedSend): Promise<'ok' | 'dropped' | 'retry'> {
    // The server and token this send is for. If they are changed while it is being put together or
    // is on its way, it was meant for the old server: it is never posted to the new one, and its
    // answer says nothing about the new one.
    const [configuration, to] = [this.configuration, { url: this.host.settings().koshaUrl, token: this.host.token() }];
    const envelope = await this.envelope(q);
    if (!envelope || configuration !== this.configuration) return 'dropped';
    const entry = { spaceId: q.spaceId, spaceTitle: envelope.payload.spaceTitle, kind: q.kind, count: envelope.payload.items.length };
    const res = await this.post(envelope, to);
    if (configuration !== this.configuration) return 'dropped';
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
    const configuration = this.configuration;
    const res = await this.post(probe);
    // The address or token changed while the test was on its way: this answer is about the old server.
    if (configuration !== this.configuration) return { state: 'unset' };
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
    // Whatever was queued was meant for the old server: none of it follows to a new one.
    this.configuration += 1;
    this.queue = [];
    this.pending = [];
    this.announce.clear();
    this.unsupported = false;
    this.lastState = undefined;
    this.lastMessage = undefined;
    await this.refreshPermission();
    await this.persist();
    this.host.changed();
  }
}
