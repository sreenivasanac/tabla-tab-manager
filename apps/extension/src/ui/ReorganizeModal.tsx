import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AiMoveView, AiMovesView } from '@tabla/shared-schema';
import { useUiCtx } from './context';
import { ReorganizeModalView, type MoveGroup, type ReorganizeStatus } from './phase2/views';
import { RpcFailure, getState, rpc, useUi } from './store';

const PROVIDER: Record<string, string> = { 'apple-intelligence': 'Apple Intelligence', anthropic: 'Claude', jev: 'Jev' };

/**
 * The preview of AI-proposed tab moves: into Spaces that already exist, grouped by destination,
 * one checkbox each. Nothing moves until the person presses the button, and then only if the
 * library is still at the revision the suggestions were made from.
 */
export function ReorganizeModal({ spaceId, mode }: { spaceId: string; mode: 'reorganize' | 'moves' }) {
  const ui = useUiCtx();
  const space = useUi((x) => x.spaces.get(spaceId));
  const libraryHlc = useUi((x) => x.runtime?.libraryHlc);
  const providerNow = useUi((x) => x.runtime?.ai.can[mode]);
  const [status, setStatus] = useState<ReorganizeStatus>('loading');
  const [preview, setPreview] = useState<AiMovesView | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string>();
  const request = useRef(0);
  const close = useCallback(() => ui.open(null), [ui]);

  const load = useCallback(async () => {
    const mine = ++request.current;
    setStatus('loading');
    setError(undefined);
    try {
      const res = await rpc<AiMovesView>({ type: mode === 'reorganize' ? 'AI_REORGANIZE' : 'AI_SUGGEST_MOVES', spaceId }, { quiet: true });
      if (mine !== request.current) return; // a newer refresh replaced this one
      setPreview(res);
      setChecked(new Set(res.moves.map((m) => m.tabId)));
      setStatus(res.moves.length ? 'ready' : 'empty');
    } catch (err) {
      if (mine !== request.current) return;
      setError((err as Error).message);
      setStatus('error');
    }
  }, [mode, spaceId]);

  // While this is open, background classification waits: it would move the revision under the preview.
  useEffect(() => {
    void rpc({ type: 'AI_PREVIEW_OPEN', open: true }, { quiet: true }).catch(() => undefined);
    void load();
    return () => { request.current += 1; void rpc({ type: 'AI_PREVIEW_OPEN', open: false }, { quiet: true }).catch(() => undefined); };
  }, [load]);

  // The library can change behind an open preview (another window, a tab finishing loading). It is
  // checked whenever the state changes and again when the window gets focus back.
  const isStale = !!preview && libraryHlc !== undefined && libraryHlc !== preview.libraryHlc;
  useEffect(() => {
    if (isStale && status === 'ready') setStatus('stale');
    const onFocus = () => { const now = getState().runtime?.libraryHlc; if (preview && now !== preview.libraryHlc) setStatus((cur) => (cur === 'ready' ? 'stale' : cur)); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isStale, status, preview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close]);

  const groups: MoveGroup[] = useMemo(() => {
    const byTarget = new Map<string, MoveGroup>();
    for (const m of preview?.moves ?? []) {
      const g = byTarget.get(m.toSpaceId) ?? { spaceId: m.toSpaceId, title: m.toSpaceTitle, color: m.toSpaceColor, moves: [] };
      g.moves.push({ id: m.tabId, title: m.title, url: m.url, rationale: m.rationale || 'Fits this space better' });
      byTarget.set(m.toSpaceId, g);
    }
    return [...byTarget.values()];
  }, [preview]);

  const toggle = (id: string) => setChecked((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleGroup = (target: string) => setChecked((cur) => {
    const ids = groups.find((g) => g.spaceId === target)?.moves.map((m) => m.id) ?? [];
    const next = new Set(cur);
    const all = ids.every((id) => next.has(id));
    for (const id of ids) if (all) next.delete(id); else next.add(id);
    return next;
  });

  const apply = async () => {
    if (!preview) return;
    const moves: AiMoveView[] = preview.moves.filter((m) => checked.has(m.tabId));
    if (moves.length === 0) return;
    setStatus('applying');
    try {
      // The service worker answers with one undo batch and shows the Undo toast itself.
      await rpc({ type: 'AI_APPLY_MOVES', moves: moves.map((m) => ({ tabId: m.tabId, fromSpaceId: m.fromSpaceId, toSpaceId: m.toSpaceId })), expectedLibraryHlc: preview.libraryHlc }, { quiet: true });
      close();
    } catch (err) {
      if (err instanceof RpcFailure && err.code === 'STALE') { setStatus('stale'); return; }
      setError((err as Error).message);
      setStatus('error');
    }
  };

  if (!space) return null;
  return (
    <ReorganizeModalView
      spaceTitle={space.title} provider={PROVIDER[preview?.provider ?? providerNow ?? ''] ?? 'AI'} status={status} groups={groups} checked={checked} error={error}
      onToggle={status === 'ready' ? toggle : undefined} onToggleGroup={status === 'ready' ? toggleGroup : undefined} onApply={() => void apply()} onRefresh={() => void load()} onClose={close}
    />
  );
}
