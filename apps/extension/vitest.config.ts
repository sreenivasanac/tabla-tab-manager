import { defineConfig } from 'vitest/config';

// Unit tests run the engine against the in-memory fake chrome and fake-indexeddb: no browser, no network.
export default defineConfig({
  test: { include: ['tests/unit/**/*.test.ts'], environment: 'node', testTimeout: 5_000 },
});
