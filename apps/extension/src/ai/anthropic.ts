import { ANTHROPIC_ENDPOINT, JEV_ACCEPT_THRESHOLD, type AiClassifyResult, type AiMove, type AnthropicModel } from '@tabla/shared-schema';
import { LETTERS, classifyPrompt, firstJsonObject, movesPrompt, namePrompt, shortlistSpaces, type PromptSpace } from './prompts';

/** A failure the person can act on: a bad key, a refusal, the service being down. */
export class AiProviderError extends Error {
  constructor(public readonly kind: 'auth' | 'refused' | 'rate-limited' | 'network' | 'bad-reply', message: string) { super(message); }
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The person's own Anthropic key, used straight from the browser. Sent only when they click an AI
 * action. No sampling parameters are sent (current models reject them); depth is set with effort.
 */
export class AnthropicClient {
  constructor(private readonly fetch: Fetch, private readonly apiKey: string, private readonly model: AnthropicModel) {}

  private async ask(prompt: { system: string; user: string }, maxTokens: number): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(ANTHROPIC_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        body: JSON.stringify({ model: this.model, max_tokens: maxTokens, system: prompt.system, messages: [{ role: 'user', content: prompt.user }], output_config: { effort: 'low' } }),
      });
    } catch { throw new AiProviderError('network', 'Could not reach api.anthropic.com.'); }
    if (res.status === 401 || res.status === 403) throw new AiProviderError('auth', 'Anthropic did not accept this key.');
    if (res.status === 429 || res.status === 529) throw new AiProviderError('rate-limited', 'Anthropic is busy. Try again in a moment.');
    if (!res.ok) throw new AiProviderError('network', `Anthropic answered with an error (${res.status}).`);
    const body = (await res.json().catch(() => undefined)) as { stop_reason?: string; content?: Array<{ type: string; text?: string }> } | undefined;
    // A refusal arrives as a normal 200: check it before reading any content.
    if (body?.stop_reason === 'refusal') throw new AiProviderError('refused', 'Claude declined to look at these tabs.');
    const text = (body?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    const json = firstJsonObject(text);
    if (json === undefined) throw new AiProviderError('bad-reply', body?.stop_reason === 'max_tokens' ? 'Claude ran out of room before answering.' : 'Claude answered in a form Tabla could not read.');
    return json;
  }

  async suggestName(space: PromptSpace): Promise<string> {
    const out = (await this.ask(namePrompt(space), 2000)) as { title?: unknown };
    const title = typeof out.title === 'string' ? out.title.trim().replace(/^["']|["'.]$/g, '').slice(0, 60) : '';
    if (!title) throw new AiProviderError('bad-reply', 'Claude did not suggest a name.');
    return title;
  }

  async classify(space: PromptSpace): Promise<AiClassifyResult> {
    const out = (await this.ask(classifyPrompt(space), 2000)) as { kind?: unknown; confidence?: unknown; rationale?: unknown };
    if (out.kind !== 'work' && out.kind !== 'knowledge') throw new AiProviderError('bad-reply', 'Claude did not choose Work or Knowledge.');
    const confidence = typeof out.confidence === 'number' ? Math.min(1, Math.max(0, out.confidence)) : 0.5;
    return { spaceKind: out.kind, confidence, rationale: typeof out.rationale === 'string' ? out.rationale.slice(0, 200) : '', provider: 'anthropic' };
  }

  async suggestMoves(space: PromptSpace, candidates: PromptSpace[], everyTab: boolean): Promise<AiMove[]> {
    const shortlist = shortlistSpaces(space, candidates);
    if (shortlist.length === 0 || space.tabs.length === 0) return [];
    const out = (await this.ask(movesPrompt(space, shortlist, everyTab), 4000)) as { moves?: unknown };
    const moves: AiMove[] = [];
    const seen = new Set<string>();
    for (const m of Array.isArray(out.moves) ? (out.moves as Array<Record<string, unknown>>) : []) {
      // Only tabs that were listed, only Spaces that were offered: anything else is dropped, never guessed.
      const tab = typeof m?.tab === 'number' ? space.tabs[m.tab - 1] : undefined;
      const to = typeof m?.to === 'string' ? shortlist[LETTERS.indexOf(m.to.trim().toUpperCase())] : undefined;
      const confidence = typeof m?.confidence === 'number' ? Math.min(1, Math.max(0, m.confidence)) : 0;
      if (!tab || !to || seen.has(tab.id) || (!everyTab && confidence < JEV_ACCEPT_THRESHOLD)) continue;
      seen.add(tab.id);
      moves.push({ tabId: tab.id, fromSpaceId: space.id, toSpaceId: to.id, rationale: typeof m.why === 'string' ? m.why.slice(0, 200) : '', confidence });
    }
    return moves;
  }
}
