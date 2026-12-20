import { readFileSync } from 'node:fs';
import { expect, nameWindow, openWindow, pagesOf, state, stopWorker, test, type Tabla } from './fixtures';
import { homeOf, seedDemo } from './seed';

const golden = JSON.parse(readFileSync(new URL('../../../../tests/fixtures/golden-theme.json', import.meta.url), 'utf8'));
const synthetic = readFileSync(new URL('../../../../tests/fixtures/workona-export.synthetic.json', import.meta.url), 'utf8');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const spaceByTitle = async (t: Tabla, title: string) => ((await state(t)).spaces as any[]).find((s) => s.title === title);

test('after the worker is stopped, the Home Tab reconnects and keeps showing live changes', async ({ tabla }) => {
  const { windowId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  await home.bringToFront();
  await expect(home.locator('.tr')).toHaveCount(15);
  await stopWorker(tabla);
  await tabla.sw(async (a: { id: number; url: string }) => { await chrome.tabs.create({ windowId: a.id, url: a.url, active: false }); }, { id: windowId, url: `${tabla.site}/opened-after-worker-stop` });
  await expect(home.locator('.tr')).toHaveCount(16, { timeout: 15_000 });
  await expect(home.getByText('opened-after-worker-stop')).toBeVisible();
});

test('browser shortcuts open the right overlay, even right after the worker was stopped', async ({ tabla }) => {
  const { windowId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  await home.bringToFront();
  const fire = async (command: string) => {
    await stopWorker(tabla);
    await tabla.sw(async (a: { command: string; windowId: number }) => {
      const [tab] = (await chrome.tabs.query({ windowId: a.windowId })).filter((x) => x.url?.includes('ULID'));
      (chrome.commands.onCommand as any).dispatch(a.command, tab);
    }, { command, windowId });
  };
  await fire('universal-search');
  await expect(home.getByRole('dialog', { name: 'Search' })).toBeVisible();
  await home.keyboard.press('Escape');
  await fire('quick-switcher');
  await expect(home.getByRole('dialog', { name: 'Switch space' })).toBeVisible();
  await home.keyboard.press('Escape');
  await fire('new-space');
  await expect(home.getByRole('dialog', { name: 'New space' })).toBeVisible();
  await home.keyboard.press('Escape');
  // "Move current tab" acts on the page that was active when the key was pressed, never on the Home Tab.
  await fire('quick-save-move');
  const move = home.getByRole('dialog', { name: 'Move tab' });
  await expect(move).toBeVisible();
  await expect(move.locator('.pal-in')).toContainText('ULID specification');
  await move.getByLabel('Move to space').fill('Q1');
  await home.keyboard.press('Enter');
  const q1 = (await spaceByTitle(tabla, 'Q1 hiring')).id;
  await expect.poll(async () => ((await state(tabla)).tabs as any[]).filter((x) => x.spaceId === q1 && x.state === 0).length).toBe(9);
  expect((await pagesOf(tabla, windowId)).some((x) => x.includes('ULID'))).toBe(false);
});

test('keyboard: the > palette, search, Option keys by event.code, IME guard and rebinding', async ({ tabla }) => {
  const { windowId, spaceId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  await home.bringToFront();
  await home.locator('.titlerow h1').click();

  // Cmd/Ctrl+K opens the overlay pre-filled with ">" and ranks actions.
  await home.keyboard.press(`${mod}+KeyK`);
  const pal = home.locator('.pal');
  await expect(pal.getByRole('combobox')).toHaveValue('>');
  await home.keyboard.type('set space know');
  await expect(pal.locator('.pi.on')).toContainText('Set space as Knowledge');
  await home.keyboard.press('Enter');
  await expect(home.locator('.titlerow .pill').first()).toContainText('Knowledge');
  expect((await spaceByTitle(tabla, 'Tabla build'))).toMatchObject({ spaceKind: 'knowledge', spaceKindSource: 'user' });

  // The Move action names the last real page, not the Home Tab. Deleting ">" turns the palette into search.
  await home.keyboard.press(`${mod}+KeyK`);
  await home.keyboard.type('mov');
  await expect(pal.locator('.pi.on')).toContainText(/Move “.+” to…/);
  await expect(pal.locator('.pi.on')).not.toContainText('Tabla');
  for (let i = 0; i < 4; i++) await home.keyboard.press('Backspace');
  await expect(pal.getByRole('combobox')).toHaveValue('');
  await home.keyboard.type('papers');
  await expect(pal.locator('.pi').first()).toContainText('Papers to cite');
  await home.keyboard.press('Escape');

  // Alt+S opens search; typing ">" switches to commands.
  await home.keyboard.press('Alt+KeyS');
  await expect(home.getByRole('dialog', { name: 'Search' })).toBeVisible();
  await home.keyboard.type('>');
  await expect(home.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  await home.keyboard.press('Backspace');
  // IME: Enter while composing must not open anything.
  await home.keyboard.type('reading');
  await expect(pal.locator('.pi.on')).toContainText('Reading list');
  await pal.getByRole('combobox').evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true })));
  await expect(pal).toBeVisible();
  expect((await state(tabla)).runtime.bindings[windowId].spaceId).toBe(spaceId);
  // The Work / Knowledge chips narrow the results.
  await pal.getByRole('combobox').fill('note');
  await pal.getByRole('button', { name: 'Work' }).click();
  await expect(pal.locator('.spill').first()).toBeVisible();
  for (const pill of await pal.locator('.spill').allTextContents()) expect(['Infra on-call', 'Design reviews', 'Q1 hiring', 'Vendor evaluation']).toContain(pill);
  await home.keyboard.press('Escape');

  // macOS Option+W reports key "∑": matching is on event.code, so it still closes the space. Rebind it first to prove rebinding.
  await home.keyboard.press(`${mod}+Comma`);
  const settings = home.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'Shortcuts' }).click();
  await settings.getByRole('button', { name: /Shortcut for Restore previous tabs/ }).click();
  await home.keyboard.press('Alt+KeyS'); // already taken by Search
  await expect(settings.getByRole('alert')).toContainText('already used');
  await home.keyboard.press('Alt+KeyJ');
  await expect(settings.getByRole('button', { name: /Shortcut for Restore previous tabs/ })).toContainText('J');
  await home.keyboard.press('Escape');
  await home.keyboard.press('Alt+KeyJ');
  await expect(home.getByRole('dialog', { name: 'History' })).toBeVisible();
  await home.keyboard.press('Escape');
  // Typing in a field never triggers single-modifier shortcuts.
  await home.locator('.titlerow h1').dblclick();
  await home.locator('.titlerow input').press('Alt+KeyS');
  await expect(home.locator('.pal')).toHaveCount(0);
  await home.locator('.titlerow input').press('Escape');

  await home.locator('.titlerow h1').click();
  await home.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: '∑', code: 'KeyW', altKey: true, bubbles: true })));
  await expect.poll(async () => (await state(tabla)).runtime.bindings[windowId]).toBeUndefined();
  expect(((await state(tabla)).tabs as any[]).filter((x) => x.spaceId === spaceId && x.state === 0)).toHaveLength(15); // closing a space keeps its tabs
});

