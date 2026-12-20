import { MAX_TITLE_LENGTH, MAX_URL_LENGTH, SCHEMA_VERSION, SHARE_MAX_PAYLOAD_BYTES, ShareBundleV1, redactShareKey, type ShareBundle, type Space, type SpaceColor, type TabRecord } from '@tabla/shared-schema';
import { shareRequestBody } from './adapters/server';
import { encryptShare } from './crypto';

/** The most tabs one imported share may create: a hostile file cannot flood the library. */
export const SHARE_IMPORT_MAX_TABS = 5_000;

export class ShareTooLargeError extends Error {
  constructor(readonly bytes: number) { super(`This space is too big to share (${(bytes / 1_048_576).toFixed(1)} MB; the limit is ${SHARE_MAX_PAYLOAD_BYTES / 1_048_576} MB). Close some tabs or share a smaller space.`); }
}

/** One Space as its recipients will see it: title, colour and each tab's title and address. Nothing else leaves. */
export function buildShareBundle(shareId: string, space: Space, tabs: TabRecord[], now: number, expiresAt: number | null): ShareBundle {
  const clean = (text: string) => redactShareKey(text);
  return {
    schemaVersion: SCHEMA_VERSION, shareId, title: clean(space.title), ...(space.description ? { description: clean(space.description) } : {}), createdAt: now, ...(expiresAt ? { expiresAt } : {}),
    spaces: [{ title: clean(space.title), color: space.color, tabs: tabs.map((t) => ({ title: clean(t.title), url: clean(t.url) })) }],
  };
}

/**
 * Encrypts a bundle with a fresh random key and builds the upload. The size limit is checked on the
 * encoded request, the very bytes that would be sent, before anything is.
 */
export async function sealShare(shareId: string, bundle: ShareBundle, expiresInDays: number | null, passcode?: string): Promise<{ body: string; keyB64Url: string }> {
  const { payload, keyB64Url } = await encryptShare(shareId, bundle);
  const body = shareRequestBody(shareId, payload, expiresInDays, passcode);
  const bytes = new TextEncoder().encode(body).length;
  if (bytes > SHARE_MAX_PAYLOAD_BYTES) throw new ShareTooLargeError(bytes);
  return { body, keyB64Url };
}

export interface ShareImportPlan { title: string; color: SpaceColor; tabs: Array<{ title: string; url: string }>; skipped: number }

/**
 * What importing a decrypted share will create, or null when it is not a share. Only web pages are
 * taken (a share from anyone must not open a file or a browser page), over-long addresses are
 * skipped, and a share link inside the share loses its key like any other.
 */
export function planShareImport(raw: unknown): ShareImportPlan | null {
  const parsed = ShareBundleV1.safeParse(raw);
  if (!parsed.success) return null;
  const first = parsed.data.spaces[0];
  const tabs: ShareImportPlan['tabs'] = [];
  let skipped = 0;
  for (const space of parsed.data.spaces) for (const tab of space.tabs) {
    let web = false;
    try { const u = new URL(tab.url); web = (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.length > 0; } catch { /* not an address */ }
    if (!web || tab.url.length > MAX_URL_LENGTH || tabs.length >= SHARE_IMPORT_MAX_TABS) { skipped += 1; continue; }
    tabs.push({ title: redactShareKey(tab.title).slice(0, MAX_TITLE_LENGTH), url: redactShareKey(tab.url) });
  }
  return { title: redactShareKey(parsed.data.title).trim().slice(0, 200) || 'Shared space', color: first?.color ?? 'neutral', tabs, skipped };
}
