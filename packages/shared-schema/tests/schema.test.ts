import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_MODELS, BACKUP_EXCLUDED_KEYS, BRIDGE_CHUNK_BYTES, BRIDGE_CHUNK_DATA_BYTES, BRIDGE_CHUNK_THRESHOLD_BYTES, BUILT_IN_THEMES, BackupV1, DEFAULT_SETTINGS, FolderSyncV1, MCP_TOOL_NAMES, McpBridgeRequestSchema, McpTools, McpWriteOpSchema, PINNED_EXTENSION_ID, SpaceGroupSchema, TabGroupRecordSchema, fromSyncItem, originPattern, requiresApproval, EncryptedPayloadV1, KoshaCaptureEnvelopeV1, LOCAL_ONLY_FIELDS, NativeBridgeMessageV1, SchemaVersionError, ShareBundleV1, SpaceKindSchema, SpaceKindSourceSchema, SpaceSchema,
  SwRpcRequestSchema, SyncEnvelopeV1, SyncItemV1, TabRecordSchema, ThemeSchemaV1, WorkonaExportSchema, accentInkFor, compareHlc, createHlcClock, domainOf, formatHlc,
  ShareCreateRequestV1, SharePublicResponseV1, SyncPushRequestV1, getShareLinkHosts, setShareLinkHosts, shareHostOf,
  hasShareKey, isRestorableUrl, looseUrlKey, mergeEntity, parseHlc, parseTheme, patchChanges, patchChangesSynced, redactShareKey, smartSessionTitle, stampNew, stampPatch, strictUrlKey, stripLocalOnly, themeCssVars, themeSpaceColors, toSyncItem, displayTitle,
  type HlcEntity, type Space, type TabRecord,
} from '../src';
import { generateScaleFixture, SCALE } from '../../../tests/fixtures/generate-scale-fixture';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../tests/fixtures/${name}`, import.meta.url), 'utf8'));

describe('HLC', () => {
  it('formats fixed-width timestamps that sort as strings', () => {
    expect(formatHlc(1766000000000, 10, 'dev00001')).toBe('1766000000000:000a:dev00001');
    expect(compareHlc('1766000000000:000a:dev00001', '1766000000000:000b:dev00001')).toBe(-1);
    expect(compareHlc('1766000000001:0000:dev00001', '1766000000000:ffff:dev00009')).toBe(1);
    // Same time and counter: the device id breaks the tie the same way on every device.
    expect(compareHlc('1766000000000:0000:dev00002', '1766000000000:0000:dev00001')).toBe(1);
  });

  it('ticks strictly forward even when the wall clock stalls or goes back', () => {
    let wall = 1766000000000;
    const clock = createHlcClock('dev00001', () => wall);
    const a = clock.tick();
    const b = clock.tick();
    wall -= 5000;
    const c = clock.tick();
    expect([a, b, c]).toEqual(['1766000000000:0000:dev00001', '1766000000000:0001:dev00001', '1766000000000:0002:dev00001']);
  });

  it('sorts after any timestamp it has received', () => {
    const clock = createHlcClock('dev00001', () => 1766000000000);
    clock.receive('1766000009999:0003:dev00002');
    expect(clock.tick()).toBe('1766000009999:0004:dev00001');
  });

  it('property: parse(format(x)) gives x back, and ticks are strictly increasing', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 9_999_999_999_999 }), fc.integer({ min: 0, max: 0xffff }), (ms, counter) => {
      expect(parseHlc(formatHlc(ms, counter, 'abcd1234'))).toEqual({ epochMs: ms, counter, deviceId: 'abcd1234' });
    }));
    fc.assert(fc.property(fc.array(fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }), { minLength: 2, maxLength: 50 }), (walls) => {
      let i = 0;
      const clock = createHlcClock('dev00001', () => walls[Math.min(i++, walls.length - 1)]!);
      const ticks = walls.map(() => clock.tick());
      for (let k = 1; k < ticks.length; k++) expect(compareHlc(ticks[k], ticks[k - 1])).toBe(1);
    }));
  });
});

interface Ent extends HlcEntity { title: string; color: string; extra?: string }
const base: Ent = stampNew<Ent>({ id: 'a', state: 0, title: 'One', color: 'red' }, '1766000000000:0000:dev00001');

describe('field-level merge', () => {
  it('takes each field from whichever side edited it last', () => {
    const local = stampPatch(base, { title: 'Local title' }, '1766000000005:0000:dev00001');
    const remote = stampPatch(base, { color: 'blue' }, '1766000000003:0000:dev00002');
    const merged = mergeEntity(local, remote);
    expect(merged.title).toBe('Local title');
    expect(merged.color).toBe('blue');
    expect(merged.hlc).toBe('1766000000005:0000:dev00001');
    expect(mergeEntity(remote, local)).toMatchObject({ title: 'Local title', color: 'blue' });
  });

  it('never resurrects a tombstone through a later edit of another field', () => {
    const deleted = stampPatch(base, { state: 2 }, '1766000000010:0000:dev00001');
    const lateTitle = stampPatch(base, { title: 'Edited after delete' }, '1766000000099:0000:dev00002');
    expect(mergeEntity(deleted, lateTitle).state).toBe(2);
    expect(mergeEntity(lateTitle, deleted).state).toBe(2);
  });

  it('keeps fields this build does not know', () => {
    const remote = { ...base, extra: 'from a newer build' };
    expect(mergeEntity(base, remote).extra).toBe('from a newer build');
  });

  it('stampPatch leaves untouched fields at their old clock', () => {
    const next = stampPatch(base, { title: 'One', color: 'green' }, '1766000000007:0000:dev00001');
    expect(next.fieldHlcs.title).toBe('1766000000000:0000:dev00001');
    expect(next.fieldHlcs.color).toBe('1766000000007:0000:dev00001');
    expect(stampPatch(base, { title: 'One' }, '1766000000008:0000:dev00001')).toBe(base);
  });

  it('property: merge is commutative and idempotent', () => {
    const edit = fc.record({ title: fc.string(), color: fc.string(), state: fc.constantFrom(0, 1, 2) as fc.Arbitrary<0 | 1 | 2> }, { requiredKeys: [] });
    const side = (dev: string) => fc.array(fc.tuple(edit, fc.integer({ min: 1, max: 5000 })), { maxLength: 6 }).map((edits) =>
      edits.sort((x, y) => x[1] - y[1]).reduce((e, [patch, at], i) => stampPatch(e, patch, formatHlc(1766000000000 + at, i, dev)), base));
    fc.assert(fc.property(side('dev00001'), side('dev00002'), (a, b) => {
      const ab = mergeEntity(a, b);
      const ba = mergeEntity(b, a);
      expect({ ...ab, fieldHlcs: undefined }).toEqual({ ...ba, fieldHlcs: undefined });
      expect(mergeEntity(ab, b)).toEqual(ab);
    }));
  });
});

describe('URL keys', () => {
  it('strictUrlKey keeps the address exact but canonical', () => {
    expect(strictUrlKey('HTTPS://Example.com:443/a/b/?q=1#frag')).toBe('https://example.com/a/b?q=1');
    expect(strictUrlKey('http://user:pw@example.com:8080/')).toBe('http://user:pw@example.com:8080');
    expect(strictUrlKey('https://www.example.com/x')).not.toBe(strictUrlKey('https://example.com/x'));
    expect(strictUrlKey('http://example.com/x')).not.toBe(strictUrlKey('https://example.com/x'));
    expect(strictUrlKey('https://example.com/app#/inbox/7')).toBe('https://example.com/app#/inbox/7');
    expect(strictUrlKey('https://mail.google.com/mail/u/0/#inbox')).toBe('https://mail.google.com/mail/u/0#inbox');
    expect(strictUrlKey('chrome://extensions/')).toBe('chrome://extensions');
    expect(strictUrlKey('not a url')).toBe('not a url');
  });

  it('looseUrlKey treats scheme, www, tracking params and fragments as the same page', () => {
    const k = looseUrlKey('https://dashboard.example.org/home');
    expect(looseUrlKey('https://www.dashboard.example.org/home/')).toBe(k);
    expect(looseUrlKey('http://dashboard.example.org/home?utm_source=x&fbclid=1#top')).toBe(k);
    expect(looseUrlKey('https://example.com/p?b=2&a=1')).toBe(looseUrlKey('https://example.com/p?a=1&b=2'));
    expect(looseUrlKey('https://example.com/p?id=1')).not.toBe(looseUrlKey('https://example.com/p?id=2'));
  });

  it('property: both keys are idempotent and never throw', () => {
    fc.assert(fc.property(fc.oneof(fc.webUrl({ withFragments: true, withQueryParameters: true }), fc.string()), (u) => {
      expect(strictUrlKey(strictUrlKey(u))).toBe(strictUrlKey(u));
      expect(typeof looseUrlKey(u)).toBe('string');
      expect(typeof isRestorableUrl(u)).toBe('boolean');
    }));
    fc.assert(fc.property(fc.webUrl({ withQueryParameters: true }), (u) => {
      expect(looseUrlKey(`${u}#frag`)).toBe(looseUrlKey(u));
    }));
  });

  it('isRestorableUrl is an allowlist', () => {
    const own = { extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };
    for (const ok of ['https://example.com/a', 'http://localhost:3000/', 'about:blank', 'chrome://extensions/', 'chrome://history/', 'chrome://newtab/', 'chrome://new-tab-page/', 'file:///Users/test/a.pdf', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/home.html'])
      expect(isRestorableUrl(ok, own), ok).toBe(true);
    for (const bad of ['chrome://quit', 'chrome://restart/', 'chrome://crash', 'chrome://kill', 'chrome://hang', 'chrome://inducebrowsercrashforrealz', 'javascript:alert(1)', 'data:text/html,<b>x</b>', 'blob:https://example.com/1', 'view-source:https://example.com', 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/x.html', '', 'nonsense', 42, null, `https://example.com/${'a'.repeat(8200)}`])
      expect(isRestorableUrl(bad, own), String(bad).slice(0, 40)).toBe(false);
  });

  it('names sessions and untitled tabs from the domain', () => {
    expect(smartSessionTitle(['chrome://newtab/', 'https://www.news.example.org/a'])).toBe('news.example.org');
    expect(smartSessionTitle(['https://docs.example.com/a', 'https://x.example.com', 'https://y.example.com'])).toBe('docs.example.com + 2');
    expect(displayTitle('https://example.org/paper.pdf', 'https://example.org/paper.pdf')).toBe('example.org');
    expect(displayTitle('', 'https://example.org/x')).toBe('example.org');
    expect(displayTitle('Real title', 'https://example.org/x')).toBe('Real title');
    expect(domainOf('file:///a/b.pdf')).toBe('file');
  });
});

describe('fixtures', () => {
  // The theme (Phase 1) and the bridge and Kosha envelope (Phase 2) are frozen ("golden")
  // contracts, checked in Swift as well. The share, encrypted and sync shapes shipped with Phase 3
  // and are frozen too: Swift and the Rust server read the same three files.
  it('the golden sync, encrypted and share fixtures round-trip through their schemas unchanged', () => {
    const cases: Array<[string, { parse: (v: unknown) => unknown }]> = [
      ['golden-sync.json', SyncEnvelopeV1], ['golden-encrypted.json', EncryptedPayloadV1], ['golden-share.json', ShareBundleV1],
    ];
    for (const [file, schema] of cases) expect(schema.parse(fixture(file)), file).toEqual(fixture(file));
    // The share payload in the vector file is the same envelope with a random key (kdf none).
    const vector = fixture('golden-encrypted.vector.json');
    expect(EncryptedPayloadV1.parse(vector.share.payload)).toEqual(vector.share.payload);
    expect(JSON.parse(vector.share.plaintext)).toEqual(fixture('golden-share.json'));
  });

  it('an encrypted envelope names a key derivation this build knows', () => {
    const payload = fixture('golden-encrypted.json');
    expect(EncryptedPayloadV1.safeParse({ ...payload, kdf: 'none', saltB64: '' }).success).toBe(true);
    expect(EncryptedPayloadV1.safeParse({ ...payload, kdf: 'scrypt' }).success).toBe(false);
  });

  it('the golden bridge and Kosha fixtures round-trip through their schemas unchanged', () => {
    expect(KoshaCaptureEnvelopeV1.parse(fixture('golden-kosha.json'))).toEqual(fixture('golden-kosha.json'));
    const bridge = fixture('golden-bridge.json') as Array<Record<string, any>>;
    expect(bridge.map((m) => NativeBridgeMessageV1.parse(m))).toEqual(bridge);
    // Every kind of frame is in the fixture, so neither side can drop one unnoticed.
    for (const type of ['hello', 'bridge.status', 'chunk.begin', 'chunk.data', 'chunk.commit', 'chunk.ack', 'chunk.error', 'reply', 'error', 'mcp.request', 'library.remoteDelta']) expect(bridge.some((m) => m.type === type), type).toBe(true);
  });

  it('the chunked transfer in the golden bridge fixture carries the checksum of its own bytes', () => {
    const bridge = fixture('golden-bridge.json') as Array<Record<string, any>>;
    const begin = bridge.find((m) => m.type === 'chunk.begin')!;
    const parts = bridge.filter((m) => m.type === 'chunk.data' && m.transferId === begin.transferId).sort((a, b) => a.index - b.index);
    const bytes = Buffer.concat(parts.map((m) => Buffer.from(m.dataB64, 'base64')));
    expect(parts.length).toBe(begin.totalChunks);
    expect(bytes.length).toBe(begin.totalBytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(begin.sha256);
    // What was carried is itself a valid bridge message of the announced type.
    expect(NativeBridgeMessageV1.parse(JSON.parse(bytes.toString('utf8'))).type).toBe(begin.messageType);
  });

  it('fields a newer build added survive a read and a write of every entity', () => {
    const loose = fixture('golden-loose-entities.json');
    expect(SpaceSchema.parse(loose.space)).toEqual(loose.space);
    expect(TabRecordSchema.parse(loose.tab)).toEqual(loose.tab);
    expect(SpaceGroupSchema.parse(loose.spaceGroup)).toEqual(loose.spaceGroup);
    expect(TabGroupRecordSchema.parse(loose.tabGroup)).toEqual(loose.tabGroup);
    // And they travel: out as a sync item, back in as the same entity (local-only fields at their defaults).
    const back = fromSyncItem(toSyncItem('spaces', loose.space))!;
    expect(back.store).toBe('spaces');
    expect(back.entity).toMatchObject({ futureField: 'kept', futureList: [1, { deep: true }], title: 'Reading list' });
    expect(back.entity.fieldHlcs.futureField).toBe(loose.space.fieldHlcs.futureField);
  });

  it('the shared HLC vectors hold: clock steps, ordering and field-level merges', () => {
    const v = fixture('golden-hlc.json');
    for (const run of v.clock) {
      let wall = 0;
      const clock = createHlcClock(run.deviceId8, () => wall);
      for (const step of run.steps) {
        if (step.receive) { clock.receive(step.receive); continue; }
        wall = step.now;
        expect(clock.tick()).toBe(step.tick);
      }
    }
    for (const c of v.compare) expect(compareHlc(c.a ?? undefined, c.b ?? undefined), `${c.a} vs ${c.b}`).toBe(c.expected);
    for (const m of v.merge) expect(mergeEntity(m.local, m.incoming), m.name).toEqual(m.expected);
  });

  it('a sync item that is encrypted, malformed or fails its entity schema is refused, not written', () => {
    const loose = fixture('golden-loose-entities.json');
    const item = toSyncItem('tabs', loose.tab);
    expect(fromSyncItem(item)?.entity).toMatchObject({ id: loose.tab.id, url: loose.tab.url, lastActiveAt: 0 });
    expect(fromSyncItem({ ...item, encrypted: true, payload: fixture('golden-encrypted.json') })).toBeNull();
    expect(fromSyncItem({ ...item, payload: { ...item.payload, url: 42 } })).toBeNull();
    expect(fromSyncItem({ ...item, hlc: 'not-a-clock' })).toBeNull();
    expect(fromSyncItem('garbage')).toBeNull();
  });

  it('the golden theme round-trips through its schema unchanged', () => {
    expect(ThemeSchemaV1.parse(fixture('golden-theme.json'))).toEqual(fixture('golden-theme.json'));
  });

  it('a variant Space palette keeps colours a newer build added', () => {
    const theme = structuredClone(BUILT_IN_THEMES[0]!) as any;
    theme.variants.dark.spaceColors = { ...themeSpaceColors(BUILT_IN_THEMES[0]!, 'dark'), futureColor: '#123456' };
    expect((ThemeSchemaV1.parse(theme) as any).variants.dark.spaceColors.futureColor).toBe('#123456');
  });

  it('the default theme matches the committed golden theme', () => {
    expect(BUILT_IN_THEMES[0]).toEqual(fixture('golden-theme.json'));
  });

  it('rejects a Kosha capture from any other source', () => {
    expect(KoshaCaptureEnvelopeV1.safeParse({ ...fixture('golden-kosha.json'), source: 'chrome' }).success).toBe(false);
  });
});

describe('themes', () => {
  it('ships six valid built-in themes with Dark and Light', () => {
    expect(BUILT_IN_THEMES.map((t) => t.name)).toEqual(['Workona Slate', 'Warm Studio', 'Crisp Monochrome', 'Clawd Terracotta', 'Tokyo Night', 'Kanagawa']);
    for (const theme of BUILT_IN_THEMES) {
      expect(ThemeSchemaV1.safeParse(theme).success, theme.id).toBe(true);
      for (const mode of ['dark', 'light'] as const) {
        const vars = themeCssVars(theme, mode);
        for (const name of ['--sidebar', '--canvas', '--surface', '--surface-raised', '--text', '--text-muted', '--border', '--accent', '--accent-ink', '--sp-red', '--sp-neutral', '--font-ui'])
          expect(vars[name], `${theme.id} ${mode} ${name}`).toBeTruthy();
      }
    }
    expect(themeCssVars(BUILT_IN_THEMES[0]!, 'dark')['--sidebar']).toBe('#2A2E38');
    expect(themeCssVars(BUILT_IN_THEMES[0]!, 'light')['--sidebar']).toBe('#E9ECF2');
  });

  it('rejects malformed colour values', () => {
    const golden = fixture('golden-theme.json');
    for (const bad of ['red', '#12', 'url(https://example.com/x)', 'rgb(1,2,3)', '#12345g', 'oklch(0.5 0.1 20); background:url(x)', 'var(--x)']) {
      const t = structuredClone(golden);
      t.variants.light.accent = bad;
      expect(ThemeSchemaV1.safeParse(t).success, bad).toBe(false);
      const s = structuredClone(golden);
      s.variants.dark.spaceColors = { ...themeSpaceColors(BUILT_IN_THEMES[0]!, 'dark'), red: bad };
      expect(ThemeSchemaV1.safeParse(s).success, `space ${bad}`).toBe(false);
    }
    const ok = structuredClone(golden);
    ok.variants.dark.accent = 'oklch(0.72 0.15 250)';
    expect(ThemeSchemaV1.safeParse(ok).success).toBe(true);
  });

  it('each variant must name all eight base colours; accentInk and spaceColors are optional', () => {
    const golden = fixture('golden-theme.json');
    for (const role of ['sidebar', 'canvas', 'surface', 'surfaceRaised', 'text', 'textMuted', 'border', 'accent']) {
      const t = structuredClone(golden);
      delete t.variants.light[role];
      expect(ThemeSchemaV1.safeParse(t).success, role).toBe(false);
    }
    const bare = structuredClone(golden);
    delete bare.variants.dark.accentInk;
    delete bare.variants.light.accentInk;
    const theme = parseTheme(bare);
    // No Space palette of its own: the shared Dark and Light ones.
    expect(themeCssVars(theme, 'dark')['--sp-red']).toBe('#E5534B');
    expect(themeCssVars(theme, 'light')['--sp-red']).toBe('#C93A33');
    const own = structuredClone(golden);
    own.variants.dark.spaceColors = { ...themeSpaceColors(theme, 'dark'), red: '#FF0000' };
    expect(themeCssVars(parseTheme(own), 'dark')['--sp-red']).toBe('#FF0000');
    expect(themeCssVars(parseTheme(own), 'light')['--sp-red']).toBe('#C93A33');
  });

  it('picks the accent ink by WCAG contrast when a theme does not name one', () => {
    const luminance = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const ratio = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    // The two themes whose Dark accent is near-white: white ink on them would be unreadable.
    for (const id of ['crisp-monochrome', 'kanagawa']) {
      const t = structuredClone(BUILT_IN_THEMES.find((x) => x.id === id)!) as typeof BUILT_IN_THEMES[number];
      delete (t.variants.dark as { accentInk?: string }).accentInk;
      const vars = themeCssVars(t, 'dark');
      expect(ratio(vars['--accent']!, vars['--accent-ink']!), id).toBeGreaterThanOrEqual(4.5);
    }
    for (const accent of ['#000000', '#FFFFFF', '#7F8CFF', '#4B57D1', '#E3A857', '#D97757']) expect(ratio(accent, accentInkFor(accent)), accent).toBeGreaterThanOrEqual(4.5);
    // A mid-grey accent cannot reach 4.5:1 with any ink; the pick is still the better of the two.
    expect(ratio('#777777', accentInkFor('#777777'))).toBe(Math.max(ratio('#777777', '#101114'), ratio('#777777', '#FFFFFF')));
    expect(accentInkFor('oklch(0.95 0.02 100)')).toBe('#101114');
    expect(accentInkFor('oklch(0.3 0.1 260)')).toBe('#FFFFFF');
  });

  it('imports a T3 Code theme: flat colors for one appearance, variants holding only what differs', () => {
    const t3 = { version: 1, name: 'Tokyo Night', appearance: 'dark',
      colors: { canvas: '#1a1b26', chrome: '#16161e', surface: '#16161e', surfaceRaised: '#1e202e', text: '#c0caf5', textMuted: '#787c99', border: '#292e42', accent: '#7aa2f7', accentForeground: '#1a1b26', sidebar: '#16161e', terminalCursor: '#c0caf5' },
      variants: { light: { canvas: '#e6e7ed', surface: '#d6d8df', surfaceRaised: '#e6e7ed', text: '#343b59', textMuted: '#707280', border: '#c1c2c7', accent: '#2959aa', accentForeground: '#ffffff', sidebar: '#d6d8df' } } };
    const theme = parseTheme(t3);
    expect(theme).toMatchObject({ schemaVersion: 1, id: 'tokyo-night', name: 'Tokyo Night', fontFamily: 'Inter', fontSizePx: 14, density: 'comfortable' });
    expect(theme.variants.dark).toEqual({ sidebar: '#16161e', canvas: '#1a1b26', surface: '#16161e', surfaceRaised: '#1e202e', text: '#c0caf5', textMuted: '#787c99', border: '#292e42', accent: '#7aa2f7', accentInk: '#1a1b26' });
    expect(theme.variants.light).toMatchObject({ canvas: '#e6e7ed', accent: '#2959aa', accentInk: '#ffffff', sidebar: '#d6d8df' });
    expect('colors' in theme).toBe(false); // the flat list is an import alias, not part of a stored theme
    // A flat list alone covers both modes; one with a missing base colour is still refused.
    expect(parseTheme({ name: 'Flat', colors: t3.colors }).variants.light.canvas).toBe('#1a1b26');
    const { accent: _a, ...noAccent } = t3.colors;
    expect(() => parseTheme({ name: 'Broken', colors: noAccent })).toThrow();
    expect(() => parseTheme({ name: 'Bad', colors: { ...t3.colors, accent: 'red; background:url(x)' } })).toThrow();
  });

  it('refuses a theme from a newer schema and keeps unknown additive fields', () => {
    expect(() => parseTheme({ ...fixture('golden-theme.json'), schemaVersion: 99 })).toThrow(SchemaVersionError);
    expect(parseTheme({ ...fixture('golden-theme.json'), futureKnob: 3 })).toMatchObject({ futureKnob: 3 });
  });
});

describe('entities and RPC', () => {
  it('keeps unknown additive fields and refuses data: favicons', () => {
    const tab = { id: 't', state: 0, hlc: '1766000000000:0000:dev00001', fieldHlcs: {}, spaceId: 's', url: 'https://example.com', strictUrlKey: 'k', looseUrlKey: 'k', title: 'T', order: 0, pinned: false, pinnedScope: 'window', keepRunning: false, lastActiveAt: 0, futureField: [1] };
    expect(TabRecordSchema.parse(tab)).toMatchObject({ futureField: [1] });
    expect(TabRecordSchema.safeParse({ ...tab, favIconUrl: 'data:image/png;base64,AAAA' }).success).toBe(false);
    expect(SpaceSchema.safeParse({ id: 's', state: 0, hlc: '1766000000000:0000:dev00001', fieldHlcs: {}, groupId: null, title: 'S', color: 'chartreuse', order: 0, isTemporary: false, spaceKind: 'work', spaceKindSource: 'user', koshaSyncEnabled: false, activeTabId: null, lastOpenedAt: 0, createdAt: 0 }).success).toBe(false);
  });

  it('validates RPC requests and has no suspender or saved-resources actions', () => {
    expect(SwRpcRequestSchema.safeParse({ type: 'SWITCH_SPACE', windowId: 1, targetSpaceId: 's' }).success).toBe(true);
    expect(SwRpcRequestSchema.safeParse({ type: 'SWITCH_SPACE', windowId: '1', targetSpaceId: 's' }).success).toBe(false);
    for (const dropped of ['SUSPEND_TABS', 'SAVE_RESOURCES', 'UPDATE_RESOURCE_SECTION', 'OPEN_RESOURCE_SECTION'])
      expect(SwRpcRequestSchema.safeParse({ type: dropped }).success, dropped).toBe(false);
  });
});

describe('Workona export schema', () => {
  it('accepts the synthetic export and the full-scale generated one', () => {
    const small = WorkonaExportSchema.parse(fixture('workona-export.synthetic.json'));
    expect(small.Workspaces).toHaveLength(2);
    expect(small['Archived Workspaces']).toHaveLength(2);
    const big = WorkonaExportSchema.parse(generateScaleFixture());
    const active = big.Workspaces!.flatMap((g) => g.workspaces!);
    const archived = big['Archived Workspaces']!;
    const all = [...active, ...archived];
    expect(big.Workspaces).toHaveLength(SCALE.groups);
    expect(active).toHaveLength(SCALE.activeSpaces);
    expect(archived).toHaveLength(SCALE.archivedSpaces);
    expect(archived.filter((s) => s.tabs!.length === 0)).toHaveLength(SCALE.emptyArchived);
    expect(active.reduce((n, s) => n + s.tabs!.length, 0)).toBe(SCALE.activeTabs);
    expect(all.reduce((n, s) => n + s.tabs!.length, 0)).toBe(SCALE.totalTabs);
    expect(all.reduce((n, s) => n + s.resources!.length, 0)).toBe(SCALE.resourceSections);
    expect(all.reduce((n, s) => n + s.resources!.reduce((m, r) => m + r.resources!.length, 0), 0)).toBe(SCALE.resourceItems);
    expect(Math.max(...all.map((s) => s.tabs!.length))).toBe(SCALE.maxTabsInSpace);
    expect(Math.max(...big.Workspaces!.map((g) => g.workspaces!.length))).toBe(73);
    expect(Math.min(...big.Workspaces!.map((g) => g.workspaces!.length))).toBeGreaterThanOrEqual(2);
  });

  it('accepts odd shapes without failing', () => {
    expect(WorkonaExportSchema.safeParse({ Workspaces: [{ title: null, workspaces: [{ tabs: [{ url: null }], notes: 7 }] }] }).success).toBe(true);
    expect(WorkonaExportSchema.safeParse({ Workspaces: 'nope' }).success).toBe(false);
  });
});

describe('review round 1 regressions', () => {
  it('a clock knows its high-water mark from the seed and from received stamps, before any tick', () => {
    const clock = createHlcClock('abcd1234', () => 1766000000000, '1766000005000:0001:deadbeef');
    expect(clock.last()).toBe('1766000005000:0001:deadbeef');
    clock.receive('1999999999999:0000:aaaaaaaa');
    expect(clock.last()).toBe('1999999999999:0000:aaaaaaaa');
    clock.receive('1766000000000:0000:aaaaaaaa'); // older: the mark does not go back
    expect(clock.last()).toBe('1999999999999:0000:aaaaaaaa');
    expect(compareHlc(clock.tick(), '1999999999999:0000:aaaaaaaa')).toBe(1);
  });

  it('a settings patch carries only the fields that were sent', () => {
    const req = SwRpcRequestSchema.parse({ type: 'UPDATE_SETTINGS', patch: { appearance: 'light' } });
    expect((req as { patch: object }).patch).toEqual({ appearance: 'light' });
  });

  it('rejects malformed oklch numbers and keeps nested additive theme fields', () => {
    const golden = fixture('golden-theme.json');
    const withAccent = (accent: string) => ({ ...golden, variants: { ...golden.variants, dark: { ...golden.variants.dark, accent } } });
    for (const bad of ['oklch(. .. 1.2.3)', 'oklch(0.5 0.1)', 'oklch(1..2 0.1 20)']) expect(ThemeSchemaV1.safeParse(withAccent(bad)).success, bad).toBe(false);
    expect(ThemeSchemaV1.safeParse(withAccent('oklch(72% .15 250deg / 0.9)')).success).toBe(true);
    const extended = structuredClone(golden);
    extended.variants.dark.futureRole = '#112233';
    extended.futureTop = { kept: true };
    expect(ThemeSchemaV1.parse(extended)).toEqual(extended);
  });

  it('refuses a bridge payload from a newer schema', () => {
    expect(NativeBridgeMessageV1.safeParse({ type: 'library.delta', id: 'x', payload: { schemaVersion: 99 } }).success).toBe(false);
    expect(NativeBridgeMessageV1.safeParse({ type: 'library.delta', id: 'x', payload: { schemaVersion: 1, ops: [] } }).success).toBe(true);
  });

  it('cuts the key off a Tabla share link and leaves every other address alone', () => {
    expect(redactShareKey('https://tabla.pragnyalabs.com/s/tok#k=SECRET')).toBe('https://tabla.pragnyalabs.com/s/tok');
    expect(redactShareKey('https://tabla.pragnyalabs.com/docs#install')).toBe('https://tabla.pragnyalabs.com/docs#install');
    expect(redactShareKey('https://example.com/s/tok#k=x')).toBe('https://example.com/s/tok#k=x');
    expect(redactShareKey('not a url #k=1')).toBe('not a url #k=1');
  });
});

describe('review round 2 regressions', () => {
  it('redacts a share key in schemeless and embedded links', () => {
    expect(redactShareKey('tabla.pragnyalabs.com/s/abc#k=SECRET123')).toBe('tabla.pragnyalabs.com/s/abc');
    expect(redactShareKey('Shared Space - https://tabla.pragnyalabs.com/s/abc#k=SECRET123 (2 tabs)')).toBe('Shared Space - https://tabla.pragnyalabs.com/s/abc (2 tabs)');
    expect(redactShareKey('https://nottabla.pragnyalabs.com.example.com/s/abc#k=1')).toContain('#k=1');
  });

  it('an item marked encrypted must carry a supported envelope', () => {
    const item = { entityType: 'space', entityId: 'x', hlc: '1766000000000:0000:dev00001', state: 0 };
    expect(SyncItemV1.safeParse({ ...item, encrypted: true, payload: { v: 99 } }).success).toBe(false);
    expect(SyncItemV1.safeParse({ ...item, encrypted: false, payload: { title: 'T' } }).success).toBe(true);
    expect(SyncItemV1.safeParse({ ...item, encrypted: true, payload: fixture('golden-encrypted.json') }).success).toBe(true);
  });

  it('share bundles keep additive fields at every level', () => {
    const bundle = fixture('golden-share.json');
    bundle.futureRoot = 1;
    bundle.spaces[0].futureSpace = [2];
    bundle.spaces[0].tabs[0].futureTab = 'x';
    expect(ShareBundleV1.parse(bundle)).toEqual(bundle);
  });
});

describe('review round 3 and the approved design-review changes', () => {
  const hlc = '1766000000000:0000:dev00001';
  const later = '1766000000500:0000:dev00001';
  const space = (): Space => stampNew<Space>({ id: 's', state: 0, groupId: null, title: 'S', color: 'blue', order: 0, isTemporary: false, spaceKind: 'work', spaceKindSource: 'default', koshaSyncEnabled: false, activeTabId: null, lastOpenedAt: 1, createdAt: 1 }, hlc);
  const tab = (url: string, title = 'T'): TabRecord => stampNew<TabRecord>({ id: 't', state: 0, spaceId: 's', url, strictUrlKey: strictUrlKey(url), looseUrlKey: looseUrlKey(url), title, order: 0, pinned: false, pinnedScope: 'window', keepRunning: false, lastActiveAt: 5 }, hlc);

  it('a share key is only cut from a Tabla share host, not from a host that merely ends like one', () => {
    for (const other of ['https://evil-tabla.pragnyalabs.com/s/abc#k=1', 'https://x.tabla.pragnyalabs.com/s/abc#k=1', 'evil-tabla.pragnyalabs.com/s/abc#k=1', 'https://nottabla.pragnyalabs.com/s/abc#k=1']) {
      expect(redactShareKey(other), other).toBe(other);
      expect(hasShareKey(other), other).toBe(false);
    }
    for (const [given, want] of [
      ['https://tabla.pragnyalabs.com/s/abc#k=1', 'https://tabla.pragnyalabs.com/s/abc'],
      ['HTTPS://TABLA.PRAGNYALABS.COM/s/abc#k=1', 'HTTPS://TABLA.PRAGNYALABS.COM/s/abc'],
      ['(tabla.pragnyalabs.com/s/abc#k=1)', '(tabla.pragnyalabs.com/s/abc'],
      ['see "https://tabla.pragnyalabs.com:8443/s/abc#k=1"', 'see "https://tabla.pragnyalabs.com:8443/s/abc'],
    ] as const) expect(redactShareKey(given), given).toBe(want);
  });

  it('every Space is Work or Knowledge; "unclassified" is gone and the source says who chose', () => {
    expect(SpaceKindSchema.options).toEqual(['work', 'knowledge']);
    expect(SpaceKindSourceSchema.options).toEqual(['default', 'user', 'ai']);
    expect(SpaceSchema.safeParse({ ...space(), spaceKind: 'unclassified' }).success).toBe(false);
    expect(SwRpcRequestSchema.safeParse({ type: 'CREATE_SPACE', title: 'x', spaceKind: 'unclassified' }).success).toBe(false);
  });

  it('local-only fields carry no clock, never move the entity clock, and never merge in from outside', () => {
    const s0 = space();
    for (const f of LOCAL_ONLY_FIELDS.spaces) expect(s0.fieldHlcs[f], f).toBeUndefined();
    expect(tab('https://example.com').fieldHlcs.lastActiveAt).toBeUndefined();
    const local = { activeTabId: 't9', lastOpenedAt: 99, spaceKindConfidence: 0.9, spaceKindRationale: 'reading list' };
    expect(patchChanges(s0, local)).toBe(true);
    expect(patchChangesSynced(s0, local)).toBe(false);
    const s1 = stampPatch(s0, local, s0.hlc);
    expect(s1).toMatchObject(local);
    expect(s1.hlc).toBe(hlc);
    expect(s1.fieldHlcs).toEqual(s0.fieldHlcs);
    // A synced edit made together with a local-only one clocks the synced field only.
    const s2 = stampPatch(s1, { title: 'Renamed', lastOpenedAt: 100 }, later);
    expect(s2.hlc).toBe(later);
    expect(s2.fieldHlcs.title).toBe(later);
    expect(s2.fieldHlcs.lastOpenedAt).toBeUndefined();
    // Another device's copy can never overwrite what is open or active here.
    const remote = { ...stampPatch(s0, { title: 'Remote' }, later), activeTabId: 'theirs', lastOpenedAt: 12345 };
    expect(mergeEntity(s1, remote)).toMatchObject({ title: 'Remote', activeTabId: 't9', lastOpenedAt: 99 });
  });

  it('sync items and backups leave out every local-only field and its clock', () => {
    const full = { ...space(), activeTabId: 't1', lastOpenedAt: 9, spaceKindConfidence: 0.8, spaceKindRationale: 'x', pushedHlcByBackend: { server: hlc }, fieldHlcs: { ...space().fieldHlcs, activeTabId: hlc, lastOpenedAt: hlc } };
    const stripped = stripLocalOnly('spaces', full);
    for (const f of LOCAL_ONLY_FIELDS.spaces) { expect(f in stripped, f).toBe(false); expect(f in (stripped.fieldHlcs as object), f).toBe(false); }
    expect(stripped).toMatchObject({ id: 's', title: 'S', spaceKind: 'work', spaceKindSource: 'default', koshaSyncEnabled: false });
    const item = toSyncItem('spaces', full);
    expect(SyncItemV1.safeParse(item).success).toBe(true);
    expect(item).toMatchObject({ entityType: 'space', entityId: 's', hlc, state: 0, encrypted: false });
    for (const f of LOCAL_ONLY_FIELDS.spaces) expect(JSON.stringify(item)).not.toContain(`"${f}"`);
    expect(JSON.stringify(toSyncItem('tabs', tab('https://example.com')))).not.toContain('lastActiveAt');
    // A backup written without them still parses; nothing profile-bound belongs at its top level.
    const backup = { schemaVersion: 1, app: 'tabla', exportedAt: 1, deviceId8: 'dev00001', profileLabel: 'P', spaceGroups: [], spaces: [stripped], tabs: [stripLocalOnly('tabs', tab('https://example.com'))], tabGroups: [] };
    expect(BackupV1.safeParse(backup).success).toBe(true);
    expect(BACKUP_EXCLUDED_KEYS).toEqual(expect.arrayContaining(['deviceId', 'windowBindings', 'vaultWindowId', 'wal', 'syncCursors', 'pushedHlcByBackend']));
    expect(BackupV1.safeParse({ ...backup, snapshots: [{ id: 'v1', spaceId: 's', createdAt: 1, reason: 'switch', activeTabId: null, tabGroups: [], tabs: [{ id: 't', url: 'https://example.com', title: 'T', pinned: false }] }] }).success).toBe(true);
  });

  it('a share key cannot ride out in a sync item or a Kosha envelope', () => {
    const SENTINEL = 'SENTINELKEY42';
    const share = `https://tabla.pragnyalabs.com/s/tok#k=${SENTINEL}`;
    // Capture already strips the key; this is a record that somehow still carries one.
    const leaky = { ...tab(share, `Shared: ${share}`), strictUrlKey: share, looseUrlKey: share };
    expect(JSON.stringify(toSyncItem('tabs', leaky))).not.toContain(SENTINEL);
    const envelope = fixture('golden-kosha.json');
    const withUrl = structuredClone(envelope); withUrl.payload.items[0].url = share;
    const withTitle = structuredClone(envelope); withTitle.payload.items[0].title = `Shared: ${share}`;
    expect(KoshaCaptureEnvelopeV1.safeParse(withUrl).success).toBe(false);
    expect(KoshaCaptureEnvelopeV1.safeParse(withTitle).success).toBe(false);
    // Every other free-text field is guarded too, each on its own.
    const withSpaceTitle = structuredClone(envelope); withSpaceTitle.payload.spaceTitle = `Shared: ${share}`;
    const withKey = structuredClone(envelope); withKey.payload.items[0].strictUrlKey = share;
    const withDescription = structuredClone(envelope); withDescription.payload.items[0].description = `See ${share}`;
    for (const bad of [withSpaceTitle, withKey, withDescription]) expect(KoshaCaptureEnvelopeV1.safeParse(bad).success).toBe(false);
    expect(KoshaCaptureEnvelopeV1.safeParse(envelope).success).toBe(true);
  });

  it('the RPC contract has reorder, a move position, guarded bulk actions, and no folder handle or history actions', () => {
    const ok = (req: unknown) => SwRpcRequestSchema.safeParse(req).success;
    expect(ok({ type: 'REORDER_TABS', spaceId: 's', orderedIds: ['a', 'b'] })).toBe(true);
    expect(ok({ type: 'MOVE_TABS', tabIds: ['a'], fromSpaceId: 's', toSpaceId: 't', toIndex: 0 })).toBe(true);
    expect(ok({ type: 'MOVE_TABS', tabIds: ['a'], fromSpaceId: 's', toSpaceId: 't', toIndex: -1 })).toBe(false);
    expect(ok({ type: 'DUPLICATE_SPACE', spaceId: 's' })).toBe(true);
    // Bulk destructive actions name their targets and the revision their preview was made at.
    expect(ok({ type: 'CLEAR_UNSAVED_CLOSED' })).toBe(false);
    expect(ok({ type: 'CLEAR_UNSAVED_CLOSED', spaceIds: ['s'] })).toBe(false);
    expect(ok({ type: 'CLEAR_UNSAVED_CLOSED', spaceIds: ['s'], expectedLibraryHlc: hlc })).toBe(true);
    expect(ok({ type: 'APPLY_DUPLICATE_CLEANUP', removals: ['a'] })).toBe(false);
    expect(ok({ type: 'APPLY_DUPLICATE_CLEANUP', removals: ['a'], expectedLibraryHlc: hlc })).toBe(true);
    for (const dropped of ['CUSTOM_BACKUP_DIR_SET', 'REOPEN_ALL_UNSAVED', 'EMPTY_ARCHIVE', 'SEARCH_HISTORY']) expect(ok({ type: dropped }), dropped).toBe(false);
  });

  it('one chunk frame always fits under the frame limit, and chunking starts below it', () => {
    // base64 grows 4/3; the envelope (type, transfer id, index) is well under 2 KiB.
    expect(Math.ceil(BRIDGE_CHUNK_DATA_BYTES / 3) * 4 + 2048).toBeLessThanOrEqual(BRIDGE_CHUNK_BYTES);
    expect(BRIDGE_CHUNK_THRESHOLD_BYTES).toBeLessThan(BRIDGE_CHUNK_BYTES);
    expect(BRIDGE_CHUNK_BYTES).toBe(256 * 1024);
  });

  it('the pinned extension id is the one Chrome derives from the manifest key', () => {
    const config = readFileSync(new URL('../../../apps/extension/wxt.config.ts', import.meta.url), 'utf8');
    const key = /MANIFEST_KEY = '([^']+)'/.exec(config)![1]!;
    // Chrome: SHA-256 of the DER public key, first 16 bytes, each hex digit mapped 0-f -> a-p.
    const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
    expect([...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')).toBe(PINNED_EXTENSION_ID);
  });

  it('MCP writes need approval for more than 5 tabs, anything destructive, or a restore', () => {
    const move = (n: number) => McpWriteOpSchema.parse({ op: 'move_tabs', tabIds: Array.from({ length: n }, (_, i) => `t${i}`), fromSpaceId: 'a', toSpaceId: 'b' });
    expect(requiresApproval([move(5)])).toBe(false);
    expect(requiresApproval([move(6)])).toBe(true);
    expect(requiresApproval([move(3), move(3)])).toBe(true); // counted across the whole call
    expect(requiresApproval([{ op: 'close_tabs', spaceId: 'a', tabIds: ['t'] }])).toBe(true);
    expect(requiresApproval([{ op: 'delete_space', spaceId: 'a' }])).toBe(true);
    expect(requiresApproval([{ op: 'archive_space', spaceId: 'a', archived: true }])).toBe(true);
    expect(requiresApproval([{ op: 'archive_space', spaceId: 'a', archived: false }])).toBe(false);
    expect(requiresApproval([{ op: 'rename_space', spaceId: 'a', title: 'x' }, { op: 'set_space_kind', spaceId: 'a', spaceKind: 'knowledge' }])).toBe(false);
    expect(requiresApproval([], true)).toBe(true);
    expect(McpWriteOpSchema.safeParse({ op: 'create_space', title: 'x' }).success).toBe(false); // existing Spaces only
    expect(McpWriteOpSchema.safeParse({ op: 'move_tabs', tabIds: [], fromSpaceId: 'a', toSpaceId: 'b' }).success).toBe(false);
  });

  it('no MCP tool takes a caller-held approval token, and all nine tools are declared', () => {
    expect(MCP_TOOL_NAMES).toEqual(['tabla_list_spaces', 'tabla_search', 'tabla_get_space', 'tabla_propose_organization', 'tabla_apply_changes', 'tabla_restore_snapshot', 'tabla_undo_batch', 'tabla_get_theme', 'tabla_set_theme']);
    for (const name of MCP_TOOL_NAMES) expect(Object.keys(McpTools[name].shape), name).not.toContain('confirmToken');
    expect(McpBridgeRequestSchema.safeParse({ action: 'apply', ops: [] }).success).toBe(false);
  });

  it('Phase 2 settings default to the cheapest model, free auto-classify, and no Kosha address', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ autoClassifySpaces: true, koshaUrl: '', koshaAutoSync: true, anthropicModel: 'claude-haiku-5-5' });
    expect(ANTHROPIC_MODELS[0]).toBe(ANTHROPIC_DEFAULT_MODEL);
    const ok = (req: unknown) => SwRpcRequestSchema.safeParse(req).success;
    expect(ok({ type: 'AI_APPLY_MOVES', moves: [{ tabId: 't', fromSpaceId: 'a', toSpaceId: 'b' }] })).toBe(false); // needs the revision it was previewed at
    expect(ok({ type: 'AI_APPLY_MOVES', moves: [{ tabId: 't', fromSpaceId: 'a', toSpaceId: 'b' }], expectedLibraryHlc: hlc })).toBe(true);
    expect(ok({ type: 'SAVE_SECRET_CONFIG', name: 'openai', value: 'k' })).toBe(false);
    expect(ok({ type: 'SAVE_SECRET_CONFIG', name: 'kosha', value: null })).toBe(true);
  });

  it('the permission asked for a saved address is its origin, https only (plain http only on this machine)', () => {
    expect(originPattern('https://kosha.example.com/some/path?x=1')).toBe('https://kosha.example.com/*');
    expect(originPattern('https://kosha.example.com:8443')).toBe('https://kosha.example.com/*');
    expect(originPattern('http://localhost:8000')).toBe('http://localhost/*');
    expect(originPattern('http://127.0.0.1:8000/api')).toBe('http://127.0.0.1/*');
    expect(originPattern('http://kosha.example.com')).toBeNull();
    expect(originPattern('ftp://x')).toBeNull();
    expect(originPattern('not a url')).toBeNull();
  });

  it('a folder-sync line and snapshot hold plain sync items', () => {
    const item = toSyncItem('tabs', fixture('golden-loose-entities.json').tab);
    expect(FolderSyncV1.shape.op.safeParse({ deviceId: 'd', hlc: item.hlc, item }).success).toBe(true);
    expect(FolderSyncV1.shape.snapshot.safeParse({ schemaVersion: 1, deviceId: 'd', libraryHlc: item.hlc, writtenAt: 1, items: [item] }).success).toBe(true);
    expect(FolderSyncV1.shape.snapshot.safeParse({ schemaVersion: 2, deviceId: 'd', libraryHlc: item.hlc, writtenAt: 1, items: [] }).success).toBe(false);
  });
});

