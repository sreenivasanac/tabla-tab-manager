import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { BRIDGE_CHUNK_BYTES, BRIDGE_MAX_TRANSFER_BYTES, NO_BRIDGE_CAPABILITIES, type NativeBridgeMessage } from '@tabla/shared-schema';
import { ChunkAssembler, chunkFrames, needsChunking, sha256Hex, utf8 } from '../../src/bridge/chunker';
import { BridgeClient, BridgeError, type BridgeHost, type NativePort } from '../../src/bridge/client';
import { FakeClock } from '../fake-chrome';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../../tests/fixtures/${name}`, import.meta.url), 'utf8'));
type ChunkFrame = Extract<NativeBridgeMessage, { type: 'chunk.begin' | 'chunk.data' | 'chunk.commit' }>;

async function assemble(frames: NativeBridgeMessage[]) {
  const a = new ChunkAssembler();
  let last;
  for (const f of frames) last = await a.accept(f as ChunkFrame, 0);
  return last!;
}

describe('chunker', () => {
  it('reassembles the golden fixture transfer the Swift side also checks', async () => {
    const frames = (fixture('golden-bridge.json') as NativeBridgeMessage[]).filter((m) => (m.type === 'chunk.begin' || m.type === 'chunk.data' || m.type === 'chunk.commit') && m.transferId === 't1');
    const out = await assemble(frames);
    expect(out).toMatchObject({ kind: 'complete', messageType: 'library.delta' });
    expect(JSON.parse((out as { text: string }).text)).toMatchObject({ type: 'library.delta', id: 'req-9' });
  });

  it('carries a 5 MB message with every frame under 256 KiB', async () => {
    const text = JSON.stringify({ type: 'library.syncSnapshot', id: 'r', payload: { blob: 'é'.repeat(100) + 'x'.repeat(5 * 1024 * 1024) } });
    const bytes = utf8(text);
    const frames = await chunkFrames(bytes, 'library.syncSnapshot', 't');
    expect(frames.length).toBeGreaterThan(20);
    for (const f of frames) expect(utf8(JSON.stringify(f)).length).toBeLessThanOrEqual(BRIDGE_CHUNK_BYTES);
    expect(await assemble(frames)).toEqual({ kind: 'complete', transferId: 't', messageType: 'library.syncSnapshot', text, sha256: await sha256Hex(bytes) });
  });

  it('refuses a tampered chunk, a missing chunk, an oversized transfer and extra bytes', async () => {
    const frames = await chunkFrames(utf8('a'.repeat(1000)), 'x', 't', 300);
    const tampered = structuredClone(frames);
    (tampered[2] as { dataB64: string }).dataB64 = btoa('b'.repeat(300));
    expect(await assemble(tampered)).toMatchObject({ kind: 'failed', code: 'ERR_CHECKSUM' });
    expect(await assemble(frames.filter((_, i) => i !== 2))).toMatchObject({ kind: 'failed', code: 'ERR_INCOMPLETE' });
    const a = new ChunkAssembler();
    expect(await a.accept({ type: 'chunk.begin', transferId: 'big', messageType: 'x', totalBytes: BRIDGE_MAX_TRANSFER_BYTES + 1, totalChunks: 200, sha256: '0' }, 0)).toMatchObject({ kind: 'failed', code: 'ERR_FRAME_TOO_LARGE' });
    await a.accept({ type: 'chunk.begin', transferId: 's', messageType: 'x', totalBytes: 4, totalChunks: 1, sha256: '0' }, 0);
    expect(await a.accept({ type: 'chunk.data', transferId: 's', index: 0, dataB64: btoa('far too many bytes') }, 0)).toMatchObject({ kind: 'failed', code: 'ERR_FRAME_TOO_LARGE' });
    expect(a.open).toBe(0);
  });

  it('times a half-finished transfer out, and forgets everything on a disconnect', async () => {
    const a = new ChunkAssembler();
    await a.accept({ type: 'chunk.begin', transferId: 'old', messageType: 'x', totalBytes: 10, totalChunks: 1, sha256: '0' }, 0);
    await a.accept({ type: 'chunk.begin', transferId: 'new', messageType: 'x', totalBytes: 10, totalChunks: 1, sha256: '0' }, 29_000);
    expect(a.expire(30_001)).toEqual(['old']);
    a.reset();
    expect(await a.accept({ type: 'chunk.commit', transferId: 'new' }, 31_000)).toMatchObject({ kind: 'failed', code: 'ERR_UNKNOWN_TRANSFER' });
  });

  it('gives back any text unchanged, for any chunk size', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ unit: 'grapheme', maxLength: 400 }), fc.integer({ min: 1, max: 90 }), async (text, size) => {
      const bytes = utf8(text);
      const out = await assemble(await chunkFrames(bytes, 'x', 'p', size));
      expect(out).toMatchObject({ kind: 'complete', text });
    }), { numRuns: 60 });
  });

  it('chunks only above the 200 KiB threshold', () => {
    expect(needsChunking(204_800)).toBe(false);
    expect(needsChunking(204_801)).toBe(true);
  });
});

/** A native port whose other end the test plays. */
class FakePort implements NativePort {
  sent: NativeBridgeMessage[] = [];
  private onMsg: Array<(m: unknown) => void> = [];
  private onDrop: Array<() => void> = [];
  closed = false;
  postMessage(m: unknown) { if (this.closed) throw new Error('Attempting to use a disconnected port object'); this.sent.push(structuredClone(m) as NativeBridgeMessage); }
  disconnect() { this.closed = true; }
  onMessage = { addListener: (fn: (m: unknown) => void) => void this.onMsg.push(fn) };
  onDisconnect = { addListener: (fn: () => void) => void this.onDrop.push(fn) };
  deliver(m: unknown) { for (const fn of this.onMsg) fn(m); }
  drop() { this.closed = true; for (const fn of this.onDrop) fn(); }
  /** Frames of one type that were sent. Typed loosely: the tests read whichever fields that type has. */
  of(type: NativeBridgeMessage['type']): any[] { return this.sent.filter((m) => m.type === type); }
}

function rig(opts: { hostMissing?: boolean } = {}) {
  const clock = new FakeClock();
  const ports: FakePort[] = [];
  const events: string[] = [];
  const logs: unknown[][] = [];
  let lastError: string | undefined;
  let unread = 0;
  const requests: Array<{ type: string; payload: unknown }> = [];
  const host: BridgeHost = {
    connect: () => { const p = new FakePort(); ports.push(p); if (opts.hostMissing) { lastError = 'Specified native messaging host not found.'; unread += 1; queueMicrotask(() => p.drop()); } return p; },
    lastError: () => { const e = lastError; lastError = undefined; if (e) unread -= 1; return e; },
    clock,
    identity: () => ({ deviceId: '01JFDEVICE0000000000000001', profileLabel: 'Comet' }),
    onConnected: (caps) => { events.push(`connected:${caps.foundationModels}`); },
    onDisconnected: () => { events.push('disconnected'); },
    onRequest: async (type, payload) => { requests.push({ type, payload }); if ((payload as { fail?: boolean }).fail) throw new Error('nope'); return { applied: 1 }; },
    log: (...args) => { logs.push(args); },
  };
  const client = new BridgeClient(host);
  const companionHello = { protocolVersion: 1, type: 'hello', role: 'companion', schemaVersion: 1, deviceId: 'companion', profileLabel: 'Tabla Companion', capabilities: { ...NO_BRIDGE_CAPABILITIES, foundationModels: true }, version: '0.2.0' };
  // Runs the fake clock's timers that fall due within `ms`, in order.
  const timers = clock as unknown as { timers: Array<{ at: number; fn: () => void }> };
  const tick = async (ms: number) => { const target = clock.t + ms; while (timers.timers.some((t) => t.at <= target)) { const next = [...timers.timers].sort((a, b) => a.at - b.at)[0]!; clock.t = next.at; timers.timers = timers.timers.filter((t) => t !== next); next.fn(); await Promise.resolve(); await Promise.resolve(); } clock.t = target; };
  return { clock, ports, events, logs, requests, client, companionHello, tick, unread: () => unread };
}

describe('BridgeClient', () => {
  it('says hello with its role and versions, and is connected once the Mac app answers', async () => {
    const r = rig();
    r.client.start();
    expect(r.ports[0]!.sent[0]).toEqual({ protocolVersion: 1, type: 'hello', role: 'extension', schemaVersion: 1, deviceId: '01JFDEVICE0000000000000001', profileLabel: 'Comet', capabilities: NO_BRIDGE_CAPABILITIES });
    expect(r.client.state).toBe('connecting');
    await expect(r.client.request('status.get', {})).rejects.toMatchObject({ code: 'ERR_DISCONNECTED' }); // nothing is sent before hello is answered
    r.ports[0]!.deliver(r.companionHello);
    await r.client.idle();
    expect(r.client.state).toBe('connected');
    expect(r.client.capabilities.foundationModels).toBe(true);
    expect(r.events).toEqual(['connected:true']);
  });

  it('a missing host leaves no unread lastError and retries at 1 s, 2 s, 4 s … up to 30 s', async () => {
    const r = rig({ hostMissing: true });
    r.client.start();
    await Promise.resolve(); await Promise.resolve();
    expect(r.unread()).toBe(0);
    expect(r.client.state).toBe('disconnected');
    expect(r.logs).toEqual([]); // a host that is simply not installed is not worth a warning
    // Watch the clock and note when each further attempt is made.
    const start = r.clock.t;
    const attempts: number[] = [];
    let seen = r.ports.length;
    for (let i = 0; i < 1000; i++) {
      await r.tick(100);
      await Promise.resolve(); await Promise.resolve();
      if (r.ports.length > seen) { seen = r.ports.length; attempts.push(r.clock.t - start); }
    }
    const gaps = attempts.map((t, i) => t - (attempts[i - 1] ?? 0));
    expect(gaps.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(r.unread()).toBe(0);
  });

  it('matches answers to requests, rejects on an error frame, and times out', async () => {
    const r = rig();
    r.client.start();
    r.ports[0]!.deliver(r.companionHello);
    await r.client.idle();
    const a = r.client.request('search.semantic', { query: 'clocks' });
    const b = r.client.request('ai.classifySpace', { spaceId: 's1' });
    await Promise.resolve();
    const [qa, qb] = [r.ports[0]!.of('search.semantic')[0]!, r.ports[0]!.of('ai.classifySpace')[0]!];
    r.ports[0]!.deliver({ type: 'error', id: qb.id, code: 'ERR_AI_UNAVAILABLE', message: 'Apple Intelligence is off' });
    r.ports[0]!.deliver({ type: 'reply', id: qa.id, payload: { hits: [{ tabId: 't', spaceId: 's', score: 1 }], mode: 'hybrid' } });
    await expect(a).resolves.toEqual({ hits: [{ tabId: 't', spaceId: 's', score: 1 }], mode: 'hybrid' });
    await expect(b).rejects.toMatchObject({ code: 'ERR_AI_UNAVAILABLE', message: 'Apple Intelligence is off' });
    const slow = r.client.request('status.get', {}, 5000);
    const caught = slow.catch((e) => e);
    await r.tick(5001);
    expect(await caught).toBeInstanceOf(BridgeError);
    expect((await caught).code).toBe('ERR_TIMEOUT');
  });

  it('sends a large request in verified chunks and resends it once when the Mac app rejects it', async () => {
    const r = rig();
    r.client.start();
    r.ports[0]!.deliver(r.companionHello);
    await r.client.idle();
    const backup = { blob: 'x'.repeat(600_000) } as never;
    const pending = r.client.request('library.syncSnapshot', { libraryHlc: 'h', backup });
    await new Promise((res) => setTimeout(res, 20));
    const port = r.ports[0]!;
    const begin = port.of('chunk.begin')[0]!;
    expect(port.of('library.syncSnapshot')).toEqual([]); // never as one frame
    const out = await assemble(port.sent.filter((m) => 'transferId' in m && m.transferId === begin.transferId));
    expect(out.kind).toBe('complete');
    const inner = JSON.parse((out as { text: string }).text);
    expect(inner.payload.backup.blob.length).toBe(600_000);
    expect(r.client.lastChunked).toEqual({ type: 'library.syncSnapshot', bytes: begin.totalBytes, sha256: begin.sha256 });
    port.deliver({ type: 'chunk.error', transferId: begin.transferId, code: 'ERR_CHECKSUM', message: 'bad' });
    await r.client.idle();
    expect(port.of('chunk.begin').length).toBe(2);
    expect(port.of('chunk.begin')[1]!.sha256).toBe(begin.sha256);
    port.deliver({ type: 'chunk.ack', transferId: port.of('chunk.begin')[1]!.transferId });
    port.deliver({ type: 'reply', id: inner.id, payload: { libraryHlc: 'h', sha256: begin.sha256 } });
    await expect(pending).resolves.toEqual({ libraryHlc: 'h', sha256: begin.sha256 });
  });

  it('acts on a chunked request from the Mac app only after its checksum matches, then answers it', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    await r.client.idle();
    const message = { type: 'library.remoteDelta', id: 'c1', payload: { items: [], pad: 'y'.repeat(1_200_000) } };
    const frames = await chunkFrames(utf8(JSON.stringify(message)), 'library.remoteDelta', 'in1');
    for (const f of frames.slice(0, -1)) port.deliver(f);
    await r.client.idle();
    expect(r.requests).toEqual([]); // not before commit
    port.deliver(frames.at(-1));
    await r.client.idle();
    expect(port.of('chunk.ack')).toEqual([{ type: 'chunk.ack', transferId: 'in1' }]);
    expect(r.requests.map((q) => q.type)).toEqual(['library.remoteDelta']);
    expect(port.of('reply')).toEqual([{ type: 'reply', id: 'c1', payload: { applied: 1 } }]);
    // A corrupted transfer is refused and never reaches the engine.
    const bad = await chunkFrames(utf8(JSON.stringify({ ...message, id: 'c2' })), 'library.remoteDelta', 'in2');
    (bad[1] as { dataB64: string }).dataB64 = (bad[2] as { dataB64: string }).dataB64;
    for (const f of bad) port.deliver(f);
    await r.client.idle();
    expect(port.of('chunk.error')[0]).toMatchObject({ transferId: 'in2', code: 'ERR_CHECKSUM' });
    expect(r.requests.length).toBe(1);
  });

  it('answers an MCP request with mcp.response, and a failing request with an error frame', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    port.deliver({ type: 'mcp.request', id: 'm1', payload: { action: 'undo', batchId: 'b' } });
    port.deliver({ type: 'theme.get', id: 'm2', payload: { fail: true } });
    await r.client.idle();
    expect(port.of('mcp.response')).toEqual([{ type: 'mcp.response', id: 'm1', payload: { applied: 1 } }]);
    expect(port.of('error')).toEqual([{ type: 'error', id: 'm2', code: 'ERR_INTERNAL', message: 'nope' }]);
  });

  it('when the Mac app goes away mid-request everything in flight fails, and it says hello again when it returns', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    await r.client.idle();
    const inFlight = r.client.request('library.delta', { libraryHlc: 'h', items: [] }).catch((e) => e);
    await Promise.resolve();
    port.deliver({ type: 'bridge.status', companion: 'absent' });
    await r.client.idle();
    expect((await inFlight).code).toBe('ERR_DISCONNECTED');
    expect(r.client.state).toBe('connecting');
    expect(r.events).toEqual(['connected:true', 'disconnected']);
    port.deliver({ type: 'bridge.status', companion: 'connected' });
    await r.client.idle();
    expect(port.of('hello').length).toBe(2);
    port.deliver(r.companionHello);
    await r.client.idle();
    expect(r.events).toEqual(['connected:true', 'disconnected', 'connected:true']);
    // The port itself dropping (browser closed the host) reconnects after the backoff, starting again at 1 s.
    port.drop();
    expect(r.client.state).toBe('disconnected');
    await r.tick(999);
    expect(r.ports.length).toBe(1);
    await r.tick(2);
    expect(r.ports.length).toBe(2);
  });

  it('keeps library.delta send order when a large delta is followed by a small one', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    await r.client.idle();
    const first = r.client.request('library.delta', { libraryHlc: 'h1', items: [{ pad: 'z'.repeat(300_000) }] }).catch(() => undefined);
    const second = r.client.request('library.delta', { libraryHlc: 'h2', items: [] }).catch(() => undefined);
    for (let i = 0; i < 100 && !port.sent.some((m) => (m as { type: string; payload?: { libraryHlc?: string } }).type === 'library.delta' && (m as { payload?: { libraryHlc?: string } }).payload?.libraryHlc === 'h2'); i++) {
      await new Promise((res) => setTimeout(res, 5));
    }
    const firstBegin = port.sent.findIndex((m) => (m as { type: string }).type === 'chunk.begin');
    const secondSmall = port.sent.findIndex((m) => (m as { type: string; payload?: { libraryHlc?: string } }).type === 'library.delta' && (m as { payload?: { libraryHlc?: string } }).payload?.libraryHlc === 'h2');
    expect(firstBegin).toBeGreaterThanOrEqual(0);
    expect(secondSmall).toBeGreaterThan(firstBegin);
    const commitIdx = port.sent.findIndex((m) => (m as { type: string }).type === 'chunk.commit');
    expect(commitIdx).toBeGreaterThan(firstBegin);
    expect(secondSmall).toBeGreaterThan(commitIdx);
    r.client.stop();
    await Promise.all([first, second]);
  });

  it('drops queued deltas from a prior connection after disconnect and reconnect', async () => {
    const r = rig();
    r.client.start();
    const firstPort = r.ports[0]!;
    firstPort.deliver(r.companionHello);
    await r.client.idle();
    const first = r.client.request('library.delta', { libraryHlc: 'old1', items: [{ pad: 'z'.repeat(300_000) }] }).catch(() => undefined);
    const second = r.client.request('library.delta', { libraryHlc: 'old2', items: [] }).catch(() => undefined);
    firstPort.drop();
    await r.tick(1_000);
    const secondPort = r.ports[1]!;
    expect(secondPort).toBeDefined();
    await Promise.all([first, second]);
    await new Promise((res) => setTimeout(res, 25));
    expect(secondPort.sent.filter((m) => (m as { type: string }).type === 'library.delta' || (m as { type: string }).type === 'chunk.begin')).toEqual([]);
    r.client.stop();
  });

  it('orders library.syncSnapshot after a queued chunked library.delta', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    await r.client.idle();
    const delta = r.client.request('library.delta', { libraryHlc: 'd1', items: [{ pad: 'z'.repeat(300_000) }] }).catch(() => undefined);
    const snap = r.client.request('library.syncSnapshot', {
      libraryHlc: 's2',
      backup: { schemaVersion: 1, app: 'tabla', exportedAt: 1, deviceId8: 'dev00001', profileLabel: 'Default', spaceGroups: [], spaces: [], tabGroups: [], tabs: [] },
    }).catch(() => undefined);
    for (let i = 0; i < 100 && !port.sent.some((m) => (m as { type: string; payload?: { libraryHlc?: string } }).type === 'library.syncSnapshot' && (m as { payload?: { libraryHlc?: string } }).payload?.libraryHlc === 's2'); i++) {
      await new Promise((res) => setTimeout(res, 5));
    }
    const firstBegin = port.sent.findIndex((m) => (m as { type: string }).type === 'chunk.begin');
    const commitIdx = port.sent.findIndex((m) => (m as { type: string }).type === 'chunk.commit');
    const snapIdx = port.sent.findIndex((m) => (m as { type: string; payload?: { libraryHlc?: string } }).type === 'library.syncSnapshot' && (m as { payload?: { libraryHlc?: string } }).payload?.libraryHlc === 's2');
    expect(firstBegin).toBeGreaterThanOrEqual(0);
    expect(commitIdx).toBeGreaterThan(firstBegin);
    expect(snapIdx).toBeGreaterThan(commitIdx);
    r.client.stop();
    await Promise.all([delta, snap]);
  });

  it('rejects a queued library.syncSnapshot on timeout without waiting for the delta ahead of it', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    await r.client.idle();
    const delta = r.client.request('library.delta', { libraryHlc: 'slow', items: [{ pad: 'z'.repeat(300_000) }] }, 10_000).catch(() => undefined);
    const snap = r.client.request('library.syncSnapshot', {
      libraryHlc: 's-timeout',
      backup: { schemaVersion: 1, app: 'tabla', exportedAt: 1, deviceId8: 'dev00001', profileLabel: 'Default', spaceGroups: [], spaces: [], tabGroups: [], tabs: [] },
    }, 50);
    const resultPromise = snap.then(() => 'resolved', (err: unknown) => err);
    await r.tick(50);
    const err = await resultPromise;
    expect(err).toMatchObject({ code: 'ERR_TIMEOUT' });
    r.client.stop();
    await delta;
  });

  it('ignores frames that do not match the schema instead of acting on them', async () => {
    const r = rig();
    r.client.start();
    const port = r.ports[0]!;
    port.deliver(r.companionHello);
    port.deliver({ type: 'library.wipe', id: 'x', payload: {} });
    port.deliver({ type: 'mcp.request', id: 'y', payload: { schemaVersion: 9 } });
    port.deliver('garbage');
    await r.client.idle();
    expect(r.requests).toEqual([]);
    expect(r.logs.length).toBe(3);
  });
});
