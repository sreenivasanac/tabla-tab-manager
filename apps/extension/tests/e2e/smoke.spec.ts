import { expect, state, test } from './fixtures';

test('fresh install opens one unpinned Tabla tab with the offer to adopt, and nothing is pinned', async ({ tabla }) => {
  const home = await tabla.home();
  await expect(home.getByRole('heading', { name: 'Welcome to Tabla' })).toBeVisible();
  const tabs = await tabla.sw(async () => (await chrome.tabs.query({})).map((t) => ({ url: t.url, pinned: t.pinned })));
  expect(tabs.filter((t) => t.pinned)).toHaveLength(0);
  expect(tabs.filter((t) => t.url?.includes('/home.html'))).toHaveLength(1);
  const s = await state(tabla);
  expect(s.runtime.firstRunOffer.dismissed).toBe(false);
  expect(s.spaces).toHaveLength(0);
});
