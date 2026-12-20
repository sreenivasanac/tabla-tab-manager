import type { SwRpcResponse } from '@tabla/shared-schema';
import { planShareImport } from './shares';

/** What the share page and Tabla's content script say to each other, in the page's own window. */
export const SHARE_PAGE_MESSAGES = { ping: 'TABLA_SHARE_PING', pong: 'TABLA_SHARE_PONG', importShare: 'TABLA_IMPORT_SHARE', result: 'TABLA_IMPORT_RESULT' } as const;

/** Marks the share page's import button. A real click on it is what allows one import. */
export const IMPORT_BUTTON_SELECTOR = '[data-tabla-import]';
/** How long after that click the page's import message is taken. */
export const IMPORT_CLICK_WINDOW_MS = 3_000;

interface BridgeWindow {
  location: { origin: string; pathname: string };
  addEventListener(type: 'message', listener: (event: { source: unknown; origin: string; data: unknown }) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
  document: { addEventListener(type: 'click', listener: (event: { isTrusted: boolean; target: unknown }) => void, capture?: boolean): void };
}

/**
 * Runs in a share page (`/s/<token>`). It tells the page Tabla is installed, and passes on a share
 * the page has decrypted. It listens only to the page's own window on the page's own origin: a
 * frame, a pop-up or another site cannot make it import anything. And a message is not enough: an
 * import needs a real click (one the browser marks as made by a person, which page script cannot
 * fake) on the page's import button, and each click allows one import. The service worker checks
 * the sender again, so this script is a convenience and never the only gate.
 */
export function startShareBridge(win: BridgeWindow, send: (message: { type: 'IMPORT_SHARE'; bundle: unknown }) => Promise<SwRpcResponse<{ title: string; tabCount: number; skipped?: number }>>, now: () => number = Date.now): void {
  const origin = win.location.origin;
  const post = (data: Record<string, unknown>) => win.postMessage(data, origin);
  let clickedAt: number | undefined;
  win.document.addEventListener('click', (event) => {
    const target = event.target as { closest?: (selector: string) => unknown } | null;
    if (event.isTrusted && target?.closest?.(IMPORT_BUTTON_SELECTOR)) clickedAt = now();
  }, true);
  win.addEventListener('message', (event) => {
    if (event.source !== win || event.origin !== origin) return;
    const data = event.data as { type?: unknown; bundle?: unknown } | null;
    if (!data || typeof data !== 'object') return;
    if (data.type === SHARE_PAGE_MESSAGES.ping) return post({ type: SHARE_PAGE_MESSAGES.pong });
    if (data.type !== SHARE_PAGE_MESSAGES.importShare || !win.location.pathname.startsWith('/s/')) return;
    const allowed = clickedAt !== undefined && now() - clickedAt <= IMPORT_CLICK_WINDOW_MS;
    clickedAt = undefined;
    if (!allowed) return post({ type: SHARE_PAGE_MESSAGES.result, ok: false, message: 'Press Import into Tabla on this page to import it.' });
    // Checked here as well, so a malformed share is answered at once instead of crossing to the worker.
    if (!planShareImport(data.bundle)) return post({ type: SHARE_PAGE_MESSAGES.result, ok: false, message: 'This page did not send a valid share.' });
    send({ type: 'IMPORT_SHARE', bundle: data.bundle }).then(
      (res) => post(res.ok ? { type: SHARE_PAGE_MESSAGES.result, ok: true, title: res.data.title, tabCount: res.data.tabCount, skipped: res.data.skipped ?? 0 } : { type: SHARE_PAGE_MESSAGES.result, ok: false, message: res.message }),
      () => post({ type: SHARE_PAGE_MESSAGES.result, ok: false, message: 'Tabla did not answer. Reload the page and try again.' }),
    );
  });
  // Said once unasked too: the page may have asked before this script was listening.
  post({ type: SHARE_PAGE_MESSAGES.pong });
}
