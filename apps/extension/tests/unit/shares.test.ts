import { describe, expect, it } from 'vitest';
import { SHARE_MAX_PAYLOAD_BYTES, ShareBundleV1, hasShareKey } from '@tabla/shared-schema';
import { decryptShare } from '../../src/sync/crypto';
import { startShareBridge } from '../../src/sync/share-bridge';
import { planShareImport, sealShare } from '../../src/sync/shares';
import { namedSpace, rpc, spaces, tabUrls, u, urls } from './harness';
import { FakeSyncServer, SERVER, createSpace, device } from './phase3-helpers';

const keyOf = (link: string) => link.split('#k=')[1]!;

describe('share links', () => {
  it('a share is encrypted here, stored as ciphertext, and its key exists only in the link handed to the page', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const { spaceId } = await namedSpace(w, 'Launch research', urls('launch', 3));
    const made = await rpc<any>(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 30 });
    expect(made.link).toMatch(new RegExp(`^${SERVER}/s/tok1#k=[A-Za-z0-9_-]{43}$`));
    expect(made).toMatchObject({ title: 'Launch research', tabCount: 3, hasPasscode: false, expiresAt: server.now + 30 * 86_400_000 });
    const key = keyOf(made.link);
    // Nothing that left the browser, and nothing stored in it, holds the key or the plaintext.
    const sent = server.requests.map((r) => r.raw).join('\n');
    for (const secret of [key, 'Launch research', 'example.com/launch']) expect(sent).not.toContain(secret);
    expect(w.fx.fetchLog.some((r) => r.url.includes(key))).toBe(false);
    for (const k of await w.engine.lib.db.getAllKeys('meta')) expect(JSON.stringify(await w.engine.lib.db.get('meta', k)) ?? '').not.toContain(key);
    // What the server holds decrypts, with the key from the link, to exactly this Space.
    const stored = server.shares.get('tok1')!;
    const bundle = ShareBundleV1.parse(await decryptShare(stored.shareId, stored.ciphertext, key));
    expect(bundle).toMatchObject({ schemaVersion: 1, title: 'Launch research', spaces: [{ title: 'Launch research', tabs: urls('launch', 3).map((url) => ({ url })) }] });
    expect(Object.keys(bundle.spaces[0]!.tabs[0]!).sort()).toEqual(['title', 'url']); // no ids, clocks or local fields
  });

  it('expiry and passcode travel as asked; a short passcode and a missing server are refused', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const spaceId = await createSpace(w, 'Notes');
    expect(await rpc<any>(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: null })).toMatchObject({ expiresAt: null, tabCount: 0 });
    expect(server.requests.at(-1)!.body.expiresInDays).toBeNull();
    await rpc(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 7, passcode: 'open sesame' });
    expect(server.requests.at(-1)!.body).toMatchObject({ expiresInDays: 7, passcode: 'open sesame' });
    await expect(rpc(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 7, passcode: '12345' })).rejects.toThrow(/at least 6/);
    await expect(rpc(w.engine, { type: 'CREATE_SHARE', spaceId: 'missing', expiresInDays: 7 })).rejects.toThrow(/NOT_FOUND/);
    const lone = await device(new FakeSyncServer(), { connect: false });
    await expect(rpc(lone.engine, { type: 'CREATE_SHARE', spaceId: await createSpace(lone, 'x'), expiresInDays: 30 })).rejects.toThrow(/UNAVAILABLE.*needs a Tabla server/);
  });

  it('the 5 MiB limit is checked on the encoded request before anything is sent', async () => {
    const bundle = (chars: number) => ({ schemaVersion: 1 as const, shareId: 'sh_1', title: 'Big', createdAt: 1, spaces: [{ title: 'Big', color: 'blue' as const, tabs: [{ title: 'x'.repeat(chars), url: u('a') }] }] });
    // Base64 grows the data by a third: about 3.9 MB of titles is just under the limit once encoded.
    const under = await sealShare('sh_1', bundle(3_900_000), 30);
    expect(new TextEncoder().encode(under.body).length).toBeLessThanOrEqual(SHARE_MAX_PAYLOAD_BYTES);
    await expect(sealShare('sh_1', bundle(3_940_000), 30)).rejects.toThrow(/too big to share \(5\.\d MB; the limit is 5 MB\)/);
    const server = new FakeSyncServer();
    const w = await device(server);
    const spaceId = (await w.engine.lib.commit((x) => x.create('spaces', { ...w.engine.lib.spaceFields(w.fx.clock.t, { title: 'Huge' }), description: 'd'.repeat(4_000_000) }).id, { origin: 'user' })).result;
    const before = server.requests.length;
    await expect(rpc(w.engine, { type: 'CREATE_SHARE', spaceId, expiresInDays: 30 })).rejects.toThrow(/TOO_LARGE/);
    expect(server.requests.slice(before).filter((r) => r.path === '/api/v1/shares')).toEqual([]);
  });

  it('lists the links that still work with the names only this profile knows, and revoking removes one for good', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const a = await rpc<any>(w.engine, { type: 'CREATE_SHARE', spaceId: await createSpace(w, 'Alpha'), expiresInDays: 7 });
    const b = await rpc<any>(w.engine, { type: 'CREATE_SHARE', spaceId: await createSpace(w, 'Beta'), expiresInDays: null, passcode: 'open sesame' });
    const listed = await rpc<any[]>(w.engine, { type: 'LIST_SHARES' });
    expect(listed.map((s) => [s.title, s.hasPasscode, s.expiresAt === null]).sort()).toEqual([['Alpha', false, false], ['Beta', true, true]]);
    expect(JSON.stringify(listed)).not.toContain('#k=');
    // A link made in another profile is on the server but has no name here.
    server.shares.set('elsewhere', { shareId: 'sh_x', ciphertext: {}, createdAt: server.now, expiresAt: null });
    expect((await rpc<any[]>(w.engine, { type: 'LIST_SHARES' })).find((s) => s.token === 'elsewhere')).toMatchObject({ title: 'Shared from another device', tabCount: null });
    expect(await rpc(w.engine, { type: 'REVOKE_SHARE', token: a.token })).toEqual({ revoked: true });
    expect(server.shares.get(a.token)!.revokedAt).toBeDefined();
    expect((await rpc<any[]>(w.engine, { type: 'LIST_SHARES' })).map((s) => s.token).sort()).toEqual([b.token, 'elsewhere'].sort());
    // Offline, the list this profile remembers is shown; expired links are left out.
    server.offline = true;
    expect((await rpc<any[]>(w.engine, { type: 'LIST_SHARES' })).map((s) => s.title)).toEqual(['Beta']);
    await expect(rpc(w.engine, { type: 'REVOKE_SHARE', token: b.token })).rejects.toThrow(/UNAVAILABLE/);
  });
});

