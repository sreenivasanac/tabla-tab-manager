import {
  BRIDGE_BACKOFF_MAX_MS, BRIDGE_BACKOFF_MIN_MS, BRIDGE_CHUNK_RETRIES, BRIDGE_PROTOCOL_VERSION, BRIDGE_RPC_TIMEOUT_MS, NO_BRIDGE_CAPABILITIES, NativeBridgeMessageV1, SCHEMA_VERSION,
  type BridgeCapabilities, type BridgeDomainType, type BridgeErrorCode, type BridgePayloads, type NativeBridgeMessage,
  redactShareKey,
} from '@tabla/shared-schema';
import type { Clock } from '../platform';
import { ChunkAssembler, chunkFrames, needsChunking, sha256Hex, utf8 } from './chunker';

/** The slice of chrome.runtime.Port the client uses, so tests can stand in for it. */
export interface NativePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

export class BridgeError extends Error {
  constructor(public readonly code: BridgeErrorCode | 'ERR_DISCONNECTED', message: string) { super(message); }
}

export type BridgeState = 'disconnected' | 'connecting' | 'connected';

export interface BridgeHost {
  /** Opens the native port (chrome.runtime.connectNative). Returns null where the browser has none. */
  connect(): NativePort | null;
  /** Reads and clears chrome.runtime.lastError, so a missing host never shows as an unchecked error. */
  lastError(): string | undefined;
  clock: Clock;
  identity(): { deviceId: string; profileLabel: string };
  /** The Mac app answered hello: it is ready for the library. */
  onConnected(capabilities: BridgeCapabilities, version: string | undefined): void | Promise<void>;
  onDisconnected(): void;
  /** A request from the Mac app. The resolved value is sent back as its answer; a throw is sent as an error. */
  onRequest(type: BridgeDomainType, payload: Record<string, unknown>): Promise<unknown>;
  log(...args: unknown[]): void;
}

type ReqType = keyof BridgePayloads;

/**
 * The extension's end of the bridge to the Mac app. It opens the native port, says hello, keeps
 * requests and their answers together, sends anything large in chunks and verifies what arrives
 * in chunks. When the port drops it tries again after 1 s, doubling up to 30 s.
 */
