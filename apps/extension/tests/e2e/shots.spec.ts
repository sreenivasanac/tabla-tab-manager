import { mkdirSync } from 'node:fs';
import { expect, test } from './fixtures';
import { homeOf, seedDemo } from './seed';

// Screenshots of the real extension at the two design widths, Dark and Light.
const OUT = process.env.TABLA_SHOTS_DIR ?? 'test-results/screens';
// Extra states (overlays, light side panel, first run) for review; not part of the README set.
const STATES = process.env.TABLA_STATES_DIR ?? 'test-results/screens/states';

test('screenshots at 1440x900 (Home Tab) and 390x844 (Side Panel page), Dark and Light', async ({ tabla }) => {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(STATES, { recursive: true });
  const errors: string[] = [];
  const { windowId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  home.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  home.on('pageerror', (e) => errors.push(String(e)));
  await home.bringToFront();
  await home.setViewportSize({ width: 1440, height: 900 });
  await expect(home.locator('.titlerow h1')).toHaveText('Tabla build');
  await expect(home.locator('.tr')).toHaveCount(15);
  // Still pictures: no transition may be caught half-way, and no passing toast or "Saving" beat.
  const settle = async (page: typeof home) => {
    await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
    await expect(page.locator('.save')).toContainText('Saved', { timeout: 10_000 });
    await page.locator('.toast').waitFor({ state: 'detached', timeout: 12_000 }).catch(() => undefined);
    await page.mouse.move(700, 880);
  };
  await settle(home);
  await home.screenshot({ path: `${OUT}/home-populated-dark-1440.png` });
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
  await expect(home.locator('html')).toHaveAttribute('data-mode', 'light');
  await expect.poll(() => home.evaluate(() => getComputedStyle(document.querySelector('.search')!).backgroundColor)).not.toBe('rgb(47, 48, 52)');
  await settle(home);
  await home.screenshot({ path: `${OUT}/home-populated-light-1440.png` });
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'dark' } });
  await expect(home.locator('html')).toHaveAttribute('data-mode', 'dark');

  // The side panel page is the same app; Playwright cannot drive the panel chrome, so it is opened as a 390 px page.
  const panel = await tabla.context.newPage();
  panel.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await panel.setViewportSize({ width: 390, height: 844 });
  await panel.goto(`chrome-extension://${tabla.extId}/sidepanel.html`);
  await panel.waitForSelector('.app[data-ready="true"]');
  await settle(panel);
  await panel.screenshot({ path: `${OUT}/sidepanel-dark-390.png` });
  await panel.getByRole('button', { name: 'Spaces', exact: true }).click();
  await settle(panel);
  await panel.screenshot({ path: `${OUT}/sidepanel-drawer-dark-390.png` });
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
  await expect(panel.locator('html')).toHaveAttribute('data-mode', 'light');
  await expect.poll(() => panel.evaluate(() => getComputedStyle(document.querySelector('.search')!).backgroundColor)).not.toBe('rgb(47, 48, 52)');
  await settle(panel);
  await panel.screenshot({ path: `${STATES}/sidepanel-drawer-light-390.png` });
  await panel.locator('.drawer-scrim').click({ position: { x: 360, y: 400 } });
  await settle(panel);
  await panel.screenshot({ path: `${STATES}/sidepanel-light-390.png` });
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'dark' } });
  await panel.close();

  // Overlay states of the Home Tab, Dark then Light, for comparison with the mockups.
  await home.bringToFront();
  const states: Array<[string, () => Promise<unknown>]> = [
    ['palette-commands', async () => { await home.locator('.titlerow h1').click(); await home.keyboard.press(process.platform === 'darwin' ? 'Meta+KeyK' : 'Control+KeyK'); await home.keyboard.type('set'); }],
    ['palette-search', async () => { await home.keyboard.press('Alt+KeyS'); await home.keyboard.type('guide'); }],
    ['switcher', async () => { await home.keyboard.press('Alt+KeyA'); }],
    ['history', async () => { await home.keyboard.press('Alt+KeyH'); await home.locator('.drawer .step').waitFor(); }],
    ['settings-general', async () => { await home.locator('.sb-foot').getByRole('button', { name: 'Settings' }).click(); }],
    ['settings-appearance', async () => { await home.locator('.sb-foot').getByRole('button', { name: 'Settings' }).click(); await home.getByRole('tab', { name: 'Appearance' }).click(); }],
    ['settings-backups', async () => { await home.locator('.sb-foot').getByRole('button', { name: 'Settings' }).click(); await home.getByRole('tab', { name: 'Backups and import' }).click(); }],
    ['shortcuts', async () => { await home.locator('.sb-foot').getByRole('button', { name: 'Keyboard shortcuts' }).click(); }],
    ['space-menu', async () => { await home.locator('.hdr').getByRole('button', { name: 'Space menu' }).click(); }],
    ['tabs-menu', async () => { await home.getByRole('button', { name: 'Tabs menu' }).click(); }],
    ['duplicates', async () => { await home.getByRole('button', { name: 'Close duplicates' }).click(); await home.locator('.tbl tbody tr').first().waitFor(); }],
  ];
  for (const mode of ['dark', 'light'] as const) {
    await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: mode } });
    await expect(home.locator('html')).toHaveAttribute('data-mode', mode);
    for (const [name, open] of states) {
      await open();
      // The overlay this state opens is on screen before its picture is taken, and gone before the next.
      const overlay = home.locator('.pal, .modal, .drawer, .menu');
      await expect(overlay.first()).toBeVisible();
      await home.screenshot({ path: `${STATES}/${name}-${mode}-1440.png`, animations: 'disabled' });
      await home.keyboard.press('Escape');
      await home.keyboard.press('Escape');
      await expect(overlay).toHaveCount(0);
    }
  }
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'dark' } });
  expect(errors).toEqual([]);
});

test('first-run screenshot', async ({ tabla }) => {
  mkdirSync(STATES, { recursive: true });
  const home = await tabla.home();
  await tabla.context.pages().find((p) => p.url() === 'about:blank')!.goto(`${tabla.site}/Getting started`);
  await home.reload();
  await home.getByRole('button', { name: 'Adopt as space' }).waitFor();
  await home.setViewportSize({ width: 1440, height: 900 });
  await home.screenshot({ path: `${STATES}/first-run-dark-1440.png` });
});
