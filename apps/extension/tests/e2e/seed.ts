import { demoSpaces, tablaBuildTabs } from '../../../../tests/fixtures/synthetic-ui-data';
import { nameWindow, openWindow, type Tabla } from './fixtures';

/** A Workona-shaped export built from the synthetic demo data (never from real browsing). */
export function demoExport() {
  const groups = new Map<string, typeof demoSpaces>();
  for (const s of demoSpaces.filter((x) => !x.open)) groups.set(s.group ?? 'Projects', [...(groups.get(s.group ?? 'Projects') ?? []), s]);
  return {
    Workspaces: [...groups].map(([title, spaces]) => ({ title, workspaces: spaces.map((s) => ({ title: s.name, color: s.color, tabs: s.tabs.map((t) => ({ title: t.title, url: t.url })), resources: [], notes: [], tasks: [] })) })),
    'Archived Workspaces': [{ title: 'Old launch notes', tabs: [{ title: 'Launch retro', url: 'https://docs.example.com/retro' }], resources: [], notes: [], tasks: [] }],
  };
}

/**
 * The populated demo: saved Spaces from the synthetic data, and a live "Tabla build" window whose
 * pages are served by the local test server. Returns the live window id and its Space id.
 */
export async function seedDemo(t: Tabla): Promise<{ windowId: number; spaceId: string }> {
  await t.rpc({ type: 'DISMISS_FIRST_RUN' });
  await t.rpc({ type: 'IMPORT_WORKONA', rawJson: JSON.stringify(demoExport()), options: { includeEmptyArchived: true, importLegacyResourcesAsTabs: false } });
  const s = await t.rpc<any>({ type: 'GET_STATE' });
  const kinds = new Map(demoSpaces.map((d) => [d.name, d.kind]));
  for (const sp of s.spaces) { const kind = kinds.get(sp.title); if (kind && kind !== 'unclassified') await t.rpc({ type: 'UPDATE_SPACE', spaceId: sp.id, patch: { spaceKind: kind } }); }
  const windowId = await openWindow(t, tablaBuildTabs.map((tab, i) => `${t.site}/${encodeURIComponent(tab.title)}?n=${i === 5 ? 4 : i}`));
  const spaceId = await nameWindow(t, windowId, 'Tabla build');
  await t.rpc({ type: 'UPDATE_SPACE', spaceId, patch: { color: 'green', spaceKind: 'work' } });
  return { windowId, spaceId };
}

/** The Tabla page that belongs to a given window. */
export async function homeOf(t: Tabla, windowId: number) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    for (const page of t.context.pages().filter((p) => p.url().includes('/home.html'))) {
      const id = await page.evaluate(async () => (await chrome.windows.getCurrent()).id).catch(() => undefined);
      if (id === windowId) { await page.waitForSelector('.app[data-ready="true"]'); return page; }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`no Tabla tab in window ${windowId}`);
}
