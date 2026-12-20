import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from '@playwright/test';
import { EXT_DIR, expect, launch, nameWindow, openWindow, test, type Tabla } from './fixtures';
import { homeOf } from './seed';

// Phase 3 end to end: the real extension in a real browser against the real Rust server, run from
// its built binary on this machine with a throwaway database. The one thing a headless browser
// cannot do is click Chrome's permission prompt, so the extension is loaded from a copy whose
// manifest already allows http://localhost; everything after that prompt is the shipped code.
const SERVER_BIN = fileURLToPath(new URL('../../../sync-server/target/debug/tabla-sync-server', import.meta.url));
const SHOTS = process.env.TABLA_PHASE3_SHOTS_DIR ?? 'test-results/screens/phase3';
const TOKEN = 'synthetic-e2e-token';
const work = mkdtempSync(join(tmpdir(), 'tabla-p3-'));
const extDir = join(work, 'ext');

let server: ChildProcess;
let base = '';
const dbPath = join(work, 'tabla.db');

const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });
const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) } });
const sql = (query: string) => execFileSync('/usr/bin/sqlite3', [dbPath, query], { encoding: 'utf8' });

test.skip(!existsSync(SERVER_BIN), 'build the sync server first: cargo build in apps/sync-server');
test.use({ extDir });
test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  cpSync(EXT_DIR, extDir, { recursive: true });
  const manifestPath = join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['http://localhost/*'];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  mkdirSync(SHOTS, { recursive: true });
  const port = await freePort();
  base = `http://localhost:${port}`;
  server = spawn(SERVER_BIN, [], { env: { PATH: process.env.PATH ?? '', PORT: String(port), DATABASE_URL: `sqlite://${dbPath}`, PUBLIC_BASE_URL: base, TABLA_AUTH_TOKEN_HASH: createHash('sha256').update(TOKEN).digest('hex') }, stdio: 'ignore' });
  await expect.poll(async () => (await fetch(`${base}/healthz`).catch(() => null))?.status ?? 0, { timeout: 15_000 }).toBe(200);
});
test.afterAll(() => { server?.kill(); rmSync(work, { recursive: true, force: true }); });

function watchErrors(page: Page, errors: string[]): void {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
}
/** Stops motion before a screenshot. The share page forbids inline styles (its CSP), so it is asked through the reduced-motion preference its stylesheet honours. */
async function still(page: Page): Promise<void> {
  if (page.url().startsWith('chrome-extension://')) await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
  else await page.emulateMedia({ reducedMotion: 'reduce' });
}
/** Every element's computed text-transform: the design allows none. */
const transformed = (page: Page) => page.evaluate(() => [...document.querySelectorAll('*')].filter((el) => getComputedStyle(el).textTransform !== 'none').map((el) => el.className || el.tagName).slice(0, 5));

async function seed(t: Tabla): Promise<{ windowId: number; spaceId: string; home: Page }> {
  await t.rpc({ type: 'DISMISS_FIRST_RUN' });
  const windowId = await openWindow(t, ['Launch plan', 'Pricing experiments', 'Competitor teardown'].map((x) => `${t.site}/${encodeURIComponent(x)}`));
  const spaceId = await nameWindow(t, windowId, 'Q1 launch research');
  const home = await homeOf(t, windowId);
  await home.bringToFront();
  return { windowId, spaceId, home };
}
async function openSettings(home: Page): Promise<void> {
  await home.getByRole('button', { name: 'Settings', exact: true }).click();
  await home.getByRole('tab', { name: 'Sync & Sharing' }).click();
}