test('sidebar and workspace: rename, Work / Knowledge filter, menus, selection, move, undo, duplicates, history', async ({ tabla }) => {
  const { windowId, spaceId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  await home.bringToFront();
  const sidebar = home.locator('.sb');

  // Open on top, the same Space dimmed in place under Spaces; normal casing everywhere.
  await expect(sidebar.locator('.row.active .nm')).toHaveText('Tabla build');
  await expect(sidebar.locator('.row.dim .nm')).toHaveText('Tabla build');
  await expect(sidebar.locator('.sec-h .lb').first()).toHaveText('Open');

  // Double-click the header to rename.
  await home.locator('.titlerow h1').dblclick();
  await home.locator('.titlerow input').fill('Tabla build v2');
  await home.locator('.titlerow input').press('Enter');
  await expect(home.locator('.titlerow h1')).toHaveText('Tabla build v2');
  await expect(home.locator('.toast')).toContainText('Renamed');

  // The filter narrows Spaces only; Open stays.
  await sidebar.getByRole('radio', { name: 'Knowledge' }).click();
  await expect(sidebar.locator('.row.active .nm')).toHaveText('Tabla build v2');
  await expect(sidebar.getByText('Papers to cite')).toBeVisible();
  await expect(sidebar.getByText('Infra on-call')).toHaveCount(0);
  await sidebar.getByRole('radio', { name: 'All' }).click();

  // The pill popover sets the type; the Space menu shows shortcut hints.
  await home.locator('.titlerow .pill').first().click();
  await home.getByRole('dialog', { name: 'Space type' }).getByText('Knowledge', { exact: true }).click();
  await expect(home.locator('.titlerow .pill').first()).toContainText('Knowledge');
  await home.locator('.hdr').getByRole('button', { name: 'Space menu' }).click();
  const menu = home.getByRole('menu', { name: 'Space menu' });
  await expect(menu.getByRole('menuitem')).toContainText(['Open in new window', 'Restore previous tabs…', 'Rename', 'Space type: Knowledge', 'Change color', 'Move to section', 'Duplicate', 'Close space', 'Archive', 'Delete']);
  await expect(menu.locator('.kbd').first()).toBeVisible();
  await home.keyboard.press('Escape');

  // Multi-select, move to another Space, then Undo from the toast.
  await home.getByRole('checkbox', { name: /Select IndexedDB/ }).click();
  await home.getByRole('checkbox', { name: /Select ULID/ }).click();
  await expect(home.locator('.selbar')).toContainText('2 selected');
  await home.locator('.selbar').getByRole('button', { name: 'Move' }).click();
  await home.getByRole('dialog', { name: /Move 2 tabs/ }).getByRole('button', { name: /Q1 hiring/ }).click();
  await expect(home.locator('.tr')).toHaveCount(13);
  await expect(home.locator('.toast')).toContainText('Moved 2 tabs to Q1 hiring');
  await home.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect(home.locator('.tr')).toHaveCount(15);

  // Close duplicates chip -> preview -> close 1.
  await home.getByRole('button', { name: 'Close duplicates' }).click();
  const dup = home.getByRole('dialog', { name: 'Close duplicates' });
  await expect(dup.getByRole('heading')).toHaveText('Close 1 duplicate tab');
  await dup.getByRole('button', { name: 'Close 1 tab' }).click();
  await expect(home.locator('.tr')).toHaveCount(14);
  await expect(home.getByRole('button', { name: 'Close duplicates' })).toHaveCount(0);

  // History: the closed duplicate is listed as not open now and can be restored.
  await home.getByRole('button', { name: 'History' }).click();
  const drawer = home.getByRole('dialog', { name: 'History' });
  await expect(drawer.locator('.hr.rem')).toHaveCount(1, { timeout: 10_000 });
  await drawer.getByRole('button', { name: 'Restore 1 tab' }).click();
  await expect(home.locator('.tr')).toHaveCount(15);
  await home.getByRole('button', { name: 'History' }).click();
  await drawer.getByRole('radio', { name: 'Recent actions' }).click();
  await expect(drawer.locator('.hr').first()).toContainText('Restore tabs from a snapshot');
  await home.keyboard.press('Escape');
  expect(((await state(tabla)).spaces as any[]).find((s) => s.id === spaceId)).toMatchObject({ title: 'Tabla build v2', spaceKind: 'knowledge' });
});

test('themes: six presets, Dark and Light, a custom theme file, bad files refused, and no uppercase transforms', async ({ tabla }) => {
  const { windowId } = await seedDemo(tabla);
  const home = await homeOf(tabla, windowId);
  await home.bringToFront();
  const sidebarColor = () => home.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--sidebar').trim());
  expect(await sidebarColor()).toBe('#2A2E38'); // Workona Slate dark is the default
  await home.locator('.sb-foot').getByRole('button', { name: 'Settings' }).click();
  const settings = home.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'Appearance' }).click();
  await expect(settings.locator('.tcard')).toHaveCount(6);
  const expected: Record<string, [string, string]> = { 'workona-slate': ['#2A2E38', '#E9ECF2'], 'warm-studio': ['#2B241F', '#EFE6DA'], 'crisp-monochrome': ['#0F0F10', '#F6F6F7'], 'clawd-terracotta': ['#1F1F1F', '#F1EEE9'], 'tokyo-night': ['#16161E', '#D6D8E1'], kanagawa: ['#17171E', '#E7DEB4'] };
  for (const [id, [dark, light]] of Object.entries(expected)) {
    await settings.locator(`.tcard[data-theme="${id}"]`).click();
    await expect.poll(sidebarColor).toBe(dark);
    await settings.getByRole('radiogroup', { name: 'Appearance' }).getByRole('radio', { name: 'Light' }).click();
    await expect.poll(sidebarColor).toBe(light);
    await settings.getByRole('radiogroup', { name: 'Appearance' }).getByRole('radio', { name: 'Dark' }).click();
    await expect.poll(sidebarColor).toBe(dark);
  }
  // A custom theme arrives through the same validated path as the file import.
  await tabla.rpc({ type: 'UPDATE_THEME', customTheme: { ...golden, id: 'mine', name: 'Mine', variants: { ...golden.variants, dark: { ...golden.variants.dark, sidebar: '#102030' } } } });
  await expect.poll(sidebarColor).toBe('#102030');
  const bad = await home.evaluate((theme) => chrome.runtime.sendMessage({ type: 'UPDATE_THEME', customTheme: theme }), { ...golden, variants: { ...golden.variants, dark: { ...golden.variants.dark, accent: 'red;background:url(https://example.com/x)' } } });
  expect(bad.ok).toBe(false);
  expect(await sidebarColor()).toBe('#102030');
  await home.keyboard.press('Escape');

  // Owner rule: normal writing everywhere. No element may compute to an uppercase transform.
  for (const open of [null, 'Alt+KeyS', `${mod}+Comma`]) {
    if (open) { await home.locator('.titlerow h1').click(); await home.keyboard.press(open); await home.waitForTimeout(150); }
    const upper = await home.evaluate(() => [...document.querySelectorAll('*')].filter((el) => getComputedStyle(el).textTransform !== 'none').map((el) => el.className));
    expect(upper).toEqual([]);
    if (open) await home.keyboard.press('Escape');
  }
});

