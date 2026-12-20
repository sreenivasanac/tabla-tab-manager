import 'fake-indexeddb/auto';
import type { Space, SwRpcRequest, TabRecord } from '@tabla/shared-schema';
import { Engine } from '../../src/engine/engine';
import { wire } from '../../src/engine/wire';
import { FakeChrome } from '../fake-chrome';

let dbCounter = 0;
export const freshDb = () => `tabla_test_${Date.now()}_${dbCounter++}`;
export const u = (path: string) => `https://example.com/${path}`;
export const urls = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => u(`${prefix}/${i}`));

export interface World { fx: FakeChrome; db: string; engine: Engine }

/** Starts a service-worker lifetime: a new Engine wired to the fake browser. */
export async function startWorker(fx: FakeChrome, db: string, opts: { startup?: boolean } = {}): Promise<Engine> {
  const engine = new Engine(fx.platform(db));
  wire(engine);
  fx.idleHooks.push(() => engine.idle());
  if (opts.startup) await fx.ev.startup.emit();
  await engine.ready;
  await fx.settle();
  return engine;
}

export async function world(): Promise<World> {
  const fx = new FakeChrome();
  const db = freshDb();
  return { fx, db, engine: await startWorker(fx, db) };
}

/** A browser that already has Tabla installed, first run dismissed, with one empty focused window. */
export async function installed(): Promise<World & { win: number }> {
  const w = await world();
  await rpc(w.engine, { type: 'DISMISS_FIRST_RUN' });
  const win = await w.fx.userOpenWindow([]);
  await w.fx.settle();
  return { ...w, win };
}

export async function rpc<T = any>(engine: Engine, req: SwRpcRequest): Promise<T> {
  const res = await engine.handleMessage(req);
  if (!res.ok) throw new Error(`${req.type} failed: ${res.code} ${res.message}`);
  return res.data as T;
}

/** Opens a user window with these pages, lets Tabla track it, and names it. Returns ids. */
export async function namedSpace(w: World, title: string, pages: string[]): Promise<{ windowId: number; spaceId: string }> {
  const windowId = await w.fx.userOpenWindow(pages);
  await w.fx.advance(4000);
  const b = w.engine.bindings.get(windowId);
  if (!b) throw new Error('window was not tracked');
  await rpc(w.engine, { type: 'UPDATE_SPACE', spaceId: b.spaceId, patch: { title } });
  await w.fx.settle();
  return { windowId, spaceId: b.spaceId };
}

export const spaces = async (e: Engine): Promise<Space[]> => (await e.lib.all('spaces')).filter((s) => s.state !== 2);
export const tabUrls = async (e: Engine, spaceId: string): Promise<string[]> => (await e.lib.tabsOf(spaceId)).map((t: TabRecord) => t.url);
/** Non-Tabla pages currently in a window. */
export const pages = (w: World, windowId: number) => w.fx.urls(windowId).filter((x) => !x.startsWith('chrome-extension://'));
export const homeTabs = (w: World, windowId: number) => (w.fx.windows.get(windowId)?.tabs ?? []).filter((t) => t.url.includes('/home.html'));
export const unsavedClosed = async (e: Engine) => { const bound = new Set([...e.bindings.values()].map((b) => b.spaceId)); return (await spaces(e)).filter((s) => s.isTemporary && s.state === 0 && !bound.has(s.id)); };