test('Settings → Sync & Sharing: connect a server, sync to a second browser, turn on encryption', async ({ tabla: t }) => {
  const errors: string[] = [];
  const { spaceId, home } = await seed(t);
  watchErrors(home, errors);
  await openSettings(home);
  const dialog = home.getByRole('dialog', { name: 'Settings' });
  await expect(dialog.locator('#sec-server').locator('..')).toContainText('Not set up');
  await still(home);
  await home.screenshot({ path: `${SHOTS}/sync-settings-unconfigured-dark-1440.png` });

  await dialog.getByLabel('Server address').fill(base);
  await dialog.getByLabel('Access token').fill('wrong-token');
  await dialog.getByRole('button', { name: 'Save and test' }).click();
  await expect(dialog.locator('section[aria-labelledby="sec-server"] .statpill')).toHaveText('Token rejected');
  await expect(dialog.getByText(/rejected the token/)).toBeVisible();

  await dialog.getByLabel('Access token').fill(TOKEN);
  // By keyboard: the button keeps the focus while it works and after the server answered.
  await dialog.getByRole('button', { name: 'Save and test' }).focus();
  await home.keyboard.press('Enter');
  await expect(dialog.locator('section[aria-labelledby="sec-server"] .statpill')).toHaveText('Connected', { timeout: 15_000 });
  await expect(dialog.getByRole('button', { name: 'Save and test' })).toBeFocused();
  await expect(dialog.getByLabel('Access token')).toHaveValue(''); // never shown again once saved
  expect(JSON.stringify(await t.rpc({ type: 'GET_STATE' }))).not.toContain(TOKEN);

  // The library is on the server, as readable items (encryption is off by default).
  await expect.poll(async () => (await (await api('/api/v1/sync/pull?cursor=0')).json()).items.some((i: any) => i.entityId === spaceId && i.payload.title === 'Q1 launch research'), { timeout: 15_000 }).toBe(true);

  // A second browser profile with the same server and token gets the Space and its tabs.
  const profileB = mkdtempSync(join(tmpdir(), 'tabla-e2e-b-'));
  const b = await launch(profileB, [], extDir);
  try {
    const homeB = await expect.poll(() => b.pages().find((p) => p.url().includes('/home.html')), { timeout: 15_000 }).toBeTruthy().then(() => b.pages().find((p) => p.url().includes('/home.html'))!);
    await homeB.waitForSelector('.app[data-ready="true"]');
    const send = (req: unknown) => homeB.evaluate((r) => chrome.runtime.sendMessage(r), req);
    expect((await send({ type: 'SYNC_CONFIGURE_SERVER', url: base, token: TOKEN })).data.server.state).toBe('connected');
    await expect.poll(async () => { const st = (await send({ type: 'GET_STATE' })).data; return st.spaces.filter((s: any) => s.title === 'Q1 launch research').length + '/' + st.tabs.filter((x: any) => x.spaceId === spaceId && x.state === 0).length; }, { timeout: 15_000 }).toBe('1/3');
  } finally { await b.close(); rmSync(profileB, { recursive: true, force: true }); }

  // By keyboard: the link to the Mac folder's own settings lands on that section's tab, not on the page.
  await dialog.getByRole('button', { name: 'Open in AI & Integrations' }).focus();
  await home.keyboard.press('Enter');
  await expect(home.getByRole('tab', { name: 'AI & Integrations' })).toBeFocused();
  await home.getByRole('tab', { name: 'Sync & Sharing' }).click();

  // Connected state in both themes and both widths; the sidebar says so quietly.
  await still(home);
  await home.screenshot({ path: `${SHOTS}/sync-settings-connected-dark-1440.png` });
  expect(await transformed(home)).toEqual([]);
  await home.emulateMedia({ colorScheme: 'light' });
  await t.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
  await home.screenshot({ path: `${SHOTS}/sync-settings-connected-light-1440.png` });
  await home.setViewportSize({ width: 390, height: 844 });
  // At phone width the section tabs scroll sideways: the one that is open is brought into view.
  await expect.poll(async () => { const box = await home.getByRole('tab', { name: 'Sync & Sharing' }).boundingBox(); return !!box && box.x >= 0 && box.x + box.width <= 390; }).toBe(true);
  await home.screenshot({ path: `${SHOTS}/sync-settings-connected-light-390.png` });
  await t.rpc({ type: 'UPDATE_SETTINGS', patch: { appearance: 'dark' } });
  await home.screenshot({ path: `${SHOTS}/sync-settings-connected-dark-390.png` });
  expect(await home.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await home.setViewportSize({ width: 1440, height: 900 });

  // End-to-end encryption: a passphrase, its recovery key shown once, then everything on the server is ciphertext.
  const e2e = dialog.locator('section[aria-labelledby="sec-e2e"]');
  // By keyboard throughout: each step leaves the focus on a control of this section.
  await e2e.getByRole('switch', { name: 'Encrypt before syncing' }).focus();
  await home.keyboard.press('Space');
  await expect(e2e.getByLabel('Passphrase', { exact: true })).toBeFocused();
  await e2e.getByLabel('Passphrase', { exact: true }).fill('correct horse battery staple');
  await e2e.getByLabel('Repeat passphrase').fill('correct horse battery stapl');
  await expect(e2e.getByText('The two passphrases are not the same.')).toBeVisible();
  await expect(e2e.getByRole('button', { name: 'Turn on encryption' })).toBeDisabled();
  await e2e.getByLabel('Repeat passphrase').fill('correct horse battery staple');
  await expect(e2e.locator('.rkey')).toContainText(/^TBLA(-[A-Z2-7]{4}){13}$/, { timeout: 15_000 });
  await still(home);
  await home.screenshot({ path: `${SHOTS}/sync-settings-e2esetup-dark-1440.png` });
  await e2e.getByRole('button', { name: 'Turn on encryption' }).focus();
  await home.keyboard.press('Enter');
  await expect(e2e.locator('.statpill')).toHaveText('On', { timeout: 20_000 });
  expect(await e2e.evaluate((section) => section.contains(document.activeElement))).toBe(true);
  await expect.poll(async () => { const items = (await (await api('/api/v1/sync/pull?cursor=0&limit=1000')).json()).items as any[]; return items.length > 0 && items.every((i) => i.encrypted); }, { timeout: 20_000 }).toBe(true);
  const stored = sql('select payload_json from sync_entities');
  for (const secret of ['Q1 launch research', 'Launch plan', 'Pricing']) expect(stored).not.toContain(secret);

  await home.keyboard.press('Escape');
  await expect(home.locator('.synccue')).toContainText(/Synced|Syncing/);
  expect(errors).toEqual([]);
});

test('Share space…: create a link from the Space menu, open it, import it with one click', async ({ tabla: t }) => {
  const errors: string[] = [];
  const { spaceId, home } = await seed(t);
  watchErrors(home, errors);
  await t.rpc({ type: 'SYNC_CONFIGURE_SERVER', url: base, token: TOKEN });

  const menuButton = home.getByRole('button', { name: 'Space menu' }).first();
  await menuButton.click();
  await home.getByRole('menuitem', { name: 'Share space…' }).click();
  const dialog = home.getByRole('dialog', { name: 'Share Q1 launch research' });
  await expect(dialog).toContainText('3 tabs');
  await expect(dialog.getByRole('radio', { name: '30 days' })).toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Require a passcode' })).not.toBeChecked();
  await still(home);
  await home.screenshot({ path: `${SHOTS}/share-modal-default-dark-1440.png` });
  // Phone width: controls are big enough to tap, a long toast keeps its close button on screen,
  // and the dialog (a bottom sheet here) is not covered by the toast.
  await home.setViewportSize({ width: 390, height: 844 });
  const size = async (l: import('@playwright/test').Locator) => (await l.boundingBox())!;
  for (const choice of ['7 days', '30 days', '90 days', 'Never']) expect((await size(dialog.getByRole('radio', { name: choice }))).height, choice).toBeGreaterThanOrEqual(44);
  expect((await size(dialog.getByRole('button', { name: 'Close' }))).height).toBeGreaterThanOrEqual(44);
  expect((await size(dialog.getByRole('button', { name: 'Close' }))).width).toBeGreaterThanOrEqual(44);
  await t.rpc({ type: 'UPDATE_SPACE', spaceId, patch: { description: 'x' } });
  await home.evaluate(() => chrome.runtime.sendMessage({ type: 'IMPORT_SHARE', bundle: { schemaVersion: 1, shareId: 'long', title: 'A shared space with a really very long name that cannot fit on a phone', createdAt: 1, spaces: [{ title: 't', color: 'blue', tabs: [] }] } }));
  const dismiss = home.locator('.toast').getByRole('button', { name: 'Dismiss' });
  await expect(home.locator('.toast')).toContainText('Imported');
  const x = await size(dismiss);
  expect(x.x + x.width).toBeLessThanOrEqual(390);
  expect(await home.evaluate(() => Number(getComputedStyle(document.querySelector('.smodal')!).zIndex) > Number(getComputedStyle(document.querySelector('.toast')!).zIndex))).toBe(true);
  await home.screenshot({ path: `${SHOTS}/share-modal-default-dark-390.png` });
  await home.setViewportSize({ width: 1440, height: 900 });
  // Escape closes it and focus goes back to the button that opened the menu.
  await home.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(menuButton).toBeFocused();

  await menuButton.click();
  await home.getByRole('menuitem', { name: 'Share space…' }).click();
  await dialog.getByRole('button', { name: 'Create share link' }).focus();
  await home.keyboard.press('Enter');
  // The button that was pressed is gone once the link exists: focus moves to Copy link, not to the page.
  await expect(dialog.getByRole('button', { name: 'Copy link' })).toBeFocused({ timeout: 15_000 });
  const link = (await dialog.locator('#slink').textContent({ timeout: 15_000 }))!;
  expect(link).toMatch(new RegExp(`^${base}/s/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$`));
  await home.screenshot({ path: `${SHOTS}/share-modal-created-dark-1440.png` });
  const [token, key] = [link.split('/s/')[1]!.split('#')[0]!, link.split('#k=')[1]!];

  // The server holds ciphertext only: no title, no address, no key, in the table or anywhere in the file.
  const row = sql(`select ciphertext_json from shares where token = '${token}'`);
  expect(row).toContain('"alg":"AES-256-GCM"');
  for (const secret of ['Q1 launch research', 'Launch plan', 'Pricing', key]) expect(row).not.toContain(secret);
  expect(readFileSync(dbPath).includes(key)).toBe(false);

  // The share page, in the browser that has Tabla: decrypted there, never asking the server with the key.
  const page = await t.context.newPage();
  const pageErrors: string[] = [];
  const requests: string[] = [];
  watchErrors(page, pageErrors);
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(link);
  await expect(page.locator('h1')).toHaveText('Q1 launch research');
  await expect(page.locator('.tabs .tr')).toHaveCount(3);
  await expect(page.locator('.tabs')).toContainText('Launch plan');
  expect(requests.filter((u) => u.includes(key) || u.includes('k='))).toEqual([]);
  expect(requests.every((u) => u.startsWith(base))).toBe(true);
  const response = await page.request.get(`${base}/s/${token}`);
  expect(response.headers()['cache-control']).toBe('no-transform, private');
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'");
  for (const [mode, scheme] of [['dark', 'dark'], ['light', 'light']] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await still(page);
      await page.screenshot({ path: `${SHOTS}/share-page-unlocked-${mode}-${width}.png` });
      if (width === 390) {
        // Tap targets at phone width: the theme button and each tab's link fill at least 44 px.
        for (const target of [page.locator('.top .ib'), page.locator('.tr a.tt').first()]) expect((await target.boundingBox())!.height, `${mode}`).toBeGreaterThanOrEqual(44);
        expect((await page.locator('.top .ib').boundingBox())!.width).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${mode} ${width}`).toBe(true);
    }
  }
  expect(await transformed(page)).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Keyboard: switching the theme redraws the page, and the focus stays on the theme button.
  await page.locator('.top .ib').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.top .ib')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.top .ib')).toBeFocused();

  // One click imports it as a new Space with the same tabs.
  const before = (await t.rpc({ type: 'GET_STATE' })).spaces.length;
  await page.getByRole('button', { name: 'Import into Tabla' }).click();
  await expect(page.locator('.done')).toContainText('Imported “Q1 launch research” (3 tabs)', { timeout: 15_000 });
  await page.screenshot({ path: `${SHOTS}/share-page-imported-dark-1440.png` });
  const after = await t.rpc({ type: 'GET_STATE' });
  expect(after.spaces.length).toBe(before + 1);
  const imported = after.spaces.find((s: any) => s.title === 'Q1 launch research' && s.id !== spaceId);
  expect(after.tabs.filter((x: any) => x.spaceId === imported.id).map((x: any) => x.title).sort()).toEqual(['Competitor teardown', 'Launch plan', 'Pricing experiments']);
  expect(pageErrors).toEqual([]);

  // A page on another origin cannot make Tabla import anything, even where the content script runs.
  const forged = await t.context.newPage();
  await forged.goto(`${t.site}/s/forged`);
  const result = await forged.evaluate(() => new Promise((resolve) => {
    window.addEventListener('message', (e) => { if (e.data?.type === 'TABLA_IMPORT_RESULT') resolve(e.data); });
    window.postMessage({ type: 'TABLA_IMPORT_SHARE', bundle: { schemaVersion: 1, shareId: 'x', title: 'Forged', createdAt: 1, spaces: [{ title: 'Forged', color: 'red', tabs: [{ title: 'bad', url: 'https://example.com/bad' }] }] } }, location.origin);
    setTimeout(() => resolve({ type: 'timeout' }), 4000);
  }));
  expect(result).toMatchObject({ ok: false });
  expect((await t.rpc({ type: 'GET_STATE' })).spaces.some((s: any) => s.title === 'Forged')).toBe(false);
  await forged.close();

  // The dialog links to where links are managed; the link is listed there, and revoking it turns the page off.
  await home.bringToFront();
  await dialog.getByRole('button', { name: 'Manage share links' }).click();
  await expect(home.getByRole('tab', { name: 'Sync & Sharing' })).toHaveAttribute('aria-selected', 'true');
  const shares = home.locator('section[aria-labelledby="sec-share"]');
  await expect(shares.locator('li.shr')).toContainText('Q1 launch research');
  await still(home);
  await home.screenshot({ path: `${SHOTS}/sync-settings-shares-dark-1440.png` });
  await shares.getByRole('button', { name: /Revoke the link to Q1 launch research/ }).focus();
  await home.keyboard.press('Enter');
  await expect(shares).toContainText('No active share links yet');
  // The row and its button are gone: the focus stays in the Share links section.
  expect(await shares.evaluate((section) => section.contains(document.activeElement))).toBe(true);
  await page.reload();
  await expect(page.locator('h1')).toHaveText('This link no longer works');
  await page.screenshot({ path: `${SHOTS}/share-page-revoked-dark-1440.png` });
  expect(errors).toEqual([]);
});

test('a passcode share, the missing-key and wrong-key pages, and the file fallback without Tabla', async ({ tabla: t }) => {
  const { spaceId, home } = await seed(t);
  await t.rpc({ type: 'SYNC_CONFIGURE_SERVER', url: base, token: TOKEN });
  const made = await t.rpc({ type: 'CREATE_SHARE', spaceId, expiresInDays: 7, passcode: 'open sesame' });

  // A browser without Tabla.
  const plain = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    const ctx = await plain.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    watchErrors(page, errors);
    await page.goto(made.link);
    await expect(page.locator('h1')).toHaveText('This space needs a passcode');
    await still(page);
    await page.screenshot({ path: `${SHOTS}/share-page-locked-dark-1440.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${SHOTS}/share-page-locked-dark-390.png` });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByLabel('Passcode').fill('not it');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText('That passcode is not right');
    // The message is in the same danger colour as the field's border, and the button is as tall as the field.
    const colours = await page.evaluate(() => [getComputedStyle(document.querySelector('p.err')!).color, getComputedStyle(document.querySelector('.inp.bad')!).borderTopColor, getComputedStyle(document.querySelector('.gate > p')!).color]);
    expect(colours[0]).toBe(colours[1]);
    expect(colours[0]).not.toBe(colours[2]);
    expect((await page.getByRole('button', { name: 'Unlock' }).boundingBox())!.height).toBe((await page.locator('.gate .inp').boundingBox())!.height);
    await page.screenshot({ path: `${SHOTS}/share-page-wrong-dark-1440.png` });
    await page.getByLabel('Passcode').fill('open sesame');
    await page.keyboard.press('Enter');
    await expect(page.locator('h1')).toHaveText('Q1 launch research');
    // The form that had the focus is gone: focus moves to the Space's heading, not to the page.
    await expect(page.locator('h1')).toBeFocused();
    // No extension here: the page offers the file instead.
    await expect(page.getByRole('button', { name: 'Import into Tabla' })).toHaveCount(0);
    await expect(page.locator('.actions .hint')).toContainText('Tabla is not installed in this browser');
    // The page does not redraw itself while waiting for an extension that is not there: focus stays put.
    await page.getByRole('button', { name: 'Download .tabla-share.json' }).focus();
    await page.waitForTimeout(900);
    await expect(page.getByRole('button', { name: 'Download .tabla-share.json' })).toBeFocused();
    await page.screenshot({ path: `${SHOTS}/share-page-noext-dark-1440.png` });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download .tabla-share.json' }).click();
    const file = join(work, 'shared.tabla-share.json');
    await (await download).saveAs(file);
    expect((await download).suggestedFilename()).toBe('Q1-launch-research.tabla-share.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ schemaVersion: 1, title: 'Q1 launch research' });

    // The link without its key, and with a wrong one.
    await page.goto(`${made.link.split('#')[0]}`);
    await expect(page.locator('h1')).toHaveText('This link is missing its key');
    await page.screenshot({ path: `${SHOTS}/share-page-missingkey-dark-1440.png` });
    const open = await t.rpc({ type: 'CREATE_SHARE', spaceId, expiresInDays: 7 });
    await page.goto(`${open.link.split('#')[0]}#k=${'A'.repeat(43)}`);
    await page.reload();
    await expect(page.locator('h1')).toHaveText('This link could not be opened');
    // Every try counts, right or wrong: two were used above, three more use up this address's five, and the next is told to wait.
    await page.goto(made.link);
    for (let i = 0; i < 3; i++) { await page.getByLabel('Passcode').fill(`guess ${i}`); await page.keyboard.press('Enter'); await expect(page.getByRole('alert')).toBeVisible(); }
    await page.getByLabel('Passcode').fill('one too many');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText(/Too many tries\. Try again in \d+:\d\d\./);
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeDisabled();
    await page.screenshot({ path: `${SHOTS}/share-page-ratelimited-dark-1440.png` });
    expect(errors.filter((e) => !/403|429|Failed to load resource/.test(e))).toEqual([]);

    // Back in Tabla: Settings → Backups and import → Import shared Space… with the downloaded file.
    await home.getByRole('button', { name: 'Settings', exact: true }).click();
    await home.getByRole('tab', { name: 'Backups and import' }).click();
    await still(home);
    await home.screenshot({ path: `${SHOTS}/backups-import-share-dark-1440.png` });
    const chooser = home.waitForEvent('filechooser');
    await home.getByRole('button', { name: 'Import shared Space…' }).click();
    await (await chooser).setFiles(file);
    await expect(home.locator('.toast')).toContainText('Imported “Q1 launch research” (3 tabs)');
    const st = await t.rpc({ type: 'GET_STATE' });
    expect(st.spaces.filter((s: any) => s.title === 'Q1 launch research')).toHaveLength(2);
    // A file that is not a share changes nothing and says so.
    const bad = join(work, 'not-a-share.json');
    writeFileSync(bad, JSON.stringify({ app: 'tabla', spaces: [] }));
    const chooser2 = home.waitForEvent('filechooser');
    await home.getByRole('button', { name: 'Import shared Space…' }).click();
    await (await chooser2).setFiles(bad);
    await expect(home.getByRole('alert')).toContainText('Nothing was changed');
    expect((await t.rpc({ type: 'GET_STATE' })).spaces.length).toBe(st.spaces.length);
  } finally { await plain.close(); }
});
