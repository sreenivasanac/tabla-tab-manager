import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { AiAction } from '@tabla/shared-schema';
import { AiProviderError, AnthropicClient } from '../../src/ai/anthropic';
import { nextToClassify, tabsKey } from '../../src/ai/classifier';
import { JevClient } from '../../src/ai/jev';
import { firstJsonObject, promptSpace, shortlistSpaces, type PromptSpace } from '../../src/ai/prompts';
import { capabilityMap, mayRunUnasked, missingFor, providerFor } from '../../src/ai/router';
import { ANTHROPIC_ENDPOINT, JEV_ENDPOINT } from '@tabla/shared-schema';
// The two provider sites, as the origin patterns the browser is asked for.
const CLAUDE_SITE = `${new URL(ANTHROPIC_ENDPOINT).origin}/*`;
const JEV_SITE = `${new URL(JEV_ENDPOINT).origin}/*`;
void CLAUDE_SITE; void JEV_SITE;

const space = (id: string, title: string, tabs: Array<[string, string]>): PromptSpace => ({ id, title, tabs: tabs.map(([t, url], i) => ({ id: `${id}-t${i + 1}`, title: t, url })) });
const inbox = space('inbox', 'Inbox', [['Lamport timestamps', 'papers.example.org/lamport'], ['Sourdough starter', 'bread.example.com/starter'], ['Quarterly invoice', 'billing.example.com/q3']]);
const others = [space('research', 'Distributed systems', [['Hybrid logical clocks', 'papers.example.org/hlc']]), space('baking', 'Baking', [['Sourdough hydration', 'bread.example.com/hydration']])];

function fakeFetch(reply: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit; body: any }> = [];
  const fetch = async (url: string, init?: RequestInit) => { calls.push({ url, init: init!, body: JSON.parse(String(init!.body)) }); return new Response(JSON.stringify(reply), { status }); };
  return { fetch, calls };
}
const claude = (text: string, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }] });

describe('provider capabilities', () => {
  // The table from the plan, written out: which provider runs each action for each set of providers.
  const cases: Array<[string, { appleIntelligence: boolean; anthropic: boolean; jev: boolean }, Record<AiAction, string | undefined>]> = [
    ['nothing', { appleIntelligence: false, anthropic: false, jev: false }, { suggestName: undefined, classify: undefined, moves: undefined, reorganize: undefined }],
    ['Jev only', { appleIntelligence: false, anthropic: false, jev: true }, { suggestName: undefined, classify: 'jev', moves: 'jev', reorganize: undefined }],
    ['Claude only', { appleIntelligence: false, anthropic: true, jev: false }, { suggestName: 'anthropic', classify: 'anthropic', moves: 'anthropic', reorganize: 'anthropic' }],
    ['Mac app only', { appleIntelligence: true, anthropic: false, jev: false }, { suggestName: 'apple-intelligence', classify: 'apple-intelligence', moves: 'apple-intelligence', reorganize: 'apple-intelligence' }],
    ['Claude + Jev', { appleIntelligence: false, anthropic: true, jev: true }, { suggestName: 'anthropic', classify: 'anthropic', moves: 'anthropic', reorganize: 'anthropic' }],
    ['everything', { appleIntelligence: true, anthropic: true, jev: true }, { suggestName: 'apple-intelligence', classify: 'apple-intelligence', moves: 'apple-intelligence', reorganize: 'apple-intelligence' }],
  ];
  it.each(cases)('%s', (_name, available, expected) => {
    for (const action of Object.keys(expected) as AiAction[]) expect(providerFor(action, available), action).toBe(expected[action]);
    expect(capabilityMap(available)).toEqual(Object.fromEntries(Object.entries(expected).filter(([, v]) => v)));
  });

  it('only the on-Mac model may run without being asked', () => {
    expect(mayRunUnasked('apple-intelligence')).toBe(true);
    expect(mayRunUnasked('anthropic')).toBe(false);
    expect(mayRunUnasked('jev')).toBe(false);
    expect(mayRunUnasked(undefined)).toBe(false);
  });

  it('says what is missing, and that Jev cannot write names', () => {
    expect(missingFor('suggestName', { appleIntelligence: false, anthropic: false, jev: false })).toBe('Suggest name needs the Mac app or a Claude key');
    expect(missingFor('suggestName', { appleIntelligence: false, anthropic: false, jev: true })).toBe('Suggest name needs the Mac app or a Claude key. Jev can classify and move tabs, not write names.');
    expect(missingFor('classify', { appleIntelligence: false, anthropic: false, jev: false })).toContain('a Jev key');
  });
});

