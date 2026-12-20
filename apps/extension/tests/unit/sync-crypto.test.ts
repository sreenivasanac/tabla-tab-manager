import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { openDB } from 'idb';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { E2E_PBKDF2_ITERATIONS, type SyncItem } from '@tabla/shared-schema';
import { SyncCryptoError, decryptShare, decryptSyncItem, deriveKeyBytes, encryptShare, encryptSyncItem, formatRecoveryKey, fromB64, fromB64Url, importKey, open, parseRecoveryKey, toB64, toB64Url } from '../../src/sync/crypto';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../../tests/fixtures/${name}`, import.meta.url), 'utf8'));
type Plain = Extract<SyncItem, { encrypted: false }>;
const plain: Plain = { entityType: 'tab', entityId: '01JFTAB', hlc: '1766000000000:0000:dev00001', state: 0, encrypted: false, payload: { title: 'Zürich café ☕', url: 'https://example.com/a?b=1#c', fieldHlcs: { title: '1766000000000:0000:dev00001' } } };

describe('the golden encrypted vectors', () => {
  it('the passphrase in the vector derives the key that opens golden-encrypted.json to the exact plaintext', async () => {
    const payload = fixture('golden-encrypted.json');
    const { sync } = fixture('golden-encrypted.vector.json');
    expect(sync.iterations).toBe(E2E_PBKDF2_ITERATIONS);
    const raw = await deriveKeyBytes(sync.passphrase, fromB64(payload.saltB64)); // the production count
    expect(toB64(raw)).toBe(sync.keyB64);
    expect(await open(await importKey(raw), payload, payload.aad)).toBe(sync.plaintext);
    // As a sync item: the name it is bound to is rebuilt from the item's own routing fields.
    const item = { entityType: 'space', entityId: '01JFGOLDENSPACE00000000001', hlc: '1766000000000:0000:dev00001', state: 0, encrypted: true, payload } as Extract<SyncItem, { encrypted: true }>;
    expect((await decryptSyncItem(await importKey(raw), item)).payload).toEqual(JSON.parse(sync.plaintext));
  });

  it('the share vector opens with the key from its link and with no other', async () => {
    const { share } = fixture('golden-encrypted.vector.json');
    expect(await decryptShare('sh_golden_1', share.payload, share.keyB64Url)).toEqual(fixture('golden-share.json'));
    await expect(decryptShare('sh_other', share.payload, share.keyB64Url)).rejects.toBeInstanceOf(SyncCryptoError);
    await expect(decryptShare('sh_golden_1', share.payload, toB64Url(new Uint8Array(32)))).rejects.toBeInstanceOf(SyncCryptoError);
    await expect(decryptShare('sh_golden_1', { title: 'not encrypted' }, share.keyB64Url)).rejects.toBeInstanceOf(SyncCryptoError);
  });
});

describe('sync item encryption', () => {
  it('round-trips an item, hides its content, and keeps only routing fields readable', async () => {
    const key = await importKey(await deriveKeyBytes('a long enough passphrase', fromB64('c2FsdHNhbHRzYWx0c2FsdA=='), 1_000));
    const sealed = await encryptSyncItem(key, 'c2FsdHNhbHRzYWx0c2FsdA==', plain);
    expect(sealed).toMatchObject({ entityType: 'tab', entityId: '01JFTAB', hlc: plain.hlc, state: 0, encrypted: true, payload: { v: 1, alg: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', aad: `tab:01JFTAB:${plain.hlc}:0` } });
    const wire = JSON.stringify(sealed);
    for (const secret of ['Zürich', 'example.com', 'fieldHlcs']) expect(wire).not.toContain(secret);
    expect(await decryptSyncItem(key, sealed)).toEqual(plain);
    // A fresh IV every time: the same item never encrypts to the same bytes.
    expect((await encryptSyncItem(key, 'c2FsdHNhbHRzYWx0c2FsdA==', plain)).payload.ctB64).not.toBe(sealed.payload.ctB64);
  });

  it('refuses a wrong key, a changed byte, and ciphertext moved to another entity, clock or state', async () => {
    const key = await importKey(await deriveKeyBytes('a long enough passphrase', fromB64('c2FsdHNhbHRzYWx0c2FsdA=='), 1_000));
    const other = await importKey(await deriveKeyBytes('another passphrase!!', fromB64('c2FsdHNhbHRzYWx0c2FsdA=='), 1_000));
    const sealed = await encryptSyncItem(key, 'c2FsdHNhbHRzYWx0c2FsdA==', plain);
    await expect(decryptSyncItem(other, sealed)).rejects.toBeInstanceOf(SyncCryptoError);
    const flipped = fromB64(sealed.payload.ctB64);
    flipped[0]! ^= 1;
    await expect(decryptSyncItem(key, { ...sealed, payload: { ...sealed.payload, ctB64: toB64(flipped) } })).rejects.toBeInstanceOf(SyncCryptoError);
    // Routing fields are authenticated: a server cannot re-label a tombstone as live, or one tab as another.
    await expect(decryptSyncItem(key, { ...sealed, entityId: '01JFOTHER' })).rejects.toBeInstanceOf(SyncCryptoError);
    await expect(decryptSyncItem(key, { ...sealed, state: 2 })).rejects.toBeInstanceOf(SyncCryptoError);
    await expect(decryptSyncItem(key, { ...sealed, hlc: '1766000000009:0000:dev00001' })).rejects.toBeInstanceOf(SyncCryptoError);
    // Rewriting the name inside the envelope to match does not help: it is part of what was sealed.
    await expect(decryptSyncItem(key, { ...sealed, state: 2, payload: { ...sealed.payload, aad: `tab:01JFTAB:${plain.hlc}:2` } })).rejects.toBeInstanceOf(SyncCryptoError);
  });

  it('the stored key cannot be exported, and still works after being written to IndexedDB and read back', async () => {
    const key = await importKey(await deriveKeyBytes('a long enough passphrase', fromB64('c2FsdHNhbHRzYWx0c2FsdA=='), 1_000));
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    const db = await openDB(`crypto_${Date.now()}`, 1, { upgrade(d) { d.createObjectStore('meta'); } });
    await db.put('meta', key, 'e2eKey');
    const stored = (await db.get('meta', 'e2eKey')) as CryptoKey;
    expect(stored.extractable).toBe(false);
    const sealed = await encryptSyncItem(key, '', plain);
    expect(await decryptSyncItem(stored, sealed)).toEqual(plain);
    expect(JSON.stringify(await db.getAll('meta'))).not.toContain('"k"'); // no raw key material in what was stored
    db.close();
  });

  it('a share is sealed with a random key that only the caller gets, bound to its share id', async () => {
    const bundle = fixture('golden-share.json');
    const a = await encryptShare('sh_1', bundle);
    const b = await encryptShare('sh_1', bundle);
    expect(a.payload).toMatchObject({ kdf: 'none', saltB64: '', aad: 'tabla-share:v1:sh_1' });
    expect(fromB64Url(a.keyB64Url)).toHaveLength(32);
    expect(a.keyB64Url).not.toBe(b.keyB64Url);
    expect(JSON.stringify(a.payload)).not.toContain(a.keyB64Url);
    expect(JSON.stringify(a.payload)).not.toContain('papers.example.org');
    expect(await decryptShare('sh_1', a.payload, a.keyB64Url)).toEqual(bundle);
    await expect(decryptShare('sh_1', a.payload, b.keyB64Url)).rejects.toBeInstanceOf(SyncCryptoError);
  });
});

describe('recovery keys and base64', () => {
  it('any 32-byte key reads back from its recovery key, however it is typed', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (raw) => {
      const text = formatRecoveryKey(raw);
      expect(text).toMatch(/^TBLA(-[A-Z2-7]{4}){13}$/);
      expect([...parseRecoveryKey(text)!]).toEqual([...raw]);
      expect([...parseRecoveryKey(`  ${text.toLowerCase().replace(/-/g, ' ')} `)!]).toEqual([...raw]);
    }));
  });

  it('anything that is not a recovery key is not mistaken for one', () => {
    fc.assert(fc.property(fc.string(), (text) => { const parsed = parseRecoveryKey(text); expect(parsed === null || parsed.length === 32).toBe(true); }));
    const good = formatRecoveryKey(new Uint8Array(32).fill(7));
    for (const bad of ['', 'correct horse battery staple', good.slice(0, -1), `${good}A`, good.replace('TBLA', 'TBLB'), good.replace(/.$/, '1')]) expect(parseRecoveryKey(bad), bad).toBeNull();
  });

  it('base64 and base64url round-trip any bytes', () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
      expect([...fromB64(toB64(bytes))]).toEqual([...bytes]);
      const url = toB64Url(bytes);
      expect(url).not.toMatch(/[+/=]/);
      expect([...fromB64Url(url)]).toEqual([...bytes]);
    }));
  });
});
