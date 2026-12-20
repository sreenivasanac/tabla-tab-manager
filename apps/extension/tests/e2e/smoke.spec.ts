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

test('the manifest exposes nothing to web pages, and site icons still load inside Tabla', async ({ tabla }) => {
  const manifest = await tabla.sw(() => chrome.runtime.getManifest());
  expect((manifest as { web_accessible_resources?: unknown }).web_accessible_resources).toBeUndefined();
  // One content script, on the share pages of the built-in server and nowhere else: it lets a share page hand a decrypted share to Tabla.
  expect(manifest.content_scripts).toEqual([{ js: ['content-scripts/share-bridge.js'], matches: ['https://tabla.pragnyalabs.com/s/*'], run_at: 'document_idle' }]);
  const home = await tabla.home();
  const size = await home.evaluate(async (pageUrl) => {
    const img = new Image();
    img.src = `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(pageUrl)}&size=32`;
    await img.decode();
    return img.naturalWidth;
  }, `${tabla.site}/any`);
  expect(size).toBeGreaterThan(0);
  // A web page cannot load it.
  const web = await tabla.context.newPage();
  await web.goto(`${tabla.site}/probe`);
  const leaked = await web.evaluate((src) => new Promise<boolean>((resolve) => { const img = new Image(); img.onload = () => resolve(true); img.onerror = () => resolve(false); img.src = src; }), `chrome-extension://${tabla.extId}/_favicon/?pageUrl=${encodeURIComponent(tabla.site)}&size=32`);
  expect(leaked).toBe(false);
});
