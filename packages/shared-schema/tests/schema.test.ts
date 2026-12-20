import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  BUILT_IN_THEMES, EncryptedPayloadV1, KoshaCaptureEnvelopeV1, NativeBridgeMessageV1, SchemaVersionError, ShareBundleV1, SpaceSchema,
  SwRpcRequestSchema, SyncEnvelopeV1, SyncItemV1, TabRecordSchema, ThemeSchemaV1, WorkonaExportSchema, compareHlc, createHlcClock, domainOf, formatHlc,
  isRestorableUrl, looseUrlKey, mergeEntity, parseHlc, parseTheme, redactShareKey, smartSessionTitle, stampNew, stampPatch, strictUrlKey, themeCssVars, displayTitle,
  type HlcEntity,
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

describe('golden fixtures', () => {
  it('round-trip through their schemas unchanged', () => {
    const cases: Array<[string, { parse: (v: unknown) => unknown }]> = [
      ['golden-sync.json', SyncEnvelopeV1], ['golden-encrypted.json', EncryptedPayloadV1], ['golden-share.json', ShareBundleV1],
      ['golden-kosha.json', KoshaCaptureEnvelopeV1], ['golden-theme.json', ThemeSchemaV1],
    ];
    for (const [file, schema] of cases) expect(schema.parse(fixture(file)), file).toEqual(fixture(file));
    const bridge = fixture('golden-bridge.json') as unknown[];
    expect(bridge.map((m) => NativeBridgeMessageV1.parse(m))).toEqual(bridge);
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
      t.colors.accent = bad;
      expect(ThemeSchemaV1.safeParse(t).success, bad).toBe(false);
      const s = structuredClone(golden);
      s.variants.dark.spaceColors.red = bad;
      expect(ThemeSchemaV1.safeParse(s).success, `space ${bad}`).toBe(false);
    }
    const ok = structuredClone(golden);
    ok.colors.accent = 'oklch(0.72 0.15 250)';
    expect(ThemeSchemaV1.safeParse(ok).success).toBe(true);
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
    for (const bad of ['oklch(. .. 1.2.3)', 'oklch(0.5 0.1)', 'oklch(1..2 0.1 20)']) expect(ThemeSchemaV1.safeParse({ ...golden, colors: { ...golden.colors, accent: bad } }).success, bad).toBe(false);
    expect(ThemeSchemaV1.safeParse({ ...golden, colors: { ...golden.colors, accent: 'oklch(72% .15 250deg / 0.9)' } }).success).toBe(true);
    const extended = structuredClone(golden);
    extended.variants.dark.futureRole = '#112233';
    extended.colors.futureBase = '#445566';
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