describe('a clock put back after abandoned work', () => {
  it('issues the same next timestamp as if the abandoned ticks had never happened', () => {
    let now = 1_766_000_000_000;
    const clock = createHlcClock('dev0000a', () => now);
    clock.tick();
    const before = clock.last();
    const saved = clock.state();
    clock.tick(); clock.tick();
    clock.receive('1766000009999:0003:otherdev');
    clock.restore(saved);
    expect(clock.last()).toBe(before);
    expect(clock.tick()).toBe('1766000000000:0001:dev0000a');
    now += 5;
    expect(clock.tick()).toBe('1766000000005:0000:dev0000a');
  });
});

describe('share links on a self-hosted server', () => {
  afterEach(() => { setShareLinkHosts([]); });

  it('one registry makes every caller strip the key of a custom share host', () => {
    const link = 'https://tabs.example.org/s/tok#k=SECRET';
    expect(redactShareKey(link)).toBe(link); // not a share host yet
    expect(setShareLinkHosts(['tabs.example.org'])).toEqual(['tabs.example.org']);
    expect(setShareLinkHosts(['Tabs.Example.org'])).toEqual([]); // already known: nothing new to sweep
    expect(redactShareKey(link)).toBe('https://tabs.example.org/s/tok');
    expect(hasShareKey(`see ${link}`)).toBe(true);
    // The built-in host is never dropped by naming another.
    expect(redactShareKey('https://tabla.pragnyalabs.com/s/tok#k=SECRET')).toBe('https://tabla.pragnyalabs.com/s/tok');
    expect(getShareLinkHosts()).toEqual(['tabla.pragnyalabs.com', 'tabs.example.org']);
    setShareLinkHosts([]);
    expect(redactShareKey(link)).toBe(link);
  });

  it('the host of a server address is found whatever its port or path, and nothing else is', () => {
    expect(shareHostOf('https://Tabs.Example.org:8443/base/')).toBe('tabs.example.org');
    expect(shareHostOf('http://localhost:8070')).toBe('localhost');
    expect(shareHostOf('ftp://tabs.example.org')).toBeUndefined();
    expect(shareHostOf('not a url')).toBeUndefined();
  });

  it('a sync item never carries a share key, in a tab or in a Space description', () => {
    setShareLinkHosts(['tabs.example.org']);
    const loose = fixture('golden-loose-entities.json');
    const keyed = (host: string) => `https://${host}/s/tok#k=SECRET`;
    for (const host of ['tabla.pragnyalabs.com', 'tabs.example.org']) {
      const tab = toSyncItem('tabs', { ...loose.tab, url: keyed(host), title: `Shared ${keyed(host)}`, strictUrlKey: keyed(host), looseUrlKey: keyed(host), favIconUrl: keyed(host) });
      const space = toSyncItem('spaces', { ...loose.space, title: keyed(host), description: `notes ${keyed(host)}` });
      expect(JSON.stringify([tab, space]), host).not.toContain('SECRET');
    }
  });

  it('the share API shapes accept what the server sends and refuse a passcode-locked answer that leaks ciphertext fields as unlocked', () => {
    const ciphertext = fixture('golden-encrypted.vector.json').share.payload;
    expect(ShareCreateRequestV1.safeParse({ shareId: 'sh_1', ciphertext, expiresInDays: null }).success).toBe(true);
    expect(ShareCreateRequestV1.safeParse({ shareId: 'sh_1', ciphertext, expiresInDays: 366 }).success).toBe(false);
    expect(SharePublicResponseV1.parse({ locked: true, expiresAt: null })).toEqual({ locked: true, expiresAt: null });
    expect(SharePublicResponseV1.safeParse({ locked: false, expiresAt: null }).success).toBe(false);
    expect(SharePublicResponseV1.safeParse({ locked: false, shareId: 'sh_1', ciphertext, createdAt: 1, expiresAt: 2 }).success).toBe(true);
  });

  it('a push may say which server change the device last merged', () => {
    const push = fixture('golden-sync.json').body;
    expect(SyncPushRequestV1.parse(push).baseServerCursor).toBe('41');
    const { baseServerCursor: _, ...older } = push;
    expect(SyncPushRequestV1.safeParse(older).success).toBe(true);
  });
});

it('matches the iPhone URL identity vectors', () => {
  for (const [url, strict, loose] of fixture('golden-url-keys.json')) {
    expect(strictUrlKey(url)).toBe(strict);
    expect(looseUrlKey(url)).toBe(loose);
  }
});

it('agrees with the iPhone URL key vectors', () => {
  for (const [url, strict, loose] of fixture('golden-url-keys.json')) {
    expect(strictUrlKey(url)).toBe(strict);
    expect(looseUrlKey(url)).toBe(loose);
  }
});
