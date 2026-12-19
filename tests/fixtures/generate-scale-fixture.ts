// Deterministic Workona-shaped export at the owner's real-world scale, built only from synthetic
// hosts and titles: 608 Spaces (276 active in 20 sections + 332 archived, 158 of them empty),
// 6,729 tabs (5,209 active), 607 resource sections holding 622 items = 7,351 links.

export const SCALE = { groups: 20, activeSpaces: 276, archivedSpaces: 332, emptyArchived: 158, activeTabs: 5209, totalTabs: 6729, resourceSections: 607, resourceItems: 622, maxTabsInSpace: 78, maxResourcesInSpace: 347 } as const;

const HOSTS = ['example.com', 'docs.example.com', 'code.example.com', 'example.org', 'news.example.org', 'example.net', 'papers.example.org', 'tracker.example.com', 'blog.example.com', 'wiki.example.org'];
const COLORS = ['red', 'purple', 'orange', 'green', 'magenta', 'teal', 'blue'];
const WORDS = ['queue', 'ledger', 'harbor', 'signal', 'atlas', 'orchard', 'beacon', 'canvas', 'delta', 'ember', 'fjord', 'garnet', 'helix', 'ivory', 'juniper', 'kestrel'];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Splits `total` into `parts` positive-ish integers, deterministically, each at most `max`. */
function split(total: number, parts: number, max: number, min: number, rand: () => number): number[] {
  const out = new Array<number>(parts).fill(min);
  let left = total - parts * min;
  out[0] = Math.min(max, out[0]! + left);
  left -= out[0]! - min;
  let i = 1;
  while (left > 0) {
    const room = max - out[i % parts]!;
    const add = Math.min(left, room, 1 + Math.floor(rand() * 40));
    out[i % parts]! += add;
    left -= add;
    i += 1;
  }
  return out;
}

export function generateScaleFixture() {
  const rand = rng(20261219);
  let n = 0;
  const link = (spaceNo: number) => {
    n += 1;
    // Every 9th link repeats an address in its Space so duplicate cleanup has work to do.
    const dup = n % 9 === 0;
    const host = HOSTS[(dup ? n - 1 : n) % HOSTS.length]!;
    const k = dup ? n - 1 : n;
    return { title: `${WORDS[k % WORDS.length]} ${WORDS[(k * 7) % WORDS.length]} ${k}`, url: `https://${host}/s${spaceNo}/page-${k}` };
  };
  const links = (count: number, spaceNo: number) => Array.from({ length: count }, () => link(spaceNo));

  // 20 sections of 2..73 Spaces, 276 in total.
  const perGroup = split(SCALE.activeSpaces, SCALE.groups, 73, 2, rand);
  const activeTabCounts = split(SCALE.activeTabs, SCALE.activeSpaces, SCALE.maxTabsInSpace, 1, rand);
  const archivedWithTabs = SCALE.archivedSpaces - SCALE.emptyArchived;
  const archivedTabCounts = split(SCALE.totalTabs - SCALE.activeTabs, archivedWithTabs, SCALE.maxTabsInSpace, 1, rand);

  // 607 of the 608 Spaces carry one resource section; one Space holds 347 items, 275 hold one each.
  let spaceNo = 0;
  const resources = () => {
    spaceNo += 1;
    if (spaceNo === 608) return [];
    const count = spaceNo === 1 ? SCALE.maxResourcesInSpace : spaceNo <= 276 ? 1 : 0;
    return [{ title: 'Resources', resources: links(count, spaceNo) }];
  };

  let a = 0;
  const Workspaces = perGroup.map((size, g) => ({
    title: `Section ${g + 1}`,
    workspaces: Array.from({ length: size }, () => {
      const idx = a++;
      const res = resources();
      return { title: `Space ${idx + 1} ${WORDS[idx % WORDS.length]}`, color: COLORS[idx % COLORS.length]!, tabs: links(activeTabCounts[idx]!, spaceNo), resources: res, notes: [], tasks: [] };
    }),
  }));
  const Archived = Array.from({ length: SCALE.archivedSpaces }, (_, i) => {
    const res = resources();
    const tabs = i < archivedWithTabs ? links(archivedTabCounts[i]!, spaceNo) : [];
    return { title: `Archived ${i + 1}`, tabs, resources: res, notes: [], tasks: [] };
  });
  return {
    User: { id: 'TESTUSERID000000000000000001', firstName: 'Test', lastName: 'User', email: 'test.user@example.com', domain: 'example.com' },
    Workspaces,
    'Archived Workspaces': Archived,
    'My Tasks': { Today: [], Soon: [] },
  };
}
