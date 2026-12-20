import { SHARE_LINK_HOSTS } from './constants';

// URL helpers shared by re-binding, duplicate cleanup, import, restore and search.
//   strictUrlKey — "the same address": used to re-bind windows and to merge.
//   looseUrlKey  — "the same page": used for duplicate badges, hints and frecency.
//   isRestorableUrl — the one allowlist every path that opens a tab must pass.

/** Sites that route in the fragment, where `#...` is part of the page identity. */
export const HASH_ROUTED_HOSTS = new Set(['mail.google.com', 'web.whatsapp.com', 'app.slack.com', 'mega.nz']);

const TRACKING_PARAMS = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|yclid|twclid)$/i;
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

function tryParse(raw: string): URL | null {
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

function keepsFragment(u: URL): boolean {
  if (!u.hash || u.hash === '#') return false;
  return HASH_ROUTED_HOSTS.has(u.hostname.toLowerCase()) || u.hash.startsWith('#/') || u.hash.startsWith('#!');
}

function trimPath(pathname: string): string {
  // All trailing slashes go, so applying the key twice changes nothing ("/a//" and "/a" agree).
  return pathname.replace(/\/+$/, '');
}

export function strictUrlKey(raw: string): string {
  const u = tryParse(raw);
  if (!u) return raw.trim();
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    // Non-web schemes: keep as written, minus a trailing slash and any fragment.
    const noHash = u.href.split('#')[0]!;
    return noHash.length > u.protocol.length + 3 ? noHash.replace(/\/+$/, '') : noHash;
  }
  const auth = u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
  const port = u.port && u.port !== DEFAULT_PORTS[u.protocol] ? `:${u.port}` : '';
  return `${u.protocol}//${auth}${u.hostname.toLowerCase()}${port}${trimPath(u.pathname)}${u.search}${keepsFragment(u) ? u.hash : ''}`;
}

export function looseUrlKey(raw: string): string {
  const u = tryParse(raw);
  if (!u) return raw.trim().toLowerCase();
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return strictUrlKey(raw);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const port = u.port && u.port !== DEFAULT_PORTS[u.protocol] ? `:${u.port}` : '';
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k));
  params.sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));
  const query = params.length ? `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}` : '';
  return `${host}${port}${trimPath(u.pathname)}${query}${keepsFragment(u) ? u.hash : ''}`;
}

// One list for every caller: the built-in host plus the person's own server. Callers do not pass
// hosts themselves, so a new place that saves or sends an address cannot forget the custom one.
let shareLinkHosts: readonly string[] = SHARE_LINK_HOSTS;

/** The host of a share server address (`tabla.example.com`), or undefined when it is not an address. */
export function shareHostOf(serverUrl: string): string | undefined {
  const u = tryParse(serverUrl);
  return u && (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname ? u.hostname.toLowerCase() : undefined;
}

/** Sets the hosts whose `/s/...#key` links lose their key, on top of the built-in ones. Returns the hosts that are new. */
export function setShareLinkHosts(extra: readonly string[]): string[] {
  const before = new Set(shareLinkHosts);
  shareLinkHosts = [...new Set([...SHARE_LINK_HOSTS, ...extra.map((h) => h.trim().toLowerCase()).filter(Boolean)])];
  return shareLinkHosts.filter((h) => !before.has(h));
}
export function getShareLinkHosts(): readonly string[] { return shareLinkHosts; }

/**
 * A Tabla share link carries its decryption key after `#`. The key must never reach storage,
 * snapshots or backups, so it is cut off before an address (or a title that repeats it) is saved.
 */
export function redactShareKey(raw: string, hosts: readonly string[] = shareLinkHosts): string {
  if (!raw.includes('#')) return raw;
  let out = raw;
  // Found anywhere in the text, with or without a scheme: a tab title is often "host/s/id#k=..."
  // or a label followed by the link.
  for (const host of hosts) {
    // The host must start where a host can start: "evil-tabla.example" or "x.tabla.example" is another site.
    const link = new RegExp(`(?<![a-z0-9.-])((?:https?:\\/\\/)?${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?::\\d+)?\\/s\\/[^\\s#]*)#\\S*`, 'gi');
    out = out.replace(link, '$1');
  }
  return out;
}

/** True when the text still carries a Tabla share key: the check every outgoing payload must pass. */
export function hasShareKey(raw: string, hosts: readonly string[] = shareLinkHosts): boolean {
  return redactShareKey(raw, hosts) !== raw;
}

/** chrome:// pages that are plain UI and safe to reopen. Everything else under chrome:// is refused. */
const SAFE_CHROME_HOSTS = new Set([
  'newtab', 'extensions', 'history', 'settings', 'bookmarks', 'downloads', 'flags', 'version', 'about',
  'password-manager', 'whats-new', 'apps', 'management', 'policy', 'accessibility', 'print',
]);

export const NEW_TAB_URLS = new Set(['chrome://newtab', 'chrome://new-tab-page', 'chrome://new-tab-page-third-party', 'about:newtab', 'edge://newtab', 'about:blank', '']);

export function isNewTabUrl(raw: string | undefined): boolean {
  if (!raw) return true;
  const base = raw.split(/[?#]/)[0]!.replace(/\/$/, '');
  return NEW_TAB_URLS.has(base);
}

/** Rewrites the internal new-tab URL Chrome reports to the one it accepts in tabs.create. */
export function normalizeRestorableUrl(raw: string): string {
  return /^chrome:\/\/new-tab-page/.test(raw) ? 'chrome://newtab/' : raw;
}

export interface RestorableOptions {
  /** `chrome-extension://<id>` of this extension; pages of other extensions are refused. */
  extensionOrigin?: string;
}

export function isRestorableUrl(raw: unknown, opts: RestorableOptions = {}): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return false;
  const url = normalizeRestorableUrl(raw.trim());
  if (url === 'about:blank') return true;
  const u = tryParse(url);
  if (!u) return false;
  switch (u.protocol) {
    case 'http:':
    case 'https:':
      return u.hostname.length > 0;
    case 'file:':
      return true;
    case 'chrome:':
      return SAFE_CHROME_HOSTS.has(u.hostname.toLowerCase());
    case 'chrome-extension:':
      return !!opts.extensionOrigin && url.startsWith(`${opts.extensionOrigin}/`);
    default:
      return false; // javascript:, data:, blob:, view-source:, and anything unknown
  }
}

/** A page a person chose to open: not a new tab, not an internal browser or extension page. */
export function isRealWebsite(raw: string | undefined): boolean {
  if (!raw || isNewTabUrl(raw)) return false;
  const u = tryParse(raw);
  return !!u && (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:');
}

export function domainOf(raw: string): string {
  const u = tryParse(raw);
  if (!u) return raw;
  if (u.protocol === 'file:') return 'file';
  if (u.protocol === 'chrome:') return 'chrome';
  return u.hostname.replace(/^www\./, '') || u.protocol.replace(':', '');
}

/** "domain" for one site, "domain + N" when the window holds N other tabs. */
export function smartSessionTitle(urls: string[]): string {
  const real = urls.filter(isRealWebsite);
  if (real.length === 0) return 'New window';
  const first = domainOf(real[0]!);
  return real.length === 1 ? first : `${first} + ${real.length - 1}`;
}

/** Label for a tab whose title is missing or just repeats its URL. */
export function displayTitle(title: string | undefined, url: string): string {
  const t = (title ?? '').trim();
  return !t || t === url || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? domainOf(url) : t;
}
