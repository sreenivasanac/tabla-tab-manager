import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, test as base, type BrowserContext, type Page, type Worker } from '@playwright/test';

export const EXT_DIR = fileURLToPath(new URL('../../.output/chrome-mv3', import.meta.url));

export interface Tabla {
  context: BrowserContext;
  profile: string;
  extId: string;
  /** Base address of a local page server: every path answers with a small titled page. */
  site: string;
  worker(): Promise<Worker>;
  /** The Tabla page (Home Tab) of the window that holds `page`, or the first one found. */
  home(): Promise<Page>;
  rpc<T = any>(req: Record<string, unknown>): Promise<T>;
  /** Runs code in the service worker. */
  sw<T>(fn: (arg: any) => T | Promise<T>, arg?: unknown): Promise<T>;
  relaunch(extraArgs?: string[]): Promise<void>;
}

async function launch(profile: string, extraArgs: string[] = []): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--no-first-run', '--no-default-browser-check', ...extraArgs],
  });
}

async function workerOf(context: BrowserContext): Promise<Worker> {
  const found = context.serviceWorkers().find((w) => w.url().includes('background'));
  return found ?? context.waitForEvent('serviceworker', { timeout: 15_000 });
}

export const test = base.extend<{ tabla: Tabla; site: string }, { server: { server: Server; url: string } }>({
  server: [async ({}, use) => {
    const server = createServer((req, res) => {
      const title = decodeURIComponent((req.url ?? '/').replace(/^\//, '').replace(/[/?=&]/g, ' ').trim()) || 'home';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>${title.replace(/</g, '')}</title><h1>${title.replace(/</g, '')}</h1>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    await use({ server, url: `http://localhost:${port}` });
    server.close();
  }, { scope: 'worker' }],
  site: async ({ server }, use) => use(server.url),
  tabla: async ({ server }, use) => {
    const profile = mkdtempSync(join(tmpdir(), 'tabla-e2e-'));
    let context = await launch(profile);
    const api: Tabla = {
      get context() { return context; },
      profile,
      extId: '',
      site: server.url,
      worker: () => workerOf(context),
      async home() {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const page = context.pages().find((p) => p.url().includes('/home.html'));
          if (page) { await page.waitForSelector('.app[data-ready="true"]', { timeout: 15_000 }); return page; }
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('No Tabla tab is open');
      },
      async rpc(req) {
        const page = await api.home();
        const res = await page.evaluate((r) => chrome.runtime.sendMessage(r), req);
        if (!res?.ok) throw new Error(`${String(req.type)} failed: ${res?.code} ${res?.message}`);
        return res.data;
      },
      async sw(fn, arg) { return (await api.worker()).evaluate(fn, arg); },
      async relaunch(extraArgs = []) {
        await context.close();
        context = await launch(profile, extraArgs);
        await workerOf(context);
      },
    } as Tabla;
    const worker = await workerOf(context);
    (api as { extId: string }).extId = new URL(worker.url()).host;
    await use(api);
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  },
});
export { expect } from '@playwright/test';

/** Opens a normal browser window with these pages (as a person pressing ⌘N would) and returns its id. */
export async function openWindow(t: Tabla, urls: string[]): Promise<number> {
  return t.sw(async (list: string[]) => (await chrome.windows.create({ url: list, focused: true }))!.id!, urls);
}

/** Waits until Tabla has tracked the window, then names its Space. */
export async function nameWindow(t: Tabla, windowId: number, title: string): Promise<string> {
  const page = await t.home();
  const spaceId = await page.evaluate(async (id) => {
    for (let i = 0; i < 120; i++) {
      const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      const b = res.data?.runtime?.bindings?.[id];
      if (b) return b.spaceId as string;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }, windowId);
  if (!spaceId) throw new Error(`window ${windowId} was never tracked`);
  await t.rpc({ type: 'UPDATE_SPACE', spaceId, patch: { title } });
  return spaceId;
}

export const state = (t: Tabla) => t.rpc<any>({ type: 'GET_STATE' });
export const pagesOf = (t: Tabla, windowId: number) => t.sw(async (id: number) => (await chrome.tabs.query({ windowId: id })).map((x) => x.pendingUrl || x.url || '').filter((x) => !x.startsWith('chrome-extension://')), windowId);