export class BridgeClient {
  state: BridgeState = 'disconnected';
  capabilities: BridgeCapabilities = NO_BRIDGE_CAPABILITIES;
  version: string | undefined;
  /** Checksum of the last message sent in chunks, and of the same message as the Mac app verified it. */
  lastChunked: { type: string; bytes: number; sha256: string } | undefined;
  private port: NativePort | null = null;
  private backoff = BRIDGE_BACKOFF_MIN_MS;
  private retryTimer: unknown;
  private seq = 0;
  private pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: unknown }>();
  private assembler = new ChunkAssembler();
  /** Chunked transfers the Mac app has not acknowledged yet, kept so a rejected one can be resent. */
  private unacked = new Map<string, { frames: NativeBridgeMessage[]; attempts: number }>();
  private inbound: Promise<void> = Promise.resolve();
  private deltaChain: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private stopped = false;

  constructor(private readonly host: BridgeHost) {}

  /** Opens the port now. Safe to call again; a second call while open does nothing. */
  start(): void {
    if (this.port || this.stopped) return;
    if (this.retryTimer) { this.host.clock.clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    let port: NativePort | null = null;
    try { port = this.host.connect(); } catch (err) { this.host.log('native port failed to open', err); }
    if (!port) { this.host.lastError(); this.scheduleRetry(); return; }
    this.port = port;
    this.state = 'connecting';
    // Messages are handled one after another: a chunk's checksum is awaited before the next frame.
    port.onMessage.addListener((raw) => { this.inbound = this.inbound.then(() => this.receive(raw)).catch((err) => this.host.log('bridge message failed', err)); });
    port.onDisconnect.addListener(() => this.dropped(port!));
    this.hello();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) this.host.clock.clearTimeout(this.retryTimer);
    this.port?.disconnect();
    this.port = null;
    this.down('disconnected');
  }

  private hello(): void {
    const { deviceId, profileLabel } = this.host.identity();
    this.post({ protocolVersion: BRIDGE_PROTOCOL_VERSION, type: 'hello', role: 'extension', schemaVersion: SCHEMA_VERSION, deviceId, profileLabel, capabilities: NO_BRIDGE_CAPABILITIES });
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BRIDGE_BACKOFF_MAX_MS);
    this.retryTimer = this.host.clock.setTimeout(() => { this.retryTimer = undefined; this.start(); }, wait);
  }

  /** The time until the next reconnect attempt would be made (for tests and the status line). */
  get nextRetryMs(): number { return this.backoff; }

  private dropped(port: NativePort): void {
    // Always read: an unread lastError is reported by Chrome as an error on the extension.
    const why = this.host.lastError();
    if (this.port !== port) return;
    this.port = null;
    if (why && !/not found|host has exited|forbidden/i.test(why)) this.host.log('native port closed:', why);
    this.down('disconnected');
    this.scheduleRetry();
  }

  /** The link, or the Mac app behind it, went away: nothing in flight will be answered. */
  private down(state: BridgeState): void {
    const was = this.state;
    this.state = state;
    this.generation += 1;
    this.capabilities = NO_BRIDGE_CAPABILITIES;
    this.assembler.reset();
    this.unacked.clear();
    for (const [, p] of this.pending) { this.host.clock.clearTimeout(p.timer); p.reject(new BridgeError('ERR_DISCONNECTED', 'The Tabla Mac app is not connected.')); }
    this.pending.clear();
    if (was === 'connected') this.host.onDisconnected();
  }

  private post(message: NativeBridgeMessage): boolean {
    if (!this.port) return false;
    try { this.port.postMessage(message); return true; } catch { return false; }
  }

  /** Sends one message, in chunks when its JSON is large. Deltas and snapshots stay in order across async chunk prep. */
  private send(message: NativeBridgeMessage, stillWanted?: () => boolean): Promise<boolean> {
    const gen = this.generation;
    const run = async (): Promise<boolean> => {
      if (gen !== this.generation || (stillWanted && !stillWanted())) return false;
      // The one place a request or an answer becomes bytes. A share link's key is cut from every text
      // in it here, whatever built the message: no key ever crosses to the Mac app.
      const text = JSON.stringify(message, (_key, value: unknown) => (typeof value === 'string' ? redactShareKey(value) : value));
      const bytes = utf8(text);
      if (!needsChunking(bytes.length)) return this.post(JSON.parse(text) as NativeBridgeMessage);
      const transferId = `x${++this.seq}-${this.host.clock.now()}`;
      const frames = await chunkFrames(bytes, message.type, transferId);
      if (gen !== this.generation || (stillWanted && !stillWanted())) return false;
      this.unacked.set(transferId, { frames, attempts: 0 });
      this.lastChunked = { type: message.type, bytes: bytes.length, sha256: (frames[0] as { sha256: string }).sha256 };
      return frames.every((f) => this.post(f));
    };
    if (message.type !== 'library.delta' && message.type !== 'library.syncSnapshot') return run();
    const next = this.deltaChain.then(run, run);
    this.deltaChain = next.catch(() => undefined);
    return next;
  }

  /** Asks the Mac app for something and resolves with its answer. Rejects with a BridgeError. */
  async request<T extends ReqType>(type: T, payload: BridgePayloads[T]['req'], timeoutMs = BRIDGE_RPC_TIMEOUT_MS): Promise<BridgePayloads[T]['res']> {
    if (this.state !== 'connected') throw new BridgeError('ERR_DISCONNECTED', 'The Tabla Mac app is not connected.');
    const id = `e${++this.seq}`;
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = this.host.clock.setTimeout(() => { this.pending.delete(id); reject(new BridgeError('ERR_TIMEOUT', 'The Tabla Mac app did not answer in time.')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    // Observe `answer` immediately so queued sends cannot delay `timeoutMs` or leave unhandled rejections.
    void this.send({ type, id, payload } as NativeBridgeMessage, () => this.pending.has(id)).then(
      (ok) => {
        if (ok) return;
        const p = this.pending.get(id);
        if (p) { this.pending.delete(id); this.host.clock.clearTimeout(p.timer); p.reject(new BridgeError('ERR_DISCONNECTED', 'The Tabla Mac app is not connected.')); }
      },
      () => {
        const p = this.pending.get(id);
        if (p) { this.pending.delete(id); this.host.clock.clearTimeout(p.timer); p.reject(new BridgeError('ERR_DISCONNECTED', 'The Tabla Mac app is not connected.')); }
      },
    );
    return answer as Promise<BridgePayloads[T]['res']>;
  }

  private settle(id: string, fn: (p: { resolve(v: unknown): void; reject(e: Error): void }) => void): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.host.clock.clearTimeout(p.timer);
    fn(p);
  }

  private async receive(raw: unknown): Promise<void> {
    const parsed = NativeBridgeMessageV1.safeParse(raw);
    if (!parsed.success) { this.host.log('ignored a malformed bridge message'); return; }
    const m = parsed.data;
    switch (m.type) {
      case 'bridge.status':
        if (m.companion === 'connected') { if (this.state !== 'connected') this.hello(); }
        else this.down('connecting');
        return;
      case 'hello':
        if (m.role === 'extension') return; // not ours to answer
        // Our hello can go out twice (when the port opens, and again when the bridge reports the Mac
        // app is there), and each is answered. The second answer is the same connection, not a new
        // one: it must not start a second whole-library send.
        if (this.state === 'connected') { this.capabilities = m.capabilities; this.version = m.version; return; }
        this.state = 'connected';
        this.backoff = BRIDGE_BACKOFF_MIN_MS;
        this.capabilities = m.capabilities;
        this.version = m.version;
        await this.host.onConnected(m.capabilities, m.version);
        return;
      case 'chunk.ack': this.unacked.delete(m.transferId); return;
      case 'chunk.error': {
        const entry = this.unacked.get(m.transferId);
        this.unacked.delete(m.transferId);
        if (!entry || entry.attempts >= BRIDGE_CHUNK_RETRIES) return;
        const retryId = `${m.transferId}r`;
        const frames = entry.frames.map((f) => ({ ...f, transferId: retryId }) as NativeBridgeMessage);
        this.unacked.set(retryId, { frames, attempts: entry.attempts + 1 });
        for (const f of frames) this.post(f);
        return;
      }
      case 'chunk.begin': case 'chunk.data': case 'chunk.commit': {
        for (const stale of this.assembler.expire(this.host.clock.now())) this.post({ type: 'chunk.error', transferId: stale, code: 'ERR_TIMEOUT', message: 'The transfer was not finished in time' });
        const outcome = await this.assembler.accept(m, this.host.clock.now());
        if (outcome.kind === 'failed') { this.post({ type: 'chunk.error', transferId: outcome.transferId, code: outcome.code, message: outcome.message }); return; }
        if (outcome.kind !== 'complete') return;
        let inner: unknown;
        try { inner = JSON.parse(outcome.text); } catch { this.post({ type: 'chunk.error', transferId: outcome.transferId, code: 'ERR_BAD_REQUEST', message: 'The transfer is not a message' }); return; }
        // Only now, verified whole, is the message acted on.
        this.post({ type: 'chunk.ack', transferId: outcome.transferId });
        await this.receive(inner);
        return;
      }
      case 'error': this.settle(m.id, (p) => p.reject(new BridgeError(m.code, m.message))); return;
      case 'reply': this.settle(m.id, (p) => p.resolve(m.payload)); return;
      default: {
        // A request from the Mac app (a remote change, an MCP action, the theme).
        const answerType = m.type === 'mcp.request' ? 'mcp.response' : 'reply';
        try {
          const data = (await this.host.onRequest(m.type, m.payload)) ?? {};
          await this.send({ type: answerType, id: m.id, payload: data as Record<string, unknown> } as NativeBridgeMessage);
        } catch (err) {
          this.post({ type: 'error', id: m.id, code: 'ERR_INTERNAL', message: (err as Error)?.message ?? 'The extension could not do that.' });
        }
      }
    }
  }

  /** Resolves once every message received so far has been handled (tests). */
  idle(): Promise<void> { return this.inbound; }
}

export { sha256Hex };
