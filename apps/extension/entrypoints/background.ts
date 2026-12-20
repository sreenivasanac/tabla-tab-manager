import { Engine } from '../src/engine/engine';
import { wire } from '../src/engine/wire';
import { realClock, type Platform } from '../src/platform';

const OFFSCREEN = 'offscreen.html';

/** The offscreen document turns backup JSON into a blob URL (a service worker cannot). */
async function offscreen<T>(message: Record<string, unknown>): Promise<T> {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({ url: OFFSCREEN, reasons: [chrome.offscreen.Reason.BLOBS], justification: 'Create a blob URL for the local backup file.' }).catch(() => undefined);
  }
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message }) as Promise<T>;
}

function browserBrand(): string {
  const brands = (navigator as Navigator & { userAgentData?: { brands?: Array<{ brand: string }> } }).userAgentData?.brands ?? [];
  const named = brands.map((b) => b.brand).find((b) => !/not.?a.?brand|^chromium$/i.test(b));
  return named?.replace(/^Google /, '') ?? 'Chromium';
}

const SHARE_BRIDGE_ID = 'tabla-share-bridge-custom';

/**
 * The share-page script is in the manifest for tabla.pragnyalabs.com only. For the person's own
 * server it is registered here, for that server's share pages and nothing else, once they have
 * allowed the site; when the address changes or the permission goes, the registration goes too.
 */
async function registerShareBridge(matches: string[]): Promise<void> {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [SHARE_BRIDGE_ID] });
  if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [SHARE_BRIDGE_ID] });
  if (matches.length) await chrome.scripting.registerContentScripts([{ id: SHARE_BRIDGE_ID, matches, js: ['content-scripts/share-bridge.js'], runAt: 'document_idle', persistAcrossSessions: true }]);
}

const platform: Platform = {
  chrome,
  clock: realClock,
  locks: { request: (name, cb) => navigator.locks.request(name, cb) as Promise<never> },
  dbName: 'tabla_db',
  makeBlobUrl: (json) => offscreen<string>({ type: 'BLOB_URL', json }),
  revokeBlobUrl: async (url) => { await offscreen({ type: 'REVOKE', url }).catch(() => undefined); },
  browserBrand,
  connectNative: (hostName) => (typeof chrome.runtime.connectNative === 'function' ? chrome.runtime.connectNative(hostName) : null),
  lastError: () => chrome.runtime.lastError?.message,
  hasOriginPermission: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
  fetch: (url, init) => fetch(url, init),
  launchWebAuthFlow: (url, interactive) => chrome.identity.launchWebAuthFlow({ url, interactive }),
  authRedirectUrl: () => chrome.identity.getRedirectURL(),
  registerShareBridge,
  log: (...args) => console.warn('[tabla]', ...args),
};

export default defineBackground({
  type: 'module',
  main() {
    // Listeners are attached here, synchronously, so an event that wakes the worker is not missed.
    wire(new Engine(platform));
  },
});