test('host mode: two windows switch to the Side Panel and back', async ({ tabla }) => {
  await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
  const winA = await openWindow(tabla, [`${tabla.site}/a/1`, `${tabla.site}/a/2`]);
  await nameWindow(tabla, winA, 'A');
  const winB = await openWindow(tabla, [`${tabla.site}/b/1`]);
  await nameWindow(tabla, winB, 'B');
  const homes = () => tabla.sw(async () => (await chrome.tabs.query({})).filter((x) => x.url?.includes('/home.html')).map((x) => ({ windowId: x.windowId, pinned: x.pinned, index: x.index })));
  expect((await homes()).filter((h) => h.windowId === winA || h.windowId === winB)).toEqual(expect.arrayContaining([{ windowId: winA, pinned: true, index: 0 }, { windowId: winB, pinned: true, index: 0 }]));
  // Switch from a page that survives the change: the side panel page opened as a tab.
  const panel = await tabla.context.newPage();
  await panel.goto(`chrome-extension://${tabla.extId}/sidepanel.html`);
  await panel.waitForSelector('.app[data-ready="true"]');
  await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: { hostMode: 'sidePanel' } }));
  await expect.poll(async () => (await homes()).filter((h) => h.windowId === winA || h.windowId === winB)).toEqual([]); // the unmanaged start window keeps its own Tabla tab
  expect(await tabla.sw(async () => (await chrome.sidePanel.getOptions({})).enabled)).toBe(true);
  expect(await pagesOf(tabla, winA)).toHaveLength(2);
  const s = await panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).data);
  expect(Object.keys(s.runtime.bindings).map(Number)).toEqual(expect.arrayContaining([winA, winB])); // still tracked without Home Tabs
  await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: { hostMode: 'homeTab' } }));
  await expect.poll(async () => (await homes()).filter((h) => h.windowId === winA || h.windowId === winB)).toEqual(expect.arrayContaining([{ windowId: winA, pinned: true, index: 0 }, { windowId: winB, pinned: true, index: 0 }]));
  expect(await tabla.sw(async () => (await chrome.sidePanel.getOptions({})).enabled)).toBe(false);
});

