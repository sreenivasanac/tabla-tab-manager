import { NO_BRIDGE_CAPABILITIES, type BridgeCapabilities, type NativeBridgeMessage } from '@tabla/shared-schema';
import type { NativePort } from '../../src/bridge/client';
import type { FakeChrome } from '../fake-chrome';
import { installed, namedSpace, rpc, urls, type World } from './harness';

/** Stands in for the Mac app behind the native port: answers hello and whatever requests a test teaches it. */
export class FakeCompanion {
  received: Array<Record<string, any>> = [];
  capabilities: BridgeCapabilities = { ...NO_BRIDGE_CAPABILITIES, foundationModels: true, localEmbeddings: true };
  handlers: Record<string, (payload: any) => unknown> = {
    'library.syncSnapshot': (p) => ({ libraryHlc: p.libraryHlc, sha256: 'acknowledged' }),
    'library.delta': (p) => ({ applied: p.items.length }),
    'status.get': () => ({ version: '0.2.0', capabilities: this.capabilities, profiles: 1, folderSync: { mode: 'off' }, nativeBackup: {}, embeddings: { indexed: 0, total: 0 } }),
  };
  private listeners: Array<(m: unknown) => void> = [];
  private drops: Array<() => void> = [];
  private seq = 0;
  private waiting = new Map<string, (payload: any) => void>();

  constructor(fx: FakeChrome) { fx.nativeHost = () => this.open(); }

  private open(): NativePort {
    this.listeners = [];
    this.drops = [];
    return {
      postMessage: (raw) => { const m = structuredClone(raw) as Record<string, any>; this.received.push(m); queueMicrotask(() => this.answer(m)); },
      disconnect: () => undefined,
      onMessage: { addListener: (fn) => void this.listeners.push(fn) },
      onDisconnect: { addListener: (fn) => void this.drops.push(fn) },
    };
  }

  private deliver(m: unknown) { for (const fn of this.listeners) fn(m); }

  private answer(m: Record<string, any>) {
    if (m.type === 'hello') return this.deliver({ protocolVersion: 1, type: 'hello', role: 'companion', schemaVersion: 1, deviceId: 'companion', profileLabel: 'Tabla Companion', capabilities: this.capabilities, version: '0.2.0' });
    if (m.type === 'reply' || m.type === 'mcp.response') { this.waiting.get(m.id)?.(m.payload); this.waiting.delete(m.id); return; }
    if (m.type === 'error') { this.waiting.get(m.id)?.({ __error: m }); this.waiting.delete(m.id); return; }
    const handler = this.handlers[m.type];
    if (!handler) return this.deliver({ type: 'error', id: m.id, code: 'ERR_BAD_REQUEST', message: `no handler for ${m.type}` });
    try { this.deliver({ type: 'reply', id: m.id, payload: handler(m.payload) }); } catch (err) { this.deliver({ type: 'error', id: m.id, code: (err as { code?: string }).code ?? 'ERR_INTERNAL', message: (err as Error).message }); }
  }

  /** Sends a request to the extension, as the Mac app does, and resolves with its answer. */
  ask(type: NativeBridgeMessage['type'], payload: Record<string, unknown>): Promise<any> {
    const id = `c${++this.seq}`;
    return new Promise((resolve) => { this.waiting.set(id, resolve); this.deliver({ type, id, payload }); });
  }

  /** The Mac app answers a hello once more (the extension's hello can reach it twice on one connection). */
  helloAgain() { this.deliver({ protocolVersion: 1, type: 'hello', role: 'companion', schemaVersion: 1, deviceId: 'companion', profileLabel: 'Tabla Companion', capabilities: this.capabilities, version: '0.2.0' }); }

  of(type: string) { return this.received.filter((m) => m.type === type); }
  /** The Mac app quits. */
  drop() { for (const fn of this.drops) fn(); }
}

export const KOSHA = 'https://kosha.example.com';
export interface Posted { url: string; auth: string | undefined; body: any }

/** A Kosha server that records what it is sent and answers with `status`. */
export function fakeKosha(w: World, state: { status: number } = { status: 200 }): { posts: Posted[]; state: { status: number }; ofKind(kind: string): Posted[] } {
  const posts: Posted[] = [];
  w.fx.fetchHandler = (url, init) => {
    posts.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization, body: JSON.parse(String(init?.body)) });
    return new Response(state.status === 200 ? '{"ok":true}' : '{"detail":"refused"}', { status: state.status });
  };
  return { posts, state, ofKind: (kind) => posts.filter((p) => p.body.kind === kind && p.body.payload.spaceId !== 'tabla-connection-test') };
}

/** The person grants the site and saves their Kosha address and token, as Settings does. */
export async function connectKosha(w: World): Promise<void> {
  w.fx.grantedOrigins.add(`${KOSHA}/*`);
  await rpc(w.engine, { type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: 'secret-kosha-token', koshaUrl: KOSHA });
}

/** Lets queued work (commit listeners, sends) finish. */
export async function flush(w: World): Promise<void> {
  await w.fx.settle();
  await w.engine.integrations.kosha.settled();
  await w.engine.integrations.bridge.idle();
  await w.fx.settle();
}

/** A named Space set to Knowledge by the person, with its tabs. */
export async function knowledge(w: World, title = 'Reading', n = 3) {
  const s = await namedSpace(w, title, urls(title.toLowerCase(), n));
  await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: s.spaceId, patch: { spaceKind: 'knowledge' } });
  await flush(w);
  return { ...s, tabs: await w.engine.lib.tabsOf(s.spaceId) };
}

/** A fresh install connected to a stand-in Mac app; `setup` teaches it before the connection opens. */
export async function withCompanion(setup?: (c: FakeCompanion) => void) {
  const w = await installed();
  const companion = new FakeCompanion(w.fx);
  setup?.(companion);
  w.engine.integrations.bridge.start();
  await flush(w);
  return { ...w, companion };
}

/** What the UI is told about the Mac app, AI and Kosha. */
export const view = async (w: World) => (await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime;
