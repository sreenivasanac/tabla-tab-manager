import { mkdirSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { expect, nameWindow, openWindow, state, test, type Tabla } from './fixtures';
import { homeOf } from './seed';
import { useFakeHost, type Scenario } from './native-host';

// Phase 2 screens in the real extension. A scripted Native Messaging host stands in for the Mac
// app so every state is the same on every run; the real companion has its own spec.
const SHOTS = process.env.TABLA_PHASE2_SHOTS_DIR ?? 'test-results/screens/phase2';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const CAPS = { foundationModels: true, localEmbeddings: true, jevConfigured: false, byoLlmConfigured: false, icloudAvailable: true };
const SCENARIO: Scenario = {
  capabilities: CAPS, name: 'Clock papers',
  moves: [{ titleIncludes: 'Sourdough', toSpaceTitle: 'Baking', rationale: 'About bread, like the tabs already there' }, { titleIncludes: 'invoice', toSpaceTitle: 'Admin', rationale: 'A bill, like the tabs already there' }],
  semantic: { 'distributed clock ordering': ['Lamport timestamps'] },
  nativeBackup: { lastAt: Date.now() - 12 * 60_000 },
};

function watchErrors(page: Page, errors: string[]): void {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
}
async function still(page: Page): Promise<void> {
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
  await page.locator('.toast').waitFor({ state: 'detached', timeout: 12_000 }).catch(() => undefined);
}

/** Three named Spaces: an Inbox with mixed pages (open in the window under test), Baking and Admin. */
async function seed(t: Tabla): Promise<{ windowId: number; inbox: string; home: Page }> {
  await t.rpc({ type: 'DISMISS_FIRST_RUN' });
  const page = (title: string) => `${t.site}/${encodeURIComponent(title)}`;
  for (const [name, titles] of [['Baking', ['Rye bread hydration', 'Baguette shaping']], ['Admin', ['Tax receipt 2026']]] as const) {
    const w = await openWindow(t, titles.map(page));
    const id = await nameWindow(t, w, name);
    await t.rpc({ type: 'CLOSE_SPACE', spaceId: id });
  }
  const windowId = await openWindow(t, ['Lamport timestamps and HLC', 'Sourdough starter guide', 'Quarterly invoice', 'Raft consensus explained'].map(page));
  const inbox = await nameWindow(t, windowId, 'Inbox');
  const home = await homeOf(t, windowId);
  await home.bringToFront();
  await home.setViewportSize({ width: 1440, height: 900 });
  await expect(home.locator('.tr')).toHaveCount(4);
  return { windowId, inbox, home };
}

/** True when the chosen option's text fits inside the select with room left for the menu arrow. */
const selectTextFits = (select: Locator) => select.evaluate((el: HTMLSelectElement) => {
  const style = getComputedStyle(el);
  const ctx = document.createElement('canvas').getContext('2d')!;
  ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return ctx.measureText(el.selectedOptions[0]!.text).width <= el.clientWidth - 24;
});
/** True when a disabled primary button is not filled with the accent colour. */
const quietWhenDisabled = (button: Locator) => button.evaluate((el) => {
  const probe = document.createElement('span');
  probe.style.background = 'var(--accent)';
  el.parentElement!.append(probe);
  const accent = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return getComputedStyle(el).backgroundColor !== accent;
});

test('without the Mac app: nothing errors, AI controls say what is missing, search is keyword-only', async ({ tabla }) => {
  mkdirSync(SHOTS, { recursive: true });
  const errors: string[] = [];
  const { home } = await seed(tabla);
  watchErrors(home, errors);
  const worker = await tabla.worker();
  worker.on('console', (m) => { if (m.type() === 'error') errors.push(`sw: ${m.text()}`); });
  expect((await state(tabla)).runtime.companion.state).toBe('disconnected');

  const chip = home.getByRole('button', { name: 'Suggest name' });
  await expect(chip).toBeDisabled();
  await chip.hover({ force: true });
  await expect(home.getByRole('tooltip')).toHaveText('Suggest name needs the Mac app or a Claude key');
  await still(home);
  await home.screenshot({ path: `${SHOTS}/header-suggest-disabled-dark-1440.png` });

  await home.keyboard.press('Alt+KeyS');
  const search = home.getByRole('dialog', { name: 'Search' });
  await search.getByRole('combobox').fill('distributed clock ordering');
  await expect(search.getByText('Nothing found')).toBeVisible();
  await expect(search.locator('.hyb')).toHaveCount(0);
  await home.screenshot({ path: `${SHOTS}/search-offline-dark-1440.png` });
  await home.keyboard.press('Escape');

  await home.keyboard.press(`${mod}+Comma`);
  const settings = home.getByRole('dialog', { name: 'Settings' });
  // By keyboard alone: Tab reaches the section list, and Enter opens the section. Focus never leaves the dialog.
  const section = settings.getByRole('tab', { name: 'AI & Integrations' });
  for (let i = 0; i < 40 && !(await section.evaluate((el) => el === document.activeElement)); i++) await home.keyboard.press('Tab');
  await expect(section).toBeFocused();
  expect(await home.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
  await home.keyboard.press('Enter');
  await expect(settings.getByRole('heading', { name: 'AI & Integrations' })).toBeVisible();
  await expect(settings.locator('#sec-mac').locator('..')).toContainText('Not running');
  await expect(settings.getByRole('button', { name: 'Choose folder…' })).toBeDisabled();
  await expect(settings.getByRole('switch', { name: 'Classify spaces automatically' })).toBeDisabled();
  await expect(settings.getByText('Phase 2')).toHaveCount(0);
  await expect(settings.getByText('Tab titles and URLs are sent to api.anthropic.com only when you click an AI action.', { exact: false })).toBeVisible();
  await expect(settings.locator('#amodel')).toHaveValue('claude-haiku-5-5');
  expect(await selectTextFits(settings.locator('#amodel'))).toBe(true);
  await expect(settings.getByRole('button', { name: 'Save and test' })).toBeDisabled();
  // A disabled primary button is a quiet surface, not the accent colour at half strength.
  expect(await quietWhenDisabled(settings.getByRole('button', { name: 'Save and test' }))).toBe(true);
  await still(home);
  await home.screenshot({ path: `${SHOTS}/settings-disconnected-dark-1440.png` });

  // A minute of the client retrying a host that is not installed leaves no console error.
  await home.waitForTimeout(4_000);
  expect(errors).toEqual([]);
});

test('with the Mac app: Suggest name, the reorganize preview with undo and a stale refresh, hybrid search, and Settings', async ({ tabla }) => {
  mkdirSync(SHOTS, { recursive: true });
  const errors: string[] = [];
  const { home, inbox } = await seed(tabla);
  watchErrors(home, errors);
  await useFakeHost(tabla, SCENARIO);
  await home.bringToFront();

  // Suggest name: the chip is live, shows it is working, then fills the rename field for the person to accept.
  const chip = home.getByRole('button', { name: 'Suggest name' });
  await expect(chip).toBeEnabled();
  await still(home);
  await home.screenshot({ path: `${SHOTS}/header-suggest-idle-dark-1440.png` });
  await chip.click();
  const field = home.getByRole('textbox', { name: 'Space name' });
  await expect(field).toHaveValue('Clock papers');
  await expect(home.locator('.titlerow .sugg')).toContainText('Suggested by Apple Intelligence');
  await home.screenshot({ path: `${SHOTS}/header-suggest-prefilled-dark-1440.png` });
  expect(((await state(tabla)).spaces as any[]).find((s) => s.id === inbox).title).toBe('Inbox'); // nothing renamed until Enter
  await home.keyboard.press('Escape');
  await expect(home.locator('.titlerow h1')).toHaveText('Inbox');
  // Enter keeps the suggestion as it stands, without the person having to change a letter of it.
  await chip.click();
  await expect(field).toHaveValue('Clock papers');
  await home.keyboard.press('Enter');
  await expect(home.locator('.titlerow h1')).toHaveText('Clock papers');
  expect(((await state(tabla)).spaces as any[]).find((s) => s.id === inbox).title).toBe('Clock papers');
  await tabla.rpc({ type: 'UPDATE_SPACE', spaceId: inbox, patch: { title: 'Inbox' } });
  await expect(home.locator('.titlerow h1')).toHaveText('Inbox');

  // Reorganize: moves grouped by the existing Space they go to.
  // By keyboard first: the menu button, Enter, arrow keys to the item, Enter. Escape, once the moves
  // are shown, puts focus back on the menu button and not on the page body.
  const menuButton = home.getByRole('button', { name: 'Space menu' }).last();
  await menuButton.focus();
  await home.keyboard.press('Enter');
  const reorganizeItem = home.getByRole('menuitem', { name: 'Reorganize tabs…' });
  for (let i = 0; i < 30 && !(await reorganizeItem.evaluate((el) => el.classList.contains('on'))); i++) await home.keyboard.press('ArrowDown');
  await home.keyboard.press('Enter');
  await expect(home.getByRole('dialog', { name: 'Reorganize Inbox' }).locator('.rg').first()).toBeVisible();
  await home.keyboard.press('Escape');
  await expect(home.getByRole('dialog', { name: 'Reorganize Inbox' })).toHaveCount(0);
  await expect(menuButton).toBeFocused();

  await home.getByRole('button', { name: 'Space menu' }).last().click();
  await home.getByRole('menuitem', { name: 'Reorganize tabs…' }).click();
  const modal = home.getByRole('dialog', { name: 'Reorganize Inbox' });
  await expect(modal.getByText('Suggested by Apple Intelligence · moves into spaces you already have')).toBeVisible();
  await expect(modal.locator('.rg')).toHaveCount(2);
  await expect(modal.locator('.rg').first()).toContainText('Baking');
  await expect(modal.getByRole('button', { name: 'Move 2 tabs into 2 spaces' })).toBeEnabled();
  await still(home);
  await home.screenshot({ path: `${SHOTS}/reorganize-ready-dark-1440.png` });
  // Uncheck one move; unchecking all disables the button.
  await modal.getByRole('checkbox', { name: 'Move Quarterly invoice' }).click();
  await expect(modal.getByRole('button', { name: 'Move 1 tab' })).toBeEnabled();
  await home.screenshot({ path: `${SHOTS}/reorganize-unchecked-dark-1440.png` });
  await modal.getByRole('checkbox', { name: 'Move Sourdough starter guide' }).click();
  await expect(modal.getByRole('button', { name: 'Move 0 tabs' })).toBeDisabled();
  await modal.getByRole('checkbox', { name: 'Move Sourdough starter guide' }).click();

  // The library changes behind the open preview: it says so and will not apply until refreshed.
  await tabla.rpc({ type: 'UPDATE_SPACE', spaceId: inbox, patch: { color: 'purple' } });
  await expect(modal.getByText('Your tabs changed')).toBeVisible();
  await expect(modal.getByRole('button', { name: 'Move tabs' })).toBeDisabled();
  await home.locator('.toast').waitFor({ state: 'detached', timeout: 12_000 }).catch(() => undefined);
  await home.screenshot({ path: `${SHOTS}/reorganize-stale-dark-1440.png` });
  await modal.getByRole('button', { name: 'Refresh suggestions' }).click();
  await expect(modal.getByRole('button', { name: 'Move 2 tabs into 2 spaces' })).toBeEnabled();
  await modal.getByRole('checkbox', { name: 'Move Quarterly invoice' }).click();
  await modal.getByRole('button', { name: 'Move 1 tab' }).click();
  await expect(modal).toBeHidden();
  const baking = ((await state(tabla)).spaces as any[]).find((s) => s.title === 'Baking').id;
  const titlesIn = async (spaceId: string) => ((await state(tabla)).tabs as any[]).filter((x) => x.spaceId === spaceId && x.state === 0).map((x) => x.title).sort();
  await expect.poll(() => titlesIn(baking)).toEqual(['Baguette shaping', 'Rye bread hydration', 'Sourdough starter guide']);
  await expect(home.locator('.tr')).toHaveCount(3);
  const toast = home.locator('.toast');
  await expect(toast).toContainText('Moved 1 tab');
  await home.screenshot({ path: `${SHOTS}/reorganize-done-undo-toast-dark-1440.png` });
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => titlesIn(baking)).toEqual(['Baguette shaping', 'Rye bread hydration']);
  await expect(home.locator('.tr')).toHaveCount(4);

  // Search by meaning: no word of the query is in the tab's title; it is found, marked, and the badge shows.
  await home.keyboard.press('Alt+KeyS');
  const search = home.getByRole('dialog', { name: 'Search' });
  await search.getByRole('combobox').fill('distributed clock ordering');
  const row = search.getByRole('option', { name: /Lamport timestamps and HLC/ });
  await expect(row).toBeVisible();
  await expect(row.locator('.mean')).toHaveText('by meaning');
  await expect(search.locator('.hyb')).toHaveText('Hybrid');
  // At side-panel width only the mark is shown, so the title keeps its room.
  await home.setViewportSize({ width: 390, height: 844 });
  await expect(row.locator('.mean .i')).toBeVisible();
  await expect(row.locator('.mean .hide-390')).toBeHidden();
  await home.setViewportSize({ width: 1440, height: 900 });
  await expect(row.locator('.mean .hide-390')).toBeVisible();
  // A keyword match is not marked, and the cursor stays where it was when meaning matches arrive.
  await search.getByRole('combobox').fill('Raft consensus');
  await expect(search.getByRole('option', { name: /Raft consensus explained/ })).toHaveAttribute('aria-selected', 'true');
  await expect(search.getByRole('option', { name: /Raft consensus explained/ }).locator('.mean')).toHaveCount(0);
  await search.getByRole('combobox').fill('distributed clock ordering');
  await expect(row).toBeVisible();
  await still(home);
  await home.screenshot({ path: `${SHOTS}/search-hybrid-dark-1440.png` });
  await home.keyboard.press('Escape');

  // Settings: connected, with what the Mac app adds.
  await home.keyboard.press(`${mod}+Comma`);
  const settings = home.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'AI & Integrations' }).click();
  await expect(settings.getByText('Connected · 1 profile')).toBeVisible();
  for (const cap of ['Apple Intelligence', 'Semantic search', 'Native backups']) await expect(settings.locator('.cap', { hasText: cap })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Choose folder…' })).toBeEnabled();
  await expect(settings.getByRole('switch', { name: 'Classify spaces automatically' })).toBeEnabled();
  await expect(settings.getByText('Runs free on this Mac with Apple Intelligence')).toBeVisible();
  await still(home);
  await home.screenshot({ path: `${SHOTS}/settings-connected-dark-1440.png` });
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
  await expect(home.locator('html')).toHaveAttribute('data-mode', 'light');
  await still(home);
  await home.screenshot({ path: `${SHOTS}/settings-connected-light-1440.png` });
  await home.keyboard.press('Escape');
  await home.getByRole('button', { name: 'Space menu' }).last().click();
  await home.getByRole('menuitem', { name: 'Reorganize tabs…' }).click();
  await expect(home.getByRole('dialog', { name: 'Reorganize Inbox' }).locator('.rg')).toHaveCount(2);
  await still(home);
  await home.screenshot({ path: `${SHOTS}/reorganize-ready-light-1440.png` });
  await home.keyboard.press('Escape');
  await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'dark' } });

  // The same app at side-panel width.
  const panel = await tabla.context.newPage();
  watchErrors(panel, errors);
  await panel.setViewportSize({ width: 390, height: 844 });
  await panel.goto(`chrome-extension://${tabla.extId}/sidepanel.html`);
  await panel.waitForSelector('.app[data-ready="true"]');
  await panel.keyboard.press(`${mod}+Comma`);
  const narrow = panel.getByRole('dialog', { name: 'Settings' });
  await narrow.getByRole('tab', { name: 'AI & Integrations' }).click();
  await expect(narrow.getByText('Connected · 1 profile')).toBeVisible();
  expect(await selectTextFits(narrow.locator('#amodel'))).toBe(true);
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); // nothing spills sideways
  await still(panel);
  await panel.screenshot({ path: `${SHOTS}/settings-connected-dark-390.png` });
  await panel.close();
  expect(errors).toEqual([]);
});