describe('importing a share', () => {
  const bundle = { schemaVersion: 1, shareId: 'sh_in', title: 'Reading list', createdAt: 1, spaces: [{ title: 'Reading list', color: 'teal', tabs: [{ title: 'One', url: u('one') }, { title: 'Two', url: u('two') }] }] };

  it('always makes a new Space with new ids, never touches an existing one, and can be undone', async () => {
    const w = await device(new FakeSyncServer());
    const existing = await createSpace(w, 'Reading list'); // same name on purpose
    const before = await w.engine.lib.get('spaces', existing);
    const r = await rpc<any>(w.engine, { type: 'IMPORT_SHARE', bundle });
    expect(r).toMatchObject({ title: 'Reading list', tabCount: 2, skipped: 0 });
    expect(r.spaceId).not.toBe(existing);
    expect(await w.engine.lib.get('spaces', existing)).toEqual(before);
    expect(await w.engine.lib.get('spaces', r.spaceId)).toMatchObject({ title: 'Reading list', color: 'teal', spaceKind: 'work', isTemporary: false });
    expect(await tabUrls(w.engine, r.spaceId)).toEqual([u('one'), u('two')]);
    // Importing the same share twice gives two Spaces: nothing is merged by name or share id.
    const again = await rpc<any>(w.engine, { type: 'IMPORT_SHARE', bundle });
    expect(again.spaceId).not.toBe(r.spaceId);
    await rpc(w.engine, { type: 'UNDO_BATCH', batchId: again.batchId });
    expect((await spaces(w.engine)).filter((s) => s.title === 'Reading list').map((s) => s.id).sort()).toEqual([existing, r.spaceId].sort());
  });

  it('takes web pages only, strips a share key inside the share, and refuses what is not a share', async () => {
    const w = await device(new FakeSyncServer());
    const hostile = { ...bundle, title: 'Mixed https://tabla.pragnyalabs.com/s/t#k=LEAKEDKEY', spaces: [{ title: 'x', color: 'red', tabs: [
      { title: 'ok', url: u('ok') }, { title: 'script', url: 'javascript:alert(1)' }, { title: 'file', url: 'file:///etc/passwd' }, { title: 'settings', url: 'chrome://settings' },
      { title: 'data', url: 'data:text/html,<script>1</script>' }, { title: 'nested', url: 'https://tabla.pragnyalabs.com/s/tok#k=LEAKEDKEY' }, { title: 'long', url: u('x'.repeat(9_000)) },
    ] }] };
    const r = await rpc<any>(w.engine, { type: 'IMPORT_SHARE', bundle: hostile });
    expect(r).toMatchObject({ tabCount: 2, skipped: 5 });
    expect(await tabUrls(w.engine, r.spaceId)).toEqual([u('ok'), 'https://tabla.pragnyalabs.com/s/tok']);
    expect(hasShareKey(JSON.stringify(await w.engine.lib.view()))).toBe(false);
    for (const bad of [null, 'text', {}, { ...bundle, schemaVersion: 2 }, { ...bundle, spaces: 'none' }, { schemaVersion: 1, app: 'tabla', spaces: [] }]) {
      await expect(rpc(w.engine, { type: 'IMPORT_SHARE', bundle: bad }), JSON.stringify(bad)).rejects.toThrow(/INVALID_FILE/);
    }
    expect(planShareImport({ ...bundle, spaces: [] })).toMatchObject({ title: 'Reading list', color: 'neutral', tabs: [] });
  });
});

