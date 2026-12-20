import { AI_MAX_TABS_PER_PROMPT, AI_SHORTLIST, domainOf, redactShareKey, type Space, type TabRecord } from '@tabla/shared-schema';

// What the optional cloud providers are shown, and how their answers are read. Only titles and
// addresses ever leave the browser, only when the person clicks an AI action, and a Tabla share
// link loses its key first.

export interface PromptTab { id: string; title: string; url: string }
export interface PromptSpace { id: string; title: string; tabs: PromptTab[] }

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** Query strings and fragments often carry tokens and ids: the model gets the page, not its parameters. */
function bareUrl(raw: string): string {
  try { const u = new URL(raw); return clip(`${u.hostname}${u.pathname === '/' ? '' : u.pathname}`, 120); } catch { return clip(domainOf(raw), 120); }
}

export function promptTab(t: Pick<TabRecord, 'id' | 'title' | 'url'>): PromptTab {
  return { id: t.id, title: clip(redactShareKey(t.title), 120), url: bareUrl(redactShareKey(t.url)) };
}
export function promptSpace(space: Pick<Space, 'id' | 'title'>, tabs: Array<Pick<TabRecord, 'id' | 'title' | 'url'>>): PromptSpace {
  return { id: space.id, title: clip(redactShareKey(space.title), 80), tabs: tabs.slice(0, AI_MAX_TABS_PER_PROMPT).map(promptTab) };
}

const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
const spaceWords = (s: PromptSpace) => words(`${s.title} ${s.tabs.map((t) => `${t.title} ${t.url}`).join(' ')}`);

/**
 * The few Spaces worth offering as destinations: those that share the most telling words with the
 * tabs being placed. A word found in few Spaces counts for much, one found in all of them ("com",
 * "docs") for almost nothing. Keeps a prompt small however many Spaces the library has.
 */
export function shortlistSpaces(from: PromptSpace, candidates: PromptSpace[], limit = AI_SHORTLIST): PromptSpace[] {
  const mine = spaceWords(from);
  const theirs = candidates.map(spaceWords);
  const seenIn = new Map<string, number>();
  for (const set of theirs) for (const w of set) seenIn.set(w, (seenIn.get(w) ?? 0) + 1);
  const score = (set: Set<string>) => { let total = 0; for (const w of set) if (mine.has(w)) total += Math.log(1 + candidates.length / seenIn.get(w)!); return total; };
  return candidates
    .map((c, i) => ({ c, i, score: score(theirs[i]!) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.c);
}

const tabLines = (tabs: PromptTab[]) => tabs.map((t, i) => `${i + 1}. ${t.title} — ${t.url}`).join('\n');
export const LETTERS = 'ABCDEFGH';

export const namePrompt = (space: PromptSpace) => ({
  system: 'You name browser workspaces. Reply with JSON only: {"title": string}. The title is 1 to 4 words, in the language of the tabs, with normal capitalisation, no quotes and no trailing punctuation.',
  user: `Tabs in this workspace:\n${tabLines(space.tabs)}`,
});

export const classifyPrompt = (space: PromptSpace) => ({
  system: 'You sort browser workspaces into "work" (active tasks: tools, tickets, documents being edited, dashboards, communication) or "knowledge" (things kept to read or refer to: articles, papers, documentation, reference, bookmarks). Reply with JSON only: {"kind": "work" | "knowledge", "confidence": number between 0 and 1, "rationale": string of at most 12 words}.',
  user: `Workspace: ${space.title}\nTabs:\n${tabLines(space.tabs)}`,
});

export const movesPrompt = (space: PromptSpace, shortlist: PromptSpace[], everyTab: boolean) => ({
  system: `You tidy browser tabs across existing workspaces. ${everyTab ? 'For each tab that has a clearly better home among the listed workspaces, propose moving it.' : 'Propose a move only for a tab that clearly does not belong in its current workspace and clearly belongs in one of the listed workspaces.'} Most tabs should stay. Never invent a workspace. Reply with JSON only: {"moves": [{"tab": tab number, "to": workspace letter, "why": string of at most 12 words, "confidence": number between 0 and 1}]}.`,
  user: `Current workspace: ${space.title}\nIts tabs:\n${tabLines(space.tabs)}\n\nOther workspaces:\n${shortlist.map((s, i) => `${LETTERS[i]}. ${s.title} (e.g. ${s.tabs.slice(0, 4).map((t) => t.title).join('; ') || 'empty'})`).join('\n')}`,
});

/** The first JSON object in a model's reply (it may be wrapped in prose or a code fence). */
export function firstJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) { if (ch === '\\') i += 1; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; } }
  }
  return undefined;
}
