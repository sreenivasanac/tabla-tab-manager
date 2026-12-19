import { expect, nameWindow, openWindow, pagesOf, state, stopWorker, test, type Tabla } from './fixtures';
import { homeOf } from './seed';

const urls = (t: Tabla, prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${t.site}/${prefix}/${i}`);
const savedTabs = async (t: Tabla, spaceId: string) => ((await state(t)).tabs as any[]).filter((x) => x.spaceId === spaceId && x.state === 0).sort((a, b) => a.order - b.order).map((x) => x.url);
const windowTabs = (t: Tabla, windowId: number) => t.sw(async (id: number) => (await chrome.tabs.query({ windowId: id })).map((x) => ({ id: x.id, url: x.pendingUrl || x.url, pinned: x.pinned, index: x.index, groupId: x.groupId })), windowId);

test('first run: adopt a window, the Home Tab is pinned and shows the Space badge; Dismiss, then the toolbar button reopens Tabla', async ({ tabla }) => {
  const first = await tabla.home(); // the first-run tab, unpinned, in the window that was open at install
  const win = await first.evaluate(async () => (await chrome.windows.getCurrent()).id!);
  expect((await windowTabs(tabla, win)).filter((x) => x.pinned)).toHaveLength(0);
  // Give that pre-existing window some pages, as a real browser would have had.
  const blank = tabla.context.pages().find((p) => p.url() === 'about:blank')!;
  await blank.goto(`${tabla.site}/adopt/0`);
  await tabla.sw(async (a: { win: number; urls: string[] }) => { for (const url of a.urls) await chrome.tabs.create({ windowId: a.win, url, active: false }); }, { win, urls: [`${tabla.site}/adopt/1`, `${tabla.site}/adopt/2`] });
  await new Promise((r) => setTimeout(r, 2500));
  expect((await state(tabla)).spaces).toHaveLength(0); // nothing is tracked or saved before adoption
  await first.reload();
  await first.waitForSelector('.app[data-ready="true"]');
  await expect(first.getByText('Windows already open')).toBeVisible();
  await expect(first.getByRole('button', { name: 'Adopt as space' })).toHaveCount(1);
  await first.getByRole('button', { name: 'Adopt as space' }).click();
  await expect.poll(async () => (await state(tabla)).spaces.length).toBe(1);
  await expect.poll(async () => (await windowTabs(tabla, win))[0]).toMatchObject({ pinned: true, index: 0 });
  expect((await windowTabs(tabla, win))[0]!.url).toContain('/home.html');
  await expect.poll(async () => (await savedTabs(tabla, (await state(tabla)).spaces[0].id)).length).toBe(3);
  await expect(first.locator('#favicon')).toHaveAttribute('data-letter', 'L'); // "localhost + 2"
  expect(await first.locator('#favicon').getAttribute('href')).toMatch(/^data:image\/png/);

  // Undo the adoption: the window is left alone again. Dismiss, close Tabla's tab, press the toolbar button.
  const journal = await tabla.rpc<any[]>({ type: 'LIST_UNDO_JOURNAL' });
  await tabla.rpc({ type: 'UNDO_BATCH', batchId: journal.find((j) => j.label.startsWith('Adopt')).batchId });
  await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
  expect((await state(tabla)).runtime.bindings[win]).toBeUndefined();
  expect(await pagesOf(tabla, win)).toHaveLength(3);
  await first.close();
  expect((await windowTabs(tabla, win)).some((x) => x.url!.includes('/home.html'))).toBe(false);
  await tabla.sw(async (id: number) => { const [tab] = await chrome.tabs.query({ windowId: id, active: true }); (chrome.action.onClicked as any).dispatch(tab); }, win);
  await expect.poll(async () => (await windowTabs(tabla, win)).some((x) => x.url!.includes('/home.html'))).toBe(true);
});

for (const mode of ['vault', 'close'] as const) {
  test(`switching between two 40-tab Spaces in ${mode} mode loses no tab`, async ({ tabla }) => {
    await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
    await tabla.rpc({ type: 'UPDATE_SETTINGS', patch: { switchMode: mode, lazyThreshold: 60 } });
    const winA = await openWindow(tabla, urls(tabla, 'a', 40));
    const a = await nameWindow(tabla, winA, 'Forty A');
    // A tab group and a pinned tab in A.
    const gid = await tabla.sw(async (id: number) => {
      const tabs = (await chrome.tabs.query({ windowId: id })).filter((x) => !x.url!.startsWith('chrome-extension://'));
      await chrome.tabs.update(tabs[0]!.id!, { pinned: true });
      const g = await chrome.tabs.group({ tabIds: [tabs[5]!.id!, tabs[6]!.id!, tabs[7]!.id!] });
      await chrome.tabGroups.update(g, { title: 'Docs', color: 'blue' });
      return g;
    }, winA);
    expect(gid).toBeGreaterThan(0);
    const winB = await openWindow(tabla, urls(tabla, 'b', 40));
    const b = await nameWindow(tabla, winB, 'Forty B');
    await expect.poll(async () => (await savedTabs(tabla, b)).length, { timeout: 20_000 }).toBe(40);
    await expect.poll(async () => ((await state(tabla)).tabGroups as any[]).filter((g) => g.spaceId === a).map((g) => g.title)).toEqual(['Docs']);
    await tabla.rpc({ type: 'CLOSE_SPACE', spaceId: b });
    await expect.poll(async () => (await state(tabla)).runtime.bindings[winB]).toBeUndefined();

    const t0 = Date.now();
    await tabla.rpc({ type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: b });
    const toB = Date.now() - t0;
    expect((await pagesOf(tabla, winA)).filter((x) => x.includes('/b/')).length).toBe(40);
    const t1 = Date.now();
    await tabla.rpc({ type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: a });
    const toA = Date.now() - t1;
    console.log(`BENCH switch ${mode}: 40 tabs -> 40 tabs in ${toB} ms, back in ${toA} ms (both include the 400 ms settle)`);

    await expect.poll(async () => (await savedTabs(tabla, a)).length).toBe(40);
    expect(await savedTabs(tabla, b)).toHaveLength(40);
    const back = await windowTabs(tabla, winA);
    expect(back.filter((x) => x.url!.includes('/a/'))).toHaveLength(40);
    expect(back.filter((x) => x.pinned).map((x) => x.url!.replace(tabla.site, ''))).toEqual([expect.stringContaining('/home.html'), '/a/0']);
    // The tab group came back with its title, colour and the same three tabs, under its stable id.
    const groups = await tabla.sw(async (id: number) => Promise.all((await chrome.tabGroups.query({ windowId: id })).map(async (g) => ({ title: g.title, color: g.color, n: (await chrome.tabs.query({ groupId: g.id })).length }))), winA);
    expect(groups).toEqual([{ title: 'Docs', color: 'blue', n: 3 }]);
    expect(((await state(tabla)).tabGroups as any[]).filter((g) => g.spaceId === a && g.state === 0)).toHaveLength(1);

    if (mode === 'vault') {
      // Closing the Vault window (as from the Dock) loses nothing.
      const vaultId = (await state(tabla)).runtime.vault.windowId;
      expect(vaultId).not.toBeNull();
      await tabla.sw((id: number) => chrome.windows.remove(id), vaultId);
      await expect.poll(async () => (await state(tabla)).runtime.vault.windowId).toBeNull();
      expect(await savedTabs(tabla, b)).toHaveLength(40);
      await tabla.rpc({ type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: b });
      expect((await pagesOf(tabla, winA)).filter((x) => x.includes('/b/')).length).toBe(40);
      expect(await savedTabs(tabla, a)).toHaveLength(40);
    }
  });
}

test('a plain new window is tracked as Unsaved, and switching from it opens the target in a new window', async ({ tabla }) => {
  await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
  const winA = await openWindow(tabla, urls(tabla, 'named', 3));
  const a = await nameWindow(tabla, winA, 'Named');
  await tabla.rpc({ type: 'CLOSE_SPACE', spaceId: a });
  const plain = await openWindow(tabla, urls(tabla, 'news', 2));
  await expect.poll(async () => (await state(tabla)).runtime.bindings[plain]?.spaceId, { timeout: 15_000 }).toBeTruthy();
  const s = await state(tabla);
  const temp = (s.spaces as any[]).find((x) => x.id === s.runtime.bindings[plain].spaceId);
  expect(temp).toMatchObject({ isTemporary: true, title: 'localhost + 1' });
  const home = await homeOf(tabla, plain);
  await expect(home.locator('.titlerow h1')).toHaveText('Unsaved');
  await expect(home.locator('.row.live .nm')).toHaveCSS('font-style', 'italic');
  const before = await windowTabs(tabla, plain);

  const res = await tabla.rpc<{ windowId: number }>({ type: 'SWITCH_SPACE', windowId: plain, targetSpaceId: a });
  expect(res.windowId).not.toBe(plain);
  expect(await windowTabs(tabla, plain)).toEqual(before);
  expect((await pagesOf(tabla, res.windowId)).filter((x) => x.includes('/named/')).length).toBe(3);

  // Name it from the header: click, type, Enter.
  await home.bringToFront();
  await home.locator('.titlerow h1').click();
  await home.locator('.titlerow input').fill('Morning news');
  await home.locator('.titlerow input').press('Enter');
  await expect(home.locator('.titlerow h1')).toHaveText('Morning news');
  expect(((await state(tabla)).spaces as any[]).find((x) => x.id === temp.id)).toMatchObject({ isTemporary: false, title: 'Morning news' });
  await expect(home.locator('#favicon')).toHaveAttribute('data-letter', 'M');

  // Closing a different unnamed window files it under Unsaved; the Home Tab shows it without a reload.
  const other = await openWindow(tabla, urls(tabla, 'shop', 2));
  await expect.poll(async () => (await state(tabla)).runtime.bindings[other]?.spaceId, { timeout: 15_000 }).toBeTruthy();
  await tabla.sw((id: number) => chrome.windows.remove(id), other);
  await expect(home.getByRole('button', { name: 'Unsaved', exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(home.locator('.row.unsaved')).toHaveCount(1);
});

// chrome.runtime.reload() unloads a command-line extension for good under Playwright, so B2 is driven by
// what actually defines it for the engine: session storage is empty and no onStartup arrives.
test('B2: a worker restart with cleared session storage keeps bindings and the Vault, with no duplicate tabs and no wait', async ({ tabla }) => {
  await tabla.rpc({ type: 'DISMISS_FIRST_RUN' });
  const winA = await openWindow(tabla, urls(tabla, 'a', 5));
  const a = await nameWindow(tabla, winA, 'A');
  const winB = await openWindow(tabla, urls(tabla, 'b', 4));
  const b = await nameWindow(tabla, winB, 'B');
  await expect.poll(async () => (await savedTabs(tabla, b)).length).toBe(4);
  await tabla.rpc({ type: 'CLOSE_SPACE', spaceId: b });
  await tabla.rpc({ type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: b }); // A goes to the Vault
  const listTabs = () => chrome.tabs.query({}).then((all) => all.map((x) => x.id!).sort());
  const before = await tabla.sw(listTabs);
  await tabla.sw(() => chrome.storage.session.clear());
  await stopWorker(tabla);
  const page = await tabla.home();
  const t0 = Date.now();
  const s = await page.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).data);
  expect(Date.now() - t0).toBeLessThan(3000); // no 4-10 s quiet period
  expect(s.runtime.restoring).toBe(false);
  expect(s.runtime.bindings[winA]?.spaceId).toBe(b);
  expect(s.runtime.vault.spaces[a]?.tabCount).toBe(5);
  expect(await page.evaluate(listTabs)).toEqual(before); // same tabs, same ids: nothing duplicated or closed
  expect((s.tabs as any[]).filter((x) => x.state === 0)).toHaveLength(9);
  await tabla.rpc({ type: 'SWITCH_SPACE', windowId: winA, targetSpaceId: a });
  expect((await pagesOf(tabla, winA)).filter((x) => x.includes('/a/'))).toHaveLength(5);
});