describe('who may ask the service worker for what', () => {
  const send = async (w: Awaited<ReturnType<typeof device>>, message: unknown, sender: { id?: string; origin?: string; url?: string }) => {
    const answers = await w.fx.ev.message.emitWithResponse(message, sender);
    return answers[0] as { ok: boolean; code?: string };
  };
  const bundle = { schemaVersion: 1, shareId: 'sh_in', title: 'From a page', createdAt: 1, spaces: [{ title: 'From a page', color: 'blue', tabs: [{ title: 'One', url: u('one') }] }] };

  it('Tabla\'s own pages may ask anything; a web page may ask for nothing but a share import from a trusted share page', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    const own = `chrome-extension://${w.fx.extId}`;
    const spaceId = await createSpace(w, 'Victim');
    const page = (url: string) => ({ id: w.fx.extId, origin: new URL(url).origin, url });

    expect(await send(w, { type: 'GET_STATE' }, { id: w.fx.extId, origin: own, url: `${own}/home.html` })).toMatchObject({ ok: true });
    // A content script on a trusted share page still cannot delete, read state, or change settings.
    for (const message of [{ type: 'DELETE_SPACE', spaceId }, { type: 'GET_STATE' }, { type: 'SYNC_CONFIGURE_SERVER', url: 'https://evil.example.org', token: 'x' }, { type: 'EXPORT_BACKUP', download: false }, { type: 'nonsense' }]) {
      expect(await send(w, message, page(`${SERVER}/s/tok1`)), message.type).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect((await w.engine.lib.get('spaces', spaceId))!.state).toBe(0);

    // IMPORT_SHARE: only from /s/ pages of the built-in server or the one this profile configured.
    for (const url of ['https://evil.example.org/s/tok1', `${SERVER}/docs`, `${SERVER}/`, `${SERVER}.evil.example.org/s/tok1`, 'http://sync.example.com/s/tok1']) {
      expect(await send(w, { type: 'IMPORT_SHARE', bundle }, page(url)), url).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect((await spaces(w.engine)).some((s) => s.title === 'From a page')).toBe(false);
    expect(await send(w, { type: 'IMPORT_SHARE', bundle }, page(`${SERVER}/s/tok1`))).toMatchObject({ ok: true });
    expect(await send(w, { type: 'IMPORT_SHARE', bundle }, page('https://tabla.pragnyalabs.com/s/abc'))).toMatchObject({ ok: true });
    expect((await spaces(w.engine)).filter((s) => s.title === 'From a page')).toHaveLength(2);
    // A sender with no origin at all (the tab's address is used) gets the same rule.
    expect(await send(w, { type: 'DELETE_SPACE', spaceId }, { id: w.fx.extId, url: 'https://evil.example.org/x' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await send(w, { type: 'DELETE_SPACE', spaceId }, {})).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('a server that is no longer configured is no longer trusted, and the content script follows the configured one', async () => {
    const server = new FakeSyncServer();
    const w = await device(server);
    expect(w.fx.shareBridgeMatches).toEqual([`${SERVER}/s/*`]);
    await rpc(w.engine, { type: 'SYNC_CONFIGURE_SERVER', url: 'https://tabla.pragnyalabs.com', token: null });
    expect(w.fx.shareBridgeMatches).toEqual([]); // the built-in host is in the manifest, not registered at run time
    expect(await send(w, { type: 'IMPORT_SHARE', bundle }, { id: w.fx.extId, origin: SERVER, url: `${SERVER}/s/tok1` })).toMatchObject({ ok: false });
    // Taking the site permission away removes the registration as well.
    const { connect } = await import('./phase3-helpers');
    await connect(w);
    expect(w.fx.shareBridgeMatches).toEqual([`${SERVER}/s/*`]);
    await w.fx.revokeOrigin(`${SERVER}/*`);
    await w.fx.settle();
    expect(w.fx.shareBridgeMatches).toEqual([]);
    expect((await rpc<any>(w.engine, { type: 'GET_STATE' })).runtime.sync.server.state).toBe('permissionRemoved');
  });
});

describe('the share-page content script', () => {
  function page(pathname = '/s/tok1') {
    const posted: any[] = [];
    let listener: (event: { source: unknown; origin: string; data: unknown }) => void = () => undefined;
    let onClick: (event: { isTrusted: boolean; target: unknown }) => void = () => undefined;
    const button = { closest: () => button };
    const win = { location: { origin: SERVER, pathname }, addEventListener: (_t: 'message', fn: typeof listener) => { listener = fn; }, postMessage: (m: unknown, target: string) => { posted.push({ m, target }); }, document: { addEventListener: (_t: 'click', fn: typeof onClick) => { onClick = fn; } } };
    /** The person presses the page's import button. */
    const click = () => onClick({ isTrusted: true, target: button });
    return { win, posted, click, deliver: (data: unknown, from: { source?: unknown; origin?: string } = {}) => listener({ source: 'source' in from ? from.source : win, origin: from.origin ?? SERVER, data }) };
  }
  const bundle = { schemaVersion: 1, shareId: 'sh_in', title: 'From a page', createdAt: 1, spaces: [{ title: 'From a page', color: 'blue', tabs: [{ title: 'One', url: u('one') }] }] };

  it('announces itself, answers a ping, and passes a share on with the result', async () => {
    const p = page();
    const sent: unknown[] = [];
    startShareBridge(p.win, async (message) => { sent.push(message); return { ok: true, data: { title: 'From a page', tabCount: 1 } }; });
    expect(p.posted).toEqual([{ m: { type: 'TABLA_SHARE_PONG' }, target: SERVER }]);
    p.deliver({ type: 'TABLA_SHARE_PING' });
    expect(p.posted).toHaveLength(2);
    p.click();
    p.deliver({ type: 'TABLA_IMPORT_SHARE', bundle });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([{ type: 'IMPORT_SHARE', bundle }]);
    expect(p.posted.at(-1)).toEqual({ m: { type: 'TABLA_IMPORT_RESULT', ok: true, title: 'From a page', tabCount: 1, skipped: 0 }, target: SERVER });
    // Every message goes to the page's own origin, never to "*".
    expect(p.posted.every((x) => x.target === SERVER)).toBe(true);
  });

  it('ignores a message from another origin, another window or frame, or a page that is not a share page', async () => {
    const sent: unknown[] = [];
    const p = page();
    startShareBridge(p.win, async (message) => { sent.push(message); return { ok: true, data: { title: 't', tabCount: 1 } }; });
    p.click(); // even with a real click on the button, a message from elsewhere is not the page's
    p.deliver({ type: 'TABLA_IMPORT_SHARE', bundle }, { origin: 'https://evil.example.org' });
    p.deliver({ type: 'TABLA_IMPORT_SHARE', bundle }, { source: { not: 'this window' } });
    p.deliver({ type: 'TABLA_IMPORT_SHARE', bundle }, { source: null });
    p.deliver('TABLA_IMPORT_SHARE');
    p.deliver(null);
    const elsewhere = page('/docs');
    startShareBridge(elsewhere.win, async (message) => { sent.push(message); return { ok: true, data: { title: 't', tabCount: 1 } }; });
    elsewhere.click();
    elsewhere.deliver({ type: 'TABLA_IMPORT_SHARE', bundle });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
    // A malformed share is answered on the page and never reaches the worker; a refusal is passed back.
    p.click();
    p.deliver({ type: 'TABLA_IMPORT_SHARE', bundle: { title: 'no spaces' } });
    expect(p.posted.at(-1)!.m).toMatchObject({ type: 'TABLA_IMPORT_RESULT', ok: false });
    const refused = page();
    startShareBridge(refused.win, async () => ({ ok: false, code: 'BAD_REQUEST', message: 'This page may not ask Tabla for that.' }));
    refused.click();
    refused.deliver({ type: 'TABLA_IMPORT_SHARE', bundle });
    await new Promise((r) => setTimeout(r, 0));
    expect(refused.posted.at(-1)!.m).toEqual({ type: 'TABLA_IMPORT_RESULT', ok: false, message: 'This page may not ask Tabla for that.' });
  });
});
