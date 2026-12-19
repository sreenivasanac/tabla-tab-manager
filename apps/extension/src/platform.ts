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
  log(...args: unknown[]): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