describe('prompts', () => {
  it('a share link key and query parameters never reach a prompt', () => {
    const p = promptSpace({ id: 's', title: 'Shared https://tabla.pragnyalabs.com/s/tok#k=SENTINELKEY42' }, [{ id: 't', title: 'See tabla.pragnyalabs.com/s/abc#k=SENTINELKEY42', url: 'https://tabla.pragnyalabs.com/s/abc#k=SENTINELKEY42' }, { id: 'u', title: 'Reset', url: 'https://app.example.com/reset?token=SECRETTOKEN#frag' }]);
    const text = JSON.stringify(p);
    expect(text).not.toContain('SENTINELKEY42');
    expect(text).not.toContain('SECRETTOKEN');
    expect(p.tabs[1]!.url).toBe('app.example.com/reset');
  });

  it('offers at most 8 destinations, the most related first', () => {
    const many = Array.from({ length: 30 }, (_, i) => space(`s${i}`, `Unrelated ${i}`, [[`Page ${i}`, `site${i}.example.com`]]));
    const list = shortlistSpaces(inbox, [...many, ...others]);
    expect(list.length).toBe(8);
    expect(list.slice(0, 2).map((s) => s.id).sort()).toEqual(['baking', 'research']);
  });

  it('reads the first JSON object out of any reply, and never throws', () => {
    expect(firstJsonObject('Sure! ```json\n{"title": "A {b} \\"c\\""}\n``` done')).toEqual({ title: 'A {b} "c"' });
    expect(firstJsonObject('no json here')).toBeUndefined();
    expect(firstJsonObject('{"cut": ')).toBeUndefined();
    fc.assert(fc.property(fc.string(), (text) => { firstJsonObject(text); }));
    fc.assert(fc.property(fc.jsonValue().filter((v) => typeof v === 'object' && v !== null && !Array.isArray(v)), fc.string().filter((s) => !s.includes('{')), (obj, lead) => {
      expect(firstJsonObject(`${lead}${JSON.stringify(obj)} trailing`)).toEqual(JSON.parse(JSON.stringify(obj)));
    }));
  });
});

describe('Anthropic client', () => {
  it('asks the chosen model with low effort, no sampling parameters, and the browser-access header', async () => {
    const { fetch, calls } = fakeFetch(claude('{"title": "Clock papers"}'));
    expect(await new AnthropicClient(fetch, 'sk-ant-test', 'claude-haiku-5-5').suggestName(inbox)).toBe('Clock papers');
    const { url, init, body } = calls[0]!;
    expect(url).toBe(ANTHROPIC_ENDPOINT);
    expect(init.headers).toMatchObject({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' });
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.output_config).toEqual({ effort: 'low' });
    for (const banned of ['temperature', 'top_p', 'top_k', 'thinking']) expect(body).not.toHaveProperty(banned);
    expect(body.messages[0].content).toContain('Lamport timestamps');
    const sonnet = fakeFetch(claude('{"title": "X"}'));
    await new AnthropicClient(sonnet.fetch, 'k', 'claude-sonnet-5-5').suggestName(inbox);
    expect(sonnet.calls[0]!.body.model).toBe('claude-sonnet-5-5');
  });

  it('classifies, and clamps a confidence outside 0 to 1', async () => {
    const { fetch } = fakeFetch(claude('{"kind":"knowledge","confidence":1.7,"rationale":"Papers and references"}'));
    expect(await new AnthropicClient(fetch, 'k', 'claude-haiku-5-5').classify(inbox)).toEqual({ spaceKind: 'knowledge', confidence: 1, rationale: 'Papers and references', provider: 'anthropic' });
  });

  it('keeps only moves of listed tabs into offered Spaces, and only confident ones unless reorganizing', async () => {
    // The letters follow the order the Spaces were offered in.
    const letter = (id: string) => 'AB'[shortlistSpaces(inbox, others).findIndex((s) => s.id === id)]!;
    const reply = claude(JSON.stringify({ moves: [
      { tab: 1, to: letter('research'), why: 'about clocks', confidence: 0.93 }, { tab: 2, to: letter('baking'), why: 'baking', confidence: 0.6 },
      { tab: 9, to: 'A', why: 'no such tab', confidence: 0.99 }, { tab: 3, to: 'Z', why: 'no such space', confidence: 0.99 }, { tab: 1, to: letter('baking'), why: 'duplicate', confidence: 0.99 },
    ] }));
    const misplaced = await new AnthropicClient(fakeFetch(reply).fetch, 'k', 'claude-haiku-5-5').suggestMoves(inbox, others, false);
    expect(misplaced).toEqual([{ tabId: 'inbox-t1', fromSpaceId: 'inbox', toSpaceId: 'research', rationale: 'about clocks', confidence: 0.93 }]);
    const all = await new AnthropicClient(fakeFetch(reply).fetch, 'k', 'claude-haiku-5-5').suggestMoves(inbox, others, true);
    expect(all.map((m) => [m.tabId, m.toSpaceId])).toEqual([['inbox-t1', 'research'], ['inbox-t2', 'baking']]);
  });

  it('reports a refusal, a bad key, a busy service and an unreadable answer as what they are', async () => {
    const run = (reply: unknown, status = 200) => new AnthropicClient(fakeFetch(reply, status).fetch, 'k', 'claude-haiku-5-5').classify(inbox).catch((e) => e as AiProviderError);
    expect(await run({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: null }, content: [] })).toMatchObject({ kind: 'refused' });
    expect(await run({ error: {} }, 401)).toMatchObject({ kind: 'auth' });
    expect(await run({ error: {} }, 429)).toMatchObject({ kind: 'rate-limited' });
    expect(await run(claude('I think it is knowledge.'))).toMatchObject({ kind: 'bad-reply' });
    expect(await run(claude('{"kind":"play"}'))).toMatchObject({ kind: 'bad-reply' });
    const offline = await new AnthropicClient(async () => { throw new TypeError('Failed to fetch'); }, 'k', 'claude-haiku-5-5').classify(inbox).catch((e) => e);
    expect(offline).toMatchObject({ kind: 'network' });
    // The key is in none of the messages a person might see.
    for (const e of [await run({ error: {} }, 401), offline]) expect(String(e.message)).not.toContain('sk-');
  });
});

