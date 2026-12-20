// The one source of demo text for mockups, screenshots and E2E seeding. Everything here is made up:
// no title, URL, Space name or email comes from anyone's real browsing.

/** `default` is a Space nobody has typed yet: it is Work, shown muted. */
export type DemoKind = 'work' | 'knowledge' | 'default';
export interface DemoTab { title: string; url: string; pinned?: boolean }
export interface DemoSpace { name: string; color: string; kind: DemoKind; open?: boolean; group?: string; tabs: DemoTab[] }

const t = (title: string, url: string, pinned = false): DemoTab => ({ title, url, pinned });

export const tablaBuildTabs: DemoTab[] = [
  t('TAB-142 Vault restore keeps tab group ids', 'https://tracker.example.com/TAB-142', true),
  t('chrome.tabs reference', 'https://developer.example.com/docs/extensions/reference/api/tabs'),
  t('chrome.sidePanel reference', 'https://developer.example.com/docs/extensions/reference/api/sidePanel'),
  t('IndexedDB API guide', 'https://docs.example.org/web/api/indexeddb'),
  t('Web Locks API guide', 'https://docs.example.org/web/api/web-locks'),
  t('Web Locks API guide', 'https://docs.example.org/web/api/web-locks'),
  t('Pull request #12: switch engine fence', 'https://code.example.com/tabla/pull/12'),
  t('minisearch: tiny full-text search', 'https://code.example.com/minisearch'),
  t('Virtualized lists, a practical guide', 'https://blog.example.com/virtualized-lists'),
  t('Focus music: rain and piano, 3 hours', 'https://video.example.com/watch?v=rain-piano'),
  t('ULID specification', 'https://code.example.com/ulid/spec'),
  t('chrome.offscreen reference', 'https://developer.example.com/docs/extensions/reference/api/offscreen'),
  t('Exporting workspace data (help article)', 'https://help.example.com/articles/export'),
  t('Hybrid logical clocks (paper, PDF)', 'https://papers.example.org/hlc.pdf'),
  t('Schema validation with zod', 'https://docs.example.net/zod'),
];

const filler = (name: string, count: number, host: string): DemoTab[] =>
  Array.from({ length: count }, (_, i) => t(`${name}: note ${i + 1}`, `https://${host}/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}/${i + 1}`));

export const demoSpaces: DemoSpace[] = [
  { name: 'Tabla build', color: 'green', kind: 'work', open: true, tabs: tablaBuildTabs },
  { name: 'Q1 hiring', color: 'purple', kind: 'work', tabs: [
    t('Senior backend engineer pipeline', 'https://jobs.example.com/pipeline/backend'),
    t('Interview loop scorecard template', 'https://notes.example.com/scorecard'),
    t('Candidate packet: R. Okafor', 'https://docs.example.com/packets/okafor'),
    t('Compensation bands 2027 (draft)', 'https://docs.example.com/comp-bands-2027'),
    t('Take-home brief: rate limiter', 'https://code.example.com/hiring/rate-limiter'),
    t('Calendar: onsite schedule', 'https://cal.example.com/onsite'),
    t('Referral tracker', 'https://sheets.example.com/referrals'),
    t('Offer letter template', 'https://docs.example.com/offer-template'),
  ] },
  { name: 'Thesis chapter 4', color: 'orange', kind: 'knowledge', tabs: filler('Thesis chapter 4', 22, 'papers.example.org') },
  { name: 'Infra on-call', color: 'red', kind: 'work', tabs: filler('Infra on-call', 11, 'status.example.com') },
  { name: 'Reading list: CRDTs', color: 'blue', kind: 'knowledge', tabs: filler('Reading list CRDTs', 31, 'papers.example.org') },
  { name: 'Design reviews', color: 'magenta', kind: 'work', tabs: filler('Design reviews', 6, 'design.example.com') },
  { name: 'Vendor evaluation', color: 'teal', kind: 'default', tabs: filler('Vendor evaluation', 17, 'compare.example.com') },
  { name: 'Papers to cite', color: 'blue', kind: 'knowledge', group: 'Research', tabs: filler('Papers to cite', 48, 'papers.example.org') },
  { name: 'Rust async patterns', color: 'orange', kind: 'knowledge', group: 'Research', tabs: filler('Rust async patterns', 19, 'blog.example.com') },
  { name: 'Local-first sync notes', color: 'purple', kind: 'knowledge', group: 'Research', tabs: filler('Local-first sync notes', 12, 'wiki.example.org') },
  { name: 'Kyoto trip in April', color: 'teal', kind: 'default', group: 'Personal', tabs: [] },
];

export const longTextTabs: DemoTab[] = [
  t('An extremely long research article title that keeps going: towards conflict-free replicated tab sessions across devices with hybrid logical clocks, tombstones that never resurrect, and a write-ahead log that survives an OS shutdown in the middle of a 30 second burst, with appendix C and errata', 'https://papers.example.org/long'),
  t('https://wiki.example.org/spaces/ENG/pages/88123/Runbook?utm_source=chat&ref=aGVsbG8td29ybGQ', 'https://wiki.example.org/spaces/ENG/pages/88123/Runbook?utm_source=chat&ref=aGVsbG8td29ybGQ'),
  t('京都・奈良の旅行計画 4月 🌸 宿泊とレストラン', 'https://travel.example.net/kyoto'),
  t('Local notes', 'file:///Users/test/Desktop/notes.pdf'),
  t('Shortcuts', 'chrome://extensions/shortcuts'),
];

export const demoUser = { name: 'Alex Rivera', initials: 'AR' };

/** Hosts and emails that may appear in tracked files; the privacy test fails on anything else. */
export const SYNTHETIC_HOST_SUFFIXES = ['example.com', 'example.org', 'example.net', 'localhost', 'workona.com'];
