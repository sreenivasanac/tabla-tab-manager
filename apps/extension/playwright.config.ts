import { defineConfig } from '@playwright/test';

// Real-browser tests: Playwright's Chromium (Chrome for Testing build) with the built extension
// loaded into a throwaway profile. Nothing here touches a real browser profile or ~/Downloads.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
  globalSetup: './tests/e2e/global-setup.ts',
});