describe('Jev client', () => {
  it('classifies with one choice question and reads the choice and its confidence', async () => {
    const { fetch, calls } = fakeFetch({ answers: { kind: { choice: 'knowledge', confidence: 0.88 } } });
    expect(await new JevClient(fetch, 'jev-key').classify(inbox)).toEqual({ spaceKind: 'knowledge', confidence: 0.88, rationale: '', provider: 'jev' });
    expect(calls[0]!.url).toBe(JEV_ENDPOINT);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer jev-key');
    expect(calls[0]!.body.model).toBe('jev-latest');
    expect(calls[0]!.body.questions.kind).toMatchObject({ type: 'choice', criteria: { work: expect.any(String), knowledge: expect.any(String) } });
  });

  it('asks one choice per tab among at most 8 Spaces plus "stay", and keeps answers at 0.80 or above', async () => {
    const many = [...others, ...Array.from({ length: 20 }, (_, i) => space(`x${i}`, `Other ${i}`, []))];
    const letter = (id: string) => 'ABCDEFGH'[shortlistSpaces(inbox, many).findIndex((s) => s.id === id)]!;
    const { fetch, calls } = fakeFetch({ answers: { tab_1: { choice: letter('research'), confidence: 0.91 }, tab_2: { choice: letter('baking'), confidence: 0.79 }, tab_3: { choice: 'stay', confidence: 0.99 } } });
    const moves = await new JevClient(fetch, 'k').suggestMoves(inbox, many);
    expect(moves).toEqual([{ tabId: 'inbox-t1', fromSpaceId: 'inbox', toSpaceId: 'research', rationale: '', confidence: 0.91 }]);
    const q = calls[0]!.body.questions;
    expect(Object.keys(q)).toEqual(['tab_1', 'tab_2', 'tab_3']);
    expect(Object.keys(q.tab_1.criteria).length).toBe(9); // stay + 8
    expect(q.tab_1.type).toBe('choice');
  });

  it('has no way to write a name or reorganize', () => {
    const jev = new JevClient(fakeFetch({}).fetch, 'k') as unknown as Record<string, unknown>;
    expect(jev.suggestName).toBeUndefined();
    expect(jev.reorganize).toBeUndefined();
  });

  it('a malformed answer is an error, not a guess', async () => {
    await expect(new JevClient(fakeFetch({ nope: 1 }).fetch, 'k').classify(inbox)).rejects.toMatchObject({ kind: 'bad-reply' });
    await expect(new JevClient(fakeFetch({ answers: { kind: { choice: 'maybe' } } }).fetch, 'k').classify(inbox)).rejects.toMatchObject({ kind: 'bad-reply' });
  });
});

describe('background classification picks', () => {
  const sp = (id: string, over: Record<string, unknown> = {}) => ({ id, state: 0, isTemporary: false, spaceKindSource: 'default', ...over }) as never;
  const tabs = (n: number) => Array.from({ length: n }, (_, i) => ({ looseUrlKey: `k${i}` })) as never[];
  it('only active, named Spaces nobody has typed, with tabs, not already looked at as they are', () => {
    const tabsOf = (id: string) => (id === 'empty' ? [] : tabs(3));
    expect(nextToClassify([sp('temp', { isTemporary: true }), sp('archived', { state: 1 }), sp('user', { spaceKindSource: 'user' }), sp('ai', { spaceKindSource: 'ai' }), sp('empty'), sp('seen', { spaceKindCheckedKey: tabsKey(tabs(3)) }), sp('next')], tabsOf)?.id).toBe('next');
    expect(nextToClassify([sp('seen', { spaceKindCheckedKey: tabsKey(tabs(3)) })], tabsOf)).toBeUndefined();
    // Its tabs changed since it was skipped: it is looked at again.
    expect(nextToClassify([sp('seen', { spaceKindCheckedKey: tabsKey(tabs(2)) })], tabsOf)?.id).toBe('seen');
  });
  it('the fingerprint ignores order and changes with the set of pages', () => {
    const a = [{ looseUrlKey: 'x' }, { looseUrlKey: 'y' }];
    expect(tabsKey(a)).toBe(tabsKey([...a].reverse()));
    expect(tabsKey(a)).not.toBe(tabsKey([{ looseUrlKey: 'x' }, { looseUrlKey: 'z' }]));
    expect(tabsKey(a)).not.toBe(tabsKey([{ looseUrlKey: 'x' }]));
  });
});
