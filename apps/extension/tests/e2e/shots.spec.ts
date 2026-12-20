import { mkdirSync } from 'node:fs';
import { expect, test } from './fixtures';
import { homeOf, seedDemo } from './seed';

// Screenshots of the real extension at the two design widths, Dark and Light.
const OUT = process.env.TABLA_SHOTS_DIR ?? 'test-results/screens';

test('screenshots at 1440x900 (Home Tab) and 390x844 (Side Panel page), Dark and Light', async ({ tabla }) => {
  mkdirSync(OUT, { recursive: true });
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
  await panel.screenshot({ path: `${OUT}/sidepanel-dark-390.png` });
  await panel.getByRole('button', { name: 'Spaces', exact: true }).click();
  await panel.screenshot({ path: `${OUT}/sidepanel-drawer-dark-390.png` });
  await panel.close();
  expect(errors).toEqual([]);
});
