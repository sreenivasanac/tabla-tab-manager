// Everything the engine needs from the outside world, passed in so the same code runs in the real
// service worker and against the in-memory fake in unit tests.

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LockApi {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface Platform {
  chrome: typeof chrome;
  clock: Clock;
  locks: LockApi;
  /** Name of the IndexedDB database (tests use a fresh name per case). */
  dbName: string;
  /** Turns backup JSON into a URL chrome.downloads can fetch (the offscreen document in production). */
  makeBlobUrl(json: string): Promise<string>;
  revokeBlobUrl(url: string): Promise<void>;
  /** Browser brand used as the default profile label. */
  browserBrand(): string;
  /** Opens the Native Messaging port to the Mac app. Null where the browser has no native messaging. */
  connectNative(hostName: string): import('./bridge/client').NativePort | null;
  /** Reads and clears chrome.runtime.lastError. */
  lastError(): string | undefined;
  /** True when the person has granted this origin pattern (`https://host/*`). Asking for it happens in the page, inside a click. */
  hasOriginPermission(pattern: string): Promise<boolean>;
  /** Network access for the Kosha mirror, the optional AI keys and sync. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Runs an OAuth sign-in in the browser's own window and resolves with the address it ended on. `interactive: false` only renews a sign-in, without showing anything. */
  launchWebAuthFlow(url: string, interactive: boolean): Promise<string | undefined>;
  /** `https://<extension id>.chromiumapp.org/`: where an OAuth sign-in returns to. */
  authRedirectUrl(): string;
  /** Makes the share-page content script run on these self-hosted share pages (`https://host/s/*`) and on no others. The built-in host is in the manifest. */
  registerShareBridge(matches: string[]): Promise<void>;
  log(...args: unknown[]): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