test('Workona import wizard: the synthetic export, with legacy resources skipped by default', async ({ tabla }) => {
  await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
  const home = await tabla.home();
  await home.getByRole('button', { name: 'Import from Workona…' }).click();
  const wizard = home.getByRole('dialog', { name: 'Import from Workona' });
  const chooser = home.waitForEvent('filechooser');
  await wizard.getByRole('button', { name: 'Choose export file…' }).click();
  await (await chooser).setFiles({ name: 'userData-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(synthetic) });
  await expect(wizard.locator('.stats')).toContainText('5spaces (1 archived)');
  await expect(wizard.getByText('4 saved resources are skipped by default')).toBeVisible();
  await expect(wizard.getByRole('switch', { name: 'Import legacy Workona resources as tabs' })).toHaveAttribute('aria-checked', 'false');
  await wizard.getByRole('button', { name: 'Import 5 spaces' }).click();
  await expect(wizard.getByText('Import finished.')).toBeVisible();
  const s = await state(tabla);
  expect((s.spaces as any[]).map((x) => x.title).sort()).toEqual(['Empty Space', 'Old Research', 'Project Alpha', 'Project Alpha', 'Project Beta']);
  expect((s.tabs as any[]).length).toBe(13);
  expect(JSON.stringify(s)).not.toContain('test.user@example.com');
  await wizard.getByRole('button', { name: /Review 2 duplicates/ }).click();
  await expect(home.getByRole('dialog', { name: 'Close duplicates' }).locator('tbody tr')).toHaveCount(1);
});
