import { JEV_ACCEPT_THRESHOLD, JEV_ENDPOINT, JEV_MODEL, type AiClassifyResult, type AiMove } from '@tabla/shared-schema';
import { AiProviderError } from './anthropic';
import { LETTERS, shortlistSpaces, type PromptSpace } from './prompts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** The most tabs one request asks about: each tab is one question. */
const JEV_MAX_TABS = 20;

/**
 * TypeSafe Jev (System 1). It answers fixed-form questions only: pick one of these, with a
 * confidence. So it can sort a Space into Work or Knowledge and pick a destination among a few
 * Spaces; it cannot write a name, and Tabla never asks it to.
 */
export class JevClient {
  constructor(private readonly fetch: Fetch, private readonly apiKey: string) {}

  private async ask(state: Record<string, unknown>, questions: Record<string, unknown>): Promise<Record<string, { choice?: unknown; confidence?: unknown }>> {
    let res: Response;
    try {
      res = await this.fetch(JEV_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` }, body: JSON.stringify({ model: JEV_MODEL, state, questions }) });
    } catch { throw new AiProviderError('network', 'Could not reach api.typesafe.ai.'); }
    if (res.status === 401 || res.status === 403) throw new AiProviderError('auth', 'TypeSafe did not accept this key.');
    if (res.status === 429) throw new AiProviderError('rate-limited', 'Jev is busy. Try again in a moment.');
    if (!res.ok) throw new AiProviderError('network', `Jev answered with an error (${res.status}).`);
    const body = (await res.json().catch(() => undefined)) as { answers?: Record<string, { choice?: unknown; confidence?: unknown }> } | undefined;
    if (!body?.answers || typeof body.answers !== 'object') throw new AiProviderError('bad-reply', 'Jev answered in a form Tabla could not read.');
    return body.answers;
  }

  async classify(space: PromptSpace): Promise<AiClassifyResult> {
    const answers = await this.ask(
      { workspace_title: space.title, tabs: space.tabs.map((t) => `${t.title} — ${t.url}`) },
      { kind: { type: 'choice', instructions: 'Is this browser workspace for active work, or a collection kept for reading and reference?', criteria: { work: 'Active tasks: tools, tickets, documents being edited, dashboards, communication', knowledge: 'Kept to read or refer to: articles, papers, documentation, reference, bookmarks' } } },
    );
    const kind = answers.kind?.choice;
    if (kind !== 'work' && kind !== 'knowledge') throw new AiProviderError('bad-reply', 'Jev did not choose Work or Knowledge.');
    return { spaceKind: kind, confidence: typeof answers.kind?.confidence === 'number' ? answers.kind.confidence : 0, rationale: '', provider: 'jev' };
  }

  /** One question per tab: stay, or one of at most 8 Spaces. Only confident answers become moves. */
  async suggestMoves(space: PromptSpace, candidates: PromptSpace[]): Promise<AiMove[]> {
    const shortlist = shortlistSpaces(space, candidates);
    const tabs = space.tabs.slice(0, JEV_MAX_TABS);
    if (shortlist.length === 0 || tabs.length === 0) return [];
    const criteria: Record<string, string> = { stay: `It belongs in "${space.title}", where it is now` };
    shortlist.forEach((s, i) => { criteria[LETTERS[i]!] = `"${s.title}" (pages like: ${s.tabs.slice(0, 3).map((t) => t.title).join('; ') || 'none yet'})`; });
    const questions = Object.fromEntries(tabs.map((_, i) => [`tab_${i + 1}`, { type: 'choice', instructions: `Which workspace does the page in \`tab_${i + 1}\` belong in?`, criteria }]));
    const state = { current_workspace: space.title, ...Object.fromEntries(tabs.map((t, i) => [`tab_${i + 1}`, `${t.title} — ${t.url}`])) };
    const answers = await this.ask(state, questions);
    const moves: AiMove[] = [];
    tabs.forEach((tab, i) => {
      const a = answers[`tab_${i + 1}`];
      const to = typeof a?.choice === 'string' ? shortlist[LETTERS.indexOf(a.choice)] : undefined;
      const confidence = typeof a?.confidence === 'number' ? a.confidence : 0;
      if (to && confidence >= JEV_ACCEPT_THRESHOLD) moves.push({ tabId: tab.id, fromSpaceId: space.id, toSpaceId: to.id, rationale: '', confidence });
    });
    return moves;
  }
}
