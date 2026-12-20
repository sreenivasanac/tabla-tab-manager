import { E2E_PBKDF2_ITERATIONS, EncryptedPayloadV1, SHARE_AAD_PREFIX, type EncryptedPayload, type SyncItem } from '@tabla/shared-schema';

// WebCrypto for the two places Tabla encrypts before anything leaves the device:
//   - sync items, with a key derived from the person's passphrase (PBKDF2-SHA256) or given as a
//     recovery key. The key is kept as a non-extractable CryptoKey: it can be used, never read.
//   - share links, with a random key that only ever exists in the link's fragment.
// Both use AES-256-GCM in the EncryptedPayloadV1 envelope, with additional data that names what
// the ciphertext belongs to, so it cannot be moved to another entity or share.

export class SyncCryptoError extends Error {}

const enc = new TextEncoder();
const dec = new TextDecoder();
const RECOVERY_PREFIX = 'TBLA';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
type PlainItem = Extract<SyncItem, { encrypted: false }>;
type EncryptedItem = Extract<SyncItem, { encrypted: true }>;

export function toB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function fromB64(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export const toB64Url = (bytes: Uint8Array): string => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromB64Url = (text: string): Uint8Array<ArrayBuffer> => fromB64(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
export const randomBytes = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

/** The 256-bit key a passphrase stands for. Slow on purpose (600,000 rounds unless a test asks for fewer). */
export async function deriveKeyBytes(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number = E2E_PBKDF2_ITERATIONS): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}

/** An AES-256-GCM key that can encrypt and decrypt but can never be exported again. */
export function importKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (raw.length !== 32) throw new SyncCryptoError('A key is 32 bytes.');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** The key as text a person can keep: `TBLA-` and 13 groups of four base32 characters. */
export function formatRecoveryKey(raw: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return `${RECOVERY_PREFIX}-${out.match(/.{1,4}/g)!.join('-')}`;
}

/** The 32 bytes behind a recovery key, or null when the text is not one (it is then taken as a passphrase). */
export function parseRecoveryKey(text: string): Uint8Array<ArrayBuffer> | null {
  const compact = text.trim().toUpperCase().replace(/[\s-]/g, '');
  if (!compact.startsWith(RECOVERY_PREFIX)) return null;
  const body = compact.slice(RECOVERY_PREFIX.length);
  if (body.length !== 52) return null;
  const out = new Uint8Array(32);
  let bits = 0, value = 0, at = 0;
  for (const ch of body) {
    const n = BASE32.indexOf(ch);
    if (n < 0) return null;
    value = ((value << 5) | n) & 0xffff;
    bits += 5;
    if (bits >= 8 && at < 32) { out[at++] = (value >>> (bits - 8)) & 0xff; bits -= 8; }
  }
  return at === 32 ? out : null;
}

async function seal(key: CryptoKey, aad: string, plaintext: string, kdf: EncryptedPayload['kdf'], saltB64: string): Promise<EncryptedPayload> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext)));
  return { v: 1, alg: 'AES-256-GCM', kdf, saltB64, ivB64: toB64(iv), aad, ctB64: toB64(ct) };
}

/** The plaintext of an envelope. Throws when the key is wrong or a single byte, or the name it is bound to, was changed. */
export async function open(key: CryptoKey, payload: EncryptedPayload, expectedAad: string): Promise<string> {
  if (payload.aad !== expectedAad) throw new SyncCryptoError('This ciphertext belongs to something else.');
  try {
    return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(payload.ivB64), additionalData: enc.encode(payload.aad) }, key, fromB64(payload.ctB64)));
  } catch { throw new SyncCryptoError('The key does not open this data.'); }
}

const KEY_CHECK_AAD = 'tabla-e2e-key-check:v1';
/** A small ciphertext kept beside the key. A key offered later is the right one only if it opens this. */
export const makeKeyCheck = (key: CryptoKey): Promise<EncryptedPayload> => seal(key, KEY_CHECK_AAD, 'tabla', 'none', '');
export async function passesKeyCheck(key: CryptoKey, check: EncryptedPayload): Promise<boolean> {
  try { return (await open(key, check, KEY_CHECK_AAD)) === 'tabla'; } catch { return false; }
}

/** What a sync item's ciphertext is bound to: its type, id, clock and state travel in the clear and are authenticated. */
export const syncAad = (item: Pick<SyncItem, 'entityType' | 'entityId' | 'hlc' | 'state'>): string => `${item.entityType}:${item.entityId}:${item.hlc}:${item.state}`;

export async function encryptSyncItem(key: CryptoKey, saltB64: string, item: PlainItem): Promise<EncryptedItem> {
  const { entityType, entityId, hlc, state } = item;
  return { entityType, entityId, hlc, state, encrypted: true, payload: await seal(key, syncAad(item), JSON.stringify(item.payload), 'PBKDF2-SHA256', saltB64) };
}

export async function decryptSyncItem(key: CryptoKey, item: EncryptedItem): Promise<PlainItem> {
  const { entityType, entityId, hlc, state } = item;
  const payload: unknown = JSON.parse(await open(key, item.payload, syncAad(item)));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new SyncCryptoError('The decrypted item is not an entity.');
  return { entityType, entityId, hlc, state, encrypted: false, payload: payload as Record<string, unknown> };
}

/** Encrypts a share with a fresh random key. The key is returned once, as the `k=` value of the link, and kept nowhere. */
export async function encryptShare(shareId: string, bundle: unknown): Promise<{ payload: EncryptedPayload; keyB64Url: string }> {
  const raw = randomBytes(32);
  const payload = await seal(await importKey(raw), `${SHARE_AAD_PREFIX}${shareId}`, JSON.stringify(bundle), 'none', '');
  return { payload, keyB64Url: toB64Url(raw) };
}

export async function decryptShare(shareId: string, payload: unknown, keyB64Url: string): Promise<unknown> {
  const parsed = EncryptedPayloadV1.safeParse(payload);
  if (!parsed.success) throw new SyncCryptoError('Not an encrypted share.');
  let raw: Uint8Array<ArrayBuffer>;
  try { raw = fromB64Url(keyB64Url); } catch { throw new SyncCryptoError('The key in the link is damaged.'); }
  return JSON.parse(await open(await importKey(raw), parsed.data, `${SHARE_AAD_PREFIX}${shareId}`));
}
