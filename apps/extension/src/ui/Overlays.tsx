import { useEffect, useMemo, useRef, useState } from 'react';
import type { DuplicateGroup, ImportSummary, SemanticHit, SemanticSearchResult, SnapshotView, Space, UndoEntryView } from '@tabla/shared-schema';
import { BUILT_IN_THEMES, displayTitle, domainOf, strictUrlKey } from '@tabla/shared-schema';
import { DEFAULT_SHORTCUTS, SHORTCUT_LABELS, bindingsWith, formatShortcut, type ShortcutAction } from '../config/shortcuts';
import { duplicateRows } from '../importer/duplicates';
import { DEFAULT_FILTERS, mergeSemanticHits, type SearchFilters, type SearchHit } from '../search';
import { MOD, act, useUiCtx } from './context';
import { Check, Favicon, Icon, Kbd, Modal, Seg, Toggle, clockTime, pickTextFile, plural, relativeTime } from './kit';
import { HybridBadge } from './phase2/views';
import { ReorganizeModal } from './ReorganizeModal';
import { ShareModal } from './phase3/ShareModal';
import { Settings } from './Settings';
import { RpcFailure, currentSpace, getState, openSpaceIds, prepareSearch, rpc, searchIndex, showToast, tabsBySpace, useUi } from './store';

interface Command { icon: Parameters<typeof Icon>[0]['name']; label: string; hint?: string; note?: string; disabled?: boolean; run: () => void }
type Item = { kind: 'cmd'; cmd: Command } | { kind: 'hit'; hit: SearchHit } | { kind: 'prev'; chromeTabId: number; title: string; spaceTitle?: string };

/**
 * One overlay for search and commands, in the style of VS Code's palette. Search mode finds tabs
 * and Spaces; a leading ">" turns it into a command list, and deleting the ">" turns it back.
 */
function Palette({ mode }: { mode: 'search' | 'commands' | 'switcher' }) {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const [query, setQuery] = useState(mode === 'commands' ? '>' : '');
  const [at, setAt] = useState(0);
  const [filters, setFilters] = useState<SearchFilters>(DEFAULT_FILTERS);
  const [scope, setScope] = useState<Space | null>(null);
  // The search index is built here, the first time this page opens search, not when the page loads.
  const [indexed] = useState(() => { prepareSearch(); return true; });
  const listRef = useRef<HTMLDivElement>(null);
  const space = currentSpace(s);
  const open = useMemo(() => openSpaceIds(s), [s.runtime]);
  const isCmd = query.startsWith('>');
  const close = () => ui.open(null);
  const last = s.runtime?.lastActiveContentTabByWindow[s.windowId];

  const commands: Command[] = useMemo(() => {
    const settings = s.runtime?.settings;
    const list: Command[] = [
      { icon: 'arrow', label: last ? `Move “${last.title || 'current tab'}” to…` : 'Move current tab to…', hint: ui.hint('quick-move'), disabled: !last, note: last ? undefined : 'no page open in this window', run: () => ui.open({ kind: 'quickmove', chromeTabId: last?.chromeTabId, title: last?.title }) },
      ...(space?.isTemporary ? [{ icon: 'pencil' as const, label: 'Save unsaved window as a space…', run: () => { ui.open(null); ui.setRenaming(space.id); } }] : []),
      { icon: 'layers', label: 'Switch space…', hint: ui.hint('switcher'), run: () => ui.open({ kind: 'palette', mode: 'switcher' }) },
      { icon: 'plus', label: 'New space', hint: ui.hint('new-space'), run: () => ui.open({ kind: 'prompt', title: 'New space', label: 'Space name', confirm: 'Create and open', run: (title) => act.createSpace(title, { openHere: true }) }) },
    ];
    if (space) {
      list.push(
        { icon: 'x', label: 'Close space', hint: ui.hint('close-space'), note: space.title, run: () => { close(); act.closeSpace(space.id); } },
        { icon: 'pencil', label: 'Rename space', note: space.title, run: () => { close(); ui.setRenaming(space.id); } },
        { icon: 'library', label: 'Set space as Knowledge', note: space.spaceKind === 'knowledge' ? 'current' : space.title, run: () => { close(); act.update(space.id, { spaceKind: 'knowledge' }); } },
        { icon: 'briefcase', label: 'Set space as Work', note: space.spaceKind === 'work' ? 'current' : space.title, run: () => { close(); act.update(space.id, { spaceKind: 'work' }); } },
        { icon: 'archive', label: 'Archive space', note: space.title, run: () => { close(); void rpc({ type: 'ARCHIVE_SPACE', spaceId: space.id, archived: true }).catch(() => undefined); } },
        { icon: 'history', label: 'Open history', hint: ui.hint('history'), run: () => ui.open({ kind: 'history' }) },
        { icon: 'dup', label: 'Close duplicates', run: () => ui.open({ kind: 'duplicates', spaceId: space.id }) },
      );
    }
    list.push(
      { icon: 'sliders', label: 'Open settings', hint: ui.hint('settings'), run: () => ui.open({ kind: 'settings' }) },
      { icon: settings?.appearance === 'light' ? 'moon' : 'sun', label: settings?.appearance === 'light' ? 'Switch to Dark mode' : 'Switch to Light mode', run: () => { close(); act.settings({ appearance: settings?.appearance === 'light' ? 'dark' : 'light' }); } },
      ...BUILT_IN_THEMES.map((t) => ({ icon: 'palette' as const, label: `Switch theme: ${t.name}`, note: s.runtime?.themeConfig.presetId === t.id ? 'current' : undefined, run: () => { close(); act.theme(t.id); } })),
      { icon: 'panel', label: settings?.hostMode === 'sidePanel' ? 'Use the pinned Home Tab' : 'Use the Side Panel', run: () => { close(); act.settings({ hostMode: settings?.hostMode === 'sidePanel' ? 'homeTab' : 'sidePanel' }); } },
      { icon: 'upload', label: 'Import from Workona', run: () => ui.open({ kind: 'import' }) },
      { icon: 'download', label: 'Export backup now', run: () => { close(); void rpc({ type: 'EXPORT_BACKUP' }).catch(() => undefined); } },
      { icon: 'keyboard', label: 'Keyboard shortcuts', hint: ui.hint('shortcuts'), run: () => ui.open({ kind: 'shortcuts' }) },
    );
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.runtime, space?.id, space?.title, space?.spaceKind, space?.isTemporary, last?.chromeTabId]);

  const items: Item[] = useMemo(() => {
    if (isCmd) {
      const q = query.slice(1).trim().toLowerCase();
      const words = q.split(/\s+/).filter(Boolean);
      return commands.filter((c) => words.every((w) => c.label.toLowerCase().includes(w))).map((cmd) => ({ kind: 'cmd' as const, cmd }));
    }
    const now = Date.now();
    let hits: SearchHit[];
    if (mode === 'switcher') {
      hits = query.trim()
        ? searchIndex.search(query, { ...filters, tabs: false, snapshots: false }, now, 40).filter((h) => h.kind === 'space')
        // Empty switcher: Spaces by recency, the one you were in before first, so ⌥A then Return toggles.
        : [...s.spaces.values()].filter((x) => x.state === 0 && x.id !== space?.id).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, 30)
          .map((x) => ({ id: `s:${x.id}`, kind: 'space' as const, title: x.title, url: '', domain: '', spaceId: x.id, spaceTitle: x.title, spaceKind: x.spaceKind, archived: false, looseKey: '', at: x.lastOpenedAt, score: 0 }));
    } else if (scope && !query.trim()) {
      hits = (tabsBySpace(s).get(scope.id) ?? []).slice(0, 60).map((t) => ({ id: `t:${t.id}`, kind: 'tab' as const, tabId: t.id, title: displayTitle(t.title, t.url), url: t.url, domain: domainOf(t.url), spaceId: scope.id, spaceTitle: scope.title, spaceKind: scope.spaceKind, archived: scope.state === 1, looseKey: t.looseUrlKey, at: 0, score: 0 }));
    } else {
      hits = searchIndex.search(query, filters, now, 40, scope?.id);
    }
    // Switcher, nothing typed: the tab you were on before comes first, so the shortcut followed by
    // Return flips between your last two tabs, whichever windows or Spaces they are in.
    const prev = mode === 'switcher' && !query.trim() ? s.runtime?.previousTab : undefined;
    const prevItem: Item[] = prev ? [{ kind: 'prev', chromeTabId: prev.chromeTabId, title: prev.title, spaceTitle: prev.spaceId ? s.spaces.get(prev.spaceId)?.title : undefined }] : [];
    return [...prevItem, ...hits.map((hit) => ({ kind: 'hit' as const, hit }))];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, isCmd, filters, scope, commands, s.version, mode, indexed, s.runtime?.previousTab]);

  // Matches by meaning from the Mac app arrive after the keyword results and are fused into them.
  // They belong to one query: a late answer for an earlier query is dropped.
  // Asked whenever the Mac app is connected, even while it reports no model for meaning: the
  // question is also what makes the worker look again, so a model that has arrived since is noticed.
  const asks = s.runtime?.companion.state === 'connected' && mode === 'search' && !isCmd;
  const hybrid = asks && !!s.runtime?.ai.providers.localEmbeddings;
  const [meaning, setMeaning] = useState<{ query: string; hits: SemanticHit[] } | null>(null);
  const [merging, setMerging] = useState(false);
  const asked = useRef(0);
  useEffect(() => {
    const q = query.trim();
    if (!asks || q.length < 3) { setMeaning(null); setMerging(false); return; }
    const mine = ++asked.current;
    setMerging(hybrid);
    const timer = setTimeout(() => {
      void rpc<SemanticSearchResult>({ type: 'SEARCH_SEMANTIC', query: q, limit: 40 }, { quiet: true })
        .then((res) => { if (mine === asked.current) setMeaning(res.mode === 'hybrid' ? { query: q, hits: res.hits } : null); })
        .catch(() => undefined)
        .finally(() => { if (mine === asked.current) setMerging(false); });
    }, 150);
    return () => clearTimeout(timer);
  }, [query, hybrid, asks]);

  const shown: Item[] = useMemo(() => {
    if (!hybrid || !meaning || meaning.query !== query.trim() || meaning.hits.length === 0) return items;
    const keyword = items.filter((i): i is Extract<Item, { kind: 'hit' }> => i.kind === 'hit').map((i) => i.hit);
    const merged = mergeSemanticHits(keyword, meaning.hits, (tabId) => searchIndex.tabHit(tabId, filters, scope?.id));
    return [...items.filter((i) => i.kind !== 'hit'), ...merged.map((hit) => ({ kind: 'hit' as const, hit }))];
  }, [items, meaning, hybrid, query, filters, scope]);
  // When matches by meaning are merged in, the cursor stays on the row it was on, wherever that row lands.
  const selectedId = useRef<string | undefined>(undefined);
  useEffect(() => {
    const id = selectedId.current;
    if (id === undefined) return;
    const now = shown.findIndex((i) => i.kind === 'hit' && i.hit.id === id);
    if (now >= 0) setAt(now);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meaning]);

  useEffect(() => { setAt(0); }, [query, isCmd, scope, filters, mode]);
  // A result set that shrank for any other reason (a library change) keeps the cursor on a real row.
  useEffect(() => { setAt((a) => Math.min(a, Math.max(0, shown.length - 1))); }, [shown.length, at]);
  useEffect(() => { const it = shown[at]; selectedId.current = it?.kind === 'hit' ? it.hit.id : undefined; }, [shown, at]);
  useEffect(() => { listRef.current?.querySelector('.pi.on')?.scrollIntoView({ block: 'nearest' }); }, [at]);

  const openItem = (item: Item, how: { copy?: boolean; background?: boolean } = {}) => {
    if (item.kind === 'cmd') { if (!item.cmd.disabled) item.cmd.run(); return; }
    // The service worker knows where that tab is now: it focuses it, or switches this window back to its Space.
    if (item.kind === 'prev') { close(); void rpc({ type: 'FOCUS_CHROME_TAB', chromeTabId: item.chromeTabId, windowId: s.windowId }).catch(() => undefined); return; }
    const h = item.hit;
    if (h.kind === 'space') { close(); act.switchTo(h.spaceId, how.copy); return; }
    if (h.looseKey) { searchIndex.bumpFrecency(h.looseKey, Date.now()); void rpc({ type: 'RECORD_FRECENCY', looseUrlKey: h.looseKey }, { quiet: true }).catch(() => undefined); }
    if (!how.background) close();
    if (h.kind === 'snapshot' || !h.tabId) { act.openUrl(h.url, how.background); return; }
    void rpc({ type: 'FOCUS_TAB', spaceId: h.spaceId, tabId: h.tabId, windowId: s.windowId, newCopy: how.copy, background: how.background }).catch(() => undefined);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // An IME uses Enter to accept a candidate: that Enter must not run anything.
    if (e.nativeEvent.isComposing) return;
    const input = e.currentTarget;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt(shown.length ? (at + 1) % shown.length : 0); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(shown.length ? (at - 1 + shown.length) % shown.length : 0); }
    else if (e.key === 'Enter') { e.preventDefault(); const it = shown[at]; if (it) openItem(it, { copy: e.metaKey || e.ctrlKey }); }
    else if (e.key === 'ArrowRight' && input.selectionStart === query.length) { const it = shown[at]; if (it?.kind === 'hit' && it.hit.kind === 'space' && mode !== 'switcher') { e.preventDefault(); setScope(s.spaces.get(it.hit.spaceId) ?? null); setQuery(''); } }
    else if (e.key === 'Backspace' && query === '' && scope) { e.preventDefault(); setScope(null); }
  };
  const chip = (key: keyof SearchFilters, label: string, icon?: Parameters<typeof Icon>[0]['name']) => (
    <button className={`chip ${filters[key] ? 'on' : ''}`} aria-pressed={filters[key]} onClick={() => setFilters({ ...filters, [key]: !filters[key] })}>{icon ? <Icon name={icon} /> : !filters[key] ? <Icon name="plus" /> : null}{label}{filters[key] ? <Icon name="x" /> : null}</button>
  );

  return (
    <Modal label={isCmd ? 'Command palette' : mode === 'switcher' ? 'Switch space' : 'Search'} onClose={close} className="pal">
      <div className="pal-in">
        {isCmd ? <span className="gt" aria-hidden="true"><Icon name="right" /></span> : <Icon name={mode === 'switcher' ? 'layers' : 'search'} />}
        {scope && <span className={`spill c-${scope.color}`}>{scope.title}</span>}
        <input data-autofocus className="q" value={query} spellCheck={false} autoComplete="off" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-label={isCmd ? 'Command' : 'Search tabs and spaces'}
          placeholder={mode === 'switcher' ? 'Switch to a space' : scope ? `Search in ${scope.title}` : 'Search tabs and spaces, or type > for commands'} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey} />
        <Kbd>esc</Kbd>
      </div>
      {!isCmd && mode !== 'switcher' && (
        <div className="chips">
          {chip('tabs', 'Tabs')}{chip('snapshots', 'Snapshots')}
          {chip('archived', 'Archived')}{chip('work', 'Work', 'briefcase')}{chip('knowledge', 'Knowledge', 'library')}
        </div>
      )}
      <div className="pg pal-list" id="pal-list" role="listbox" ref={listRef}>
        {isCmd && <div className="pg-h">Actions</div>}
        {!isCmd && !query.trim() && shown.length > 0 && <div className="pg-h">{mode === 'switcher' ? 'Recent spaces' : scope ? `Tabs in ${scope.title}` : 'Recent'}</div>}
        {shown.map((item, i) => {
          const on = i === at;
          const common = { role: 'option' as const, 'aria-selected': on, className: `pi ${on ? 'on' : ''}`, onMouseMove: () => setAt(i) };
          if (item.kind === 'cmd') return <button key={`c${i}`} {...common} disabled={item.cmd.disabled} style={item.cmd.disabled ? { opacity: 0.5 } : undefined} onClick={() => openItem(item)}><Icon name={item.cmd.icon} /><b>{item.cmd.label}</b>{item.cmd.note && <i>{item.cmd.note}</i>}{item.cmd.hint && <Kbd>{item.cmd.hint}</Kbd>}</button>;
          if (item.kind === 'prev') return <button key="prev" {...common} onClick={() => openItem(item)}><Icon name="undo" /><b>{item.title || 'Previous tab'}</b><i>previous tab{item.spaceTitle ? ` · ${item.spaceTitle}` : ''}</i></button>;
          const h = item.hit;
          const sp = s.spaces.get(h.spaceId);
          const handlers = { onClick: (e: React.MouseEvent) => openItem(item, { copy: e.metaKey || e.ctrlKey }), onAuxClick: (e: React.MouseEvent) => { if (e.button === 1) openItem(item, { background: true }); } };
          if (h.kind === 'space') return <button key={h.id} {...common} {...handlers}><span className={`dot c-${sp?.color ?? 'neutral'}`} style={{ margin: '0 4px' }} /><b>{h.title}</b>{open.has(h.spaceId) && <span className="open">open</span>}<i>{h.archived ? 'archived space' : `space · ${plural(tabsBySpace(s).get(h.spaceId)?.length ?? 0, 'tab')}`}</i></button>;
          if (h.kind === 'snapshot') return <button key={h.id} {...common} {...handlers}><Icon name="history" /><b>{h.title}</b><i>snapshot · {h.spaceTitle} · {relativeTime(h.at)}</i></button>;
          return <button key={h.id} {...common} {...handlers}><Favicon url={h.url} /><b title={h.url}>{h.title}</b>{open.has(h.spaceId) && <span className="open">open</span>}{h.byMeaning && <span className="mean" title="Found by meaning"><Icon name="sparkles" /><span className="hide-390">by meaning</span></span>}<span className={`spill c-${sp?.color ?? 'neutral'}`}>{h.spaceTitle}</span></button>;
        })}
        {shown.length === 0 && <div className="empty" style={{ padding: '28px 16px' }}><strong>{isCmd ? 'No matching command' : query.trim() ? 'Nothing found' : 'Start typing to search'}</strong><span>{isCmd ? 'Delete “>” to search tabs and spaces instead.' : query.trim() ? 'Try fewer words, or turn on Archived or Snapshots.' : 'Tabs, spaces and recently closed tabs show up here.'}</span></div>}
      </div>
      <div className="pal-f">
        <span><Kbd>↑↓</Kbd>move</span>
        {isCmd ? <><span><Kbd>↵</Kbd>run</span><span><Kbd>⌫</Kbd>delete “&gt;” to search</span></> : <><span><Kbd>↵</Kbd>{mode === 'switcher' ? 'switch' : 'go to tab'}</span><span><Kbd>{MOD}↵</Kbd>{mode === 'switcher' ? 'new window' : 'open a copy'}</span><span className="hide-390"><Kbd>&gt;</Kbd>commands</span></>}
        {hybrid && <HybridBadge merging={merging} />}
      </div>
    </Modal>
  );
}

/** Move the page you were on (not the Home Tab) into a Space. */
function QuickMove({ chromeTabId, title }: { chromeTabId?: number; title?: string }) {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [copy, setCopy] = useState(false);
  const [tab, setTab] = useState<{ title: string; url: string } | null>(title ? { title, url: '' } : null);
  useEffect(() => { if (chromeTabId !== undefined) void chrome.tabs.get(chromeTabId).then((t) => setTab({ title: t.title ?? '', url: t.url ?? '' })).catch(() => setTab(null)); }, [chromeTabId]);
  const cur = currentSpace(s);
  const list = [...s.spaces.values()].filter((x) => x.state === 0 && !x.isTemporary && x.id !== cur?.id && x.title.toLowerCase().includes(q.trim().toLowerCase())).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, 6);
  const total = list.length + (q.trim() ? 1 : 0);
  const close = () => ui.open(null);
  const move = async (i: number) => {
    if (chromeTabId === undefined || total === 0) return;
    close();
    try {
      const toSpaceId = i < list.length ? list[i]!.id : (await rpc<{ spaceId: string }>({ type: 'CREATE_SPACE', title: q.trim() })).spaceId;
      await rpc({ type: 'MOVE_CHROME_TAB', chromeTabId, toSpaceId, copy });
    } catch { /* the failure is already shown as a toast */ }
  };
  return (
    <Modal label="Move tab" onClose={close} className="pal" style={{ width: 480 }}>
      <div className="pal-in" style={{ fontSize: 14.5 }}>{tab?.url ? <Favicon url={tab.url} /> : <Icon name="arrow" />}<span className="q" style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chromeTabId === undefined ? 'No page to move' : tab?.title || 'Current tab'}</span></div>
      {chromeTabId === undefined ? (
        <div className="empty" style={{ padding: 28 }}><strong>There is no page to move in this window</strong><span>Open a page, then press {ui.hint('quick-move')} on it.</span></div>
      ) : (
        <div style={{ padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="fld"><label htmlFor="qm-space">Move to space</label>
            <div className="inp"><input id="qm-space" data-autofocus value={q} placeholder="Type a space name" autoComplete="off" onChange={(e) => { setQ(e.target.value); setAt(0); }}
              onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === 'ArrowDown') { e.preventDefault(); setAt((at + 1) % Math.max(1, total)); } else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((at - 1 + Math.max(1, total)) % Math.max(1, total)); } else if (e.key === 'Enter') { e.preventDefault(); void move(at); } }} /></div>
          </div>
          <div role="listbox" aria-label="Spaces">
            {list.map((sp, i) => <button key={sp.id} role="option" aria-selected={at === i} className={`pi ${at === i ? 'on' : ''}`} onMouseMove={() => setAt(i)} onClick={() => void move(i)}><span className={`dot c-${sp.color}`} /><b>{sp.title}</b><i className="num">{plural(tabsBySpace(s).get(sp.id)?.length ?? 0, 'tab')}</i></button>)}
            {q.trim() && <button role="option" aria-selected={at === list.length} className={`pi ${at === list.length ? 'on' : ''}`} onMouseMove={() => setAt(list.length)} onClick={() => void move(list.length)}><Icon name="plus" /><b>New space “{q.trim()}”</b></button>}
          </div>
          <div className="line" style={{ border: 0, padding: '4px 0 0' }}><div className="tx">Move a copy<span>Keep this tab here too</span></div><Toggle on={copy} onChange={setCopy} label="Move a copy" /></div>
        </div>
      )}
      <div className="pal-f" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={close}>Cancel</button><button className="btn primary" disabled={chromeTabId === undefined || total === 0} onClick={() => void move(at)}>Move <Kbd>↵</Kbd></button></div>
    </Modal>
  );
}

function Prompt({ o }: { o: Extract<NonNullable<ReturnType<typeof useUiCtx>['overlay']>, { kind: 'prompt' }> }) {
  const ui = useUiCtx();
  const [value, setValue] = useState(o.initial ?? '');
  const submit = () => { if (!value.trim()) return; ui.open(null); o.run(value.trim()); };
  return (
    <Modal label={o.title} onClose={() => ui.open(null)} className="pal" style={{ width: 440 }}>
      <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h3 style={{ fontSize: 16, fontWeight: 600 }}>{o.title}</h3>
        <div className="fld"><label htmlFor="prompt-in">{o.label}</label><div className="inp"><input id="prompt-in" data-autofocus value={value} placeholder={o.placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} /></div></div>
      </div>
      <div className="pal-f" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={() => ui.open(null)}>Cancel</button><button className="btn primary" disabled={!value.trim()} onClick={submit}>{o.confirm}</button></div>
    </Modal>
  );
}

/**
 * Destructive confirmation. It remembers the library clock from when it opened; if anything
 * changed in between, the service worker refuses and the dialog asks to check again.
 */
function Confirm({ o }: { o: Extract<NonNullable<ReturnType<typeof useUiCtx>['overlay']>, { kind: 'confirm' }> }) {
  const ui = useUiCtx();
  const [hlc, setHlc] = useState(() => getState().runtime?.libraryHlc ?? '');
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try { await o.run(hlc); ui.open(null); } catch (err) {
      if (err instanceof RpcFailure && err.code === 'STALE') { setStale(true); setHlc(getState().runtime?.libraryHlc ?? ''); } else {
        // The request is quiet so STALE can be handled here; any other failure still has to be said.
        ui.open(null);
        showToast({ message: err instanceof Error && err.message ? err.message : `${o.confirm} did not finish. Nothing was changed.`, error: true });
      }
    } finally { setBusy(false); }
  };
  return (
    <Modal label={o.title} onClose={() => ui.open(null)} className="pal" style={{ width: 460 }}>
      <div style={{ padding: '18px 18px 6px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        <h3 style={{ fontSize: 16, fontWeight: 600 }}>{o.title}</h3>
        <p className="hint">{o.body}</p>
        {stale && <p className="err-text" role="alert">Your spaces changed while this was open. Check that this is still what you want, then confirm again.</p>}
      </div>
      <div className="pal-f" style={{ justifyContent: 'flex-end' }}><button className="btn" data-autofocus onClick={() => ui.open(null)}>Cancel</button><button className="btn primary" disabled={busy} style={o.danger ? { background: 'var(--status-danger)', borderColor: 'var(--status-danger)', color: '#fff' } : undefined} onClick={() => void go()}>{o.confirm}</button></div>
    </Modal>
  );
}

function History() {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const space = currentSpace(s);
  const [tab, setTab] = useState<'snapshots' | 'actions'>('snapshots');
  const [snaps, setSnaps] = useState<SnapshotView[] | null>(null);
  const [journal, setJournal] = useState<UndoEntryView[]>([]);
  const [idx, setIdx] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [hlc, setHlc] = useState(() => getState().runtime?.libraryHlc ?? '');
  const current = space ? tabsBySpace(s).get(space.id) ?? [] : [];
  const openKeys = useMemo(() => new Set(current.map((t) => t.strictUrlKey)), [current]);
  const keyById = useMemo(() => new Map(current.map((t) => [t.id, t.strictUrlKey])), [current]);
  // "Not open now" means this page: a tab that still exists but has navigated elsewhere counts too.
  const isGone = (t: { id: string; url: string }) => keyById.get(t.id) !== strictUrlKey(t.url);
  useEffect(() => { if (space) void rpc<SnapshotView[]>({ type: 'LIST_SNAPSHOTS', spaceId: space.id }).then(setSnaps).catch(() => setSnaps([])); }, [space?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void rpc<UndoEntryView[]>({ type: 'LIST_UNDO_JOURNAL' }, { quiet: true }).then(setJournal).catch(() => undefined); setHlc(getState().runtime?.libraryHlc ?? ''); }, [s.stateRev]);
  const snap = snaps?.[idx];
  // Tabs in the snapshot that are not open now are pre-ticked: restoring them is the usual wish.
  const missing = useMemo(() => (snap?.tabs ?? []).filter(isGone), [snap, keyById]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPicked(new Set(missing.map((t) => t.id))); }, [snap?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const snapIds = new Set((snap?.tabs ?? []).map((t) => t.id));
  const added = current.filter((t) => !snapIds.has(t.id));
  const close = () => ui.open(null);
  const restore = async () => {
    if (!space || !snap) return;
    try { await rpc({ type: 'RESTORE_SNAPSHOT', spaceId: space.id, snapshotId: snap.id, tabIds: [...picked], expectedLibraryHlc: hlc }); close(); } catch { setHlc(getState().runtime?.libraryHlc ?? ''); }
  };
  return (
    <Modal label="History" onClose={close} className="drawer">
      <div className="dr-h"><Icon name="history" /><h2>Previously open · {space?.title ?? ''}</h2>
        <Seg label="History view" value={tab} onChange={setTab} options={[{ value: 'snapshots', label: 'Snapshots' }, { value: 'actions', label: 'Recent actions' }]} />
        <button className="ib" aria-label="Close" onClick={close}><Icon name="x" /></button>
      </div>
      {tab === 'snapshots' ? (
        <>
          <div className="step">
            <button className="btn sm" disabled={!snaps || idx >= snaps.length - 1} onClick={() => setIdx(idx + 1)}><Icon name="left" sm />Older</button>
            <div className="when">{snap ? <><strong>{clockTime(snap.at)}</strong><span className="num">{relativeTime(snap.at)} · {plural(snap.tabs.length, 'tab')} · {missing.length} not open now</span></> : <strong>{snaps ? 'No snapshots yet' : 'Loading…'}</strong>}</div>
            <button className="btn sm" disabled={idx === 0} onClick={() => setIdx(idx - 1)}>Newer<Icon name="right" sm /></button>
          </div>
          <ul className="hl">
            {(snap?.tabs ?? []).map((t) => {
              const gone = isGone(t);
              const alsoOpen = gone && openKeys.has(strictUrlKey(t.url));
              return (
                <li key={t.id} className={`hr ${gone ? 'rem' : ''}`}>
                  {gone ? <Check on={picked.has(t.id)} label={`Restore ${t.title}`} onChange={(on) => { const n = new Set(picked); if (on) n.add(t.id); else n.delete(t.id); setPicked(n); }} /> : <span className="cb" style={{ visibility: 'hidden' }} />}
                  <span className="df" aria-hidden="true">{gone ? '−' : ''}</span><Favicon url={t.url} /><b title={t.url}>{displayTitle(t.title, t.url)}</b>{alsoOpen && <span className="hint">open again</span>}
                </li>
              );
            })}
            {snap && added.map((t) => <li key={t.id} className="hr add"><span className="cb" style={{ visibility: 'hidden' }} /><span className="df" aria-hidden="true">+</span><Favicon url={t.url} /><b title={t.url}>{displayTitle(t.title, t.url)}</b></li>)}
            {snaps && snaps.length === 0 && <li className="empty"><strong>No snapshots yet</strong><span>Tabla keeps up to 500 per space as you work.</span></li>}
          </ul>
          <div className="dr-f"><span className="hint">− not open now · + opened since</span><span className="sp" /><button className="btn" onClick={close}>Cancel</button><button className="btn primary" disabled={picked.size === 0} onClick={() => void restore()}>Restore {plural(picked.size, 'tab')}</button></div>
        </>
      ) : (
        <>
          <ul className="hl">
            {journal.map((j) => (
              <li key={j.batchId} className="hr" style={{ height: 46 }}><Icon name="undo" sm /><b>{j.label}</b><span className="hint num">{relativeTime(j.at)}</span>
                <button className="btn sm" disabled={!!j.undoneAt} onClick={() => act.undo(j.batchId)}>{j.undoneAt ? 'Undone' : 'Undo'}</button></li>
            ))}
            {journal.length === 0 && <li className="empty"><strong>Nothing to undo</strong><span>Changes you make stay undoable here for 7 days.</span></li>}
          </ul>
          <div className="dr-f"><span className="hint">Kept for 7 days. Undo leaves later edits as they are.</span><span className="sp" /><button className="btn" onClick={close}>Close</button></div>
        </>
      )}
    </Modal>
  );
}

function Duplicates({ spaceId, onDone }: { spaceId?: string; onDone?: () => void }) {
  const ui = useUiCtx();
  const [groups, setGroups] = useState<DuplicateGroup[] | null>(null);
  const [level, setLevel] = useState<'loose' | 'strict'>('strict');
  const [off, setOff] = useState<Set<string>>(new Set());
  // The library revision this list was made from: the cleanup is refused if anything changed since.
  const [hlc, setHlc] = useState('');
  const [stale, setStale] = useState(false);
  const load = () => { setHlc(getState().runtime?.libraryHlc ?? ''); return rpc<DuplicateGroup[]>({ type: 'LIST_DUPLICATES', spaceId }).then(setGroups).catch(() => setGroups([])); };
  useEffect(() => { void load(); }, [spaceId]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = (list: DuplicateGroup[]) => new Set(list.flatMap((g) => g.remove)).size;
  // No tab is ever in two rows, so a row left unticked spares every tab in it.
  const strict = duplicateRows(groups ?? [], 'strict');
  const loose = duplicateRows(groups ?? [], 'loose');
  const shown = level === 'strict' ? strict : loose;
  const key = (g: DuplicateGroup) => `${g.spaceId}/${g.match}/${g.key}`;
  // Only groups that are on screen can be closed: nothing is removed that could not be reviewed.
  const PAGE = 300;
  const removals = [...new Set(shown.slice(0, PAGE).filter((g) => !off.has(key(g))).flatMap((g) => g.remove))];
  const close = () => { ui.open(null); onDone?.(); };
  const apply = async () => {
    try { await rpc({ type: 'APPLY_DUPLICATE_CLEANUP', removals, match: level, expectedLibraryHlc: hlc }, { quiet: true }); close(); } catch (err) {
      // Something changed since the list was made: show the list as it is now and ask again.
      if (err instanceof RpcFailure && err.code === 'STALE') { setStale(true); await load(); } else { showToast({ message: (err as Error).message, error: true }); close(); }
    }
  };
  return (
    <Modal label="Close duplicates" onClose={close} style={{ gridTemplateColumns: '1fr', width: 680, height: 'auto', maxHeight: '80vh' }}>
      <div className="mbody">
        <div style={{ display: 'flex', alignItems: 'center' }}><h3 style={{ flex: 1 }}>Close {plural(removals.length, 'duplicate tab')}</h3><button className="ib" aria-label="Close" onClick={close}><Icon name="x" /></button></div>
        <Seg label="Match level" value={level} onChange={setLevel} options={[{ value: 'strict', label: `Exact address (${count(strict)})` }, { value: 'loose', label: `Same page (${count(loose)})` }]} />
        <p className="hint">{level === 'strict' ? 'Tabs with exactly the same address in one space.' : 'Also counts copies that differ only by http/https, www, tracking parameters or an in-page anchor.'} The first copy in each space is kept.</p>
        {stale && <p className="err-text" role="alert">Your tabs changed while this was open. The list below is up to date: check it, then close the duplicates.</p>}
        <div style={{ overflowY: 'auto', minHeight: 0 }}>
          <table className="tbl">
            <thead><tr><th style={{ width: 30 }} /><th>Tab</th><th className="hide-390">Address</th><th>Match</th><th>Copies</th></tr></thead>
            <tbody>
              {shown.slice(0, PAGE).map((g) => (
                <tr key={key(g)}><td><Check on={!off.has(key(g))} label={`Close duplicates of ${g.tabs[0]!.title}`} onChange={(on) => { const n = new Set(off); if (on) n.delete(key(g)); else n.add(key(g)); setOff(n); }} /></td>
                  <td>{displayTitle(g.tabs[0]!.title, g.tabs[0]!.url)}</td><td className="hide-390" style={{ color: 'var(--text-muted)' }}>{g.key.replace(/^https?:\/\//, '')}</td><td>{g.match === 'strict' ? 'Exact' : 'Same page'}</td><td className="num">×{g.tabs.length}</td></tr>
              ))}
            </tbody>
          </table>
          {groups && shown.length === 0 && <div className="empty"><strong>No duplicates here</strong></div>}
          {shown.length > PAGE && <p className="hint" style={{ padding: 8 }}>Showing the first {PAGE} of {shown.length.toLocaleString()} groups. Only these are closed now; open this again for the rest.</p>}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}><span className="hint" style={{ flex: 1 }}>Can be undone for 7 days.</span><button className="btn" onClick={close}>Cancel</button><button className="btn primary" disabled={removals.length === 0} onClick={() => void apply()}>Close {plural(removals.length, 'tab')}</button></div>
      </div>
    </Modal>
  );
}

function ImportWizard() {
  const ui = useUiCtx();
  const [raw, setRaw] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportSummary | null>(null);
  const [done, setDone] = useState<ImportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resources, setResources] = useState(false);
  const [emptyArchived, setEmptyArchived] = useState(false);
  const step = done ? 2 : preview ? 1 : 0;
  const close = () => ui.open(null);
  const choose = async () => {
    setError(null);
    let text: string | null;
    try { text = await pickTextFile(); } catch (err) { setError(`Could not read that file: ${(err as Error).message}`); return; }
    if (text === null) return;
    try { setPreview(await rpc<ImportSummary>({ type: 'PREVIEW_WORKONA', rawJson: text }, { quiet: true })); setRaw(text); } catch (err) { setError((err as Error).message); }
  };
  const run = async () => {
    if (!raw) return;
    setBusy(true);
    try { setDone(await rpc<ImportSummary>({ type: 'IMPORT_WORKONA', rawJson: raw, options: { includeEmptyArchived: emptyArchived, importLegacyResourcesAsTabs: resources } }, { quiet: true })); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const p = done ?? preview;
  const spaces = p ? p.spaces + p.archivedSpaces + (done ? 0 : emptyArchived ? p.skippedEmptyArchived : 0) : 0;
  return (
    <Modal label="Import from Workona" onClose={close} style={{ gridTemplateColumns: '1fr', width: 720, height: 'auto' }}>
      <div className="mbody">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}><h3 style={{ flex: 1 }}>Import from Workona</h3>
          <div className="steps hide-390">{['Choose file', 'Review', 'Import'].map((l, i) => <span key={l} style={{ display: 'contents' }}>{i > 0 && <Icon name="right" sm />}<span className={i === step ? 'on' : ''}>{l}</span></span>)}</div>
          <button className="ib" aria-label="Close" onClick={close}><Icon name="x" /></button>
        </div>
        {!p && (
          <>
            <p className="hint">In Workona, open Settings → Account → Export data. Choose the <code>userData-…json</code> file it gives you. The file is read on this computer only; your Workona name and email are never imported.</p>
            {error && <p className="err-text" role="alert">{error} Nothing was changed.</p>}
            <div><button className="btn primary" data-autofocus onClick={() => void choose()}><Icon name="upload" sm />Choose export file…</button></div>
          </>
        )}
        {p && (
          <>
            <div className="stats">
              <div><strong className="num">{spaces.toLocaleString()}</strong><span>spaces ({p.archivedSpaces.toLocaleString()} archived)</span></div>
              <div><strong className="num">{p.groups}</strong><span>sections</span></div>
              <div><strong className="num">{(p.tabs + p.archivedTabs).toLocaleString()}</strong><span>tabs</span></div>
              <div><strong className="num">{p.duplicates.loose.toLocaleString()}</strong><span>duplicates</span></div>
            </div>
            {!done && (
              <>
                <div className="line"><div className="tx">Import legacy Workona resources as tabs<span>{plural(p.resourcesSkipped, 'saved resource')} are skipped by default</span></div><Toggle on={resources} onChange={setResources} label="Import legacy Workona resources as tabs" /></div>
                <div className="line"><div className="tx">Include empty archived spaces<span>{plural(p.skippedEmptyArchived, 'archived space')} with no tabs are skipped by default</span></div><Toggle on={emptyArchived} onChange={setEmptyArchived} label="Include empty archived spaces" /></div>
                <p className="hint">{[p.droppedWorkonaUrls ? `${plural(p.droppedWorkonaUrls, 'Workona app link')} dropped` : '', p.rejectedUrls ? `${plural(p.rejectedUrls, 'unsafe address')} skipped` : '', p.warnings.file ? `${plural(p.warnings.file, 'file:// tab')} need “Allow access to file URLs”` : '', p.warnings.chrome ? `${plural(p.warnings.chrome, 'chrome:// tab')}` : ''].filter(Boolean).join(' · ') || 'Duplicates are kept as they are; you can clean them up after the import.'}</p>
                {error && <p className="err-text" role="alert">{error}</p>}
              </>
            )}
            {done && <div className="note"><strong>Import finished.</strong> Nothing was opened: your spaces are under Spaces and Archive. You can undo the whole import for 7 days from History → Recent actions.</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 'auto' }}>
              {!done ? <><button className="btn" onClick={() => { setPreview(null); setRaw(null); }}>Back</button><button className="btn primary" disabled={busy} onClick={() => void run()}>{busy ? 'Importing…' : `Import ${plural(spaces, 'space')}`}</button></>
                : <>{done.duplicates.loose > 0 && <button className="btn" onClick={() => ui.open({ kind: 'duplicates' })}><Icon name="dup" sm />Review {plural(done.duplicates.loose, 'duplicate')}…</button>}<button className="btn primary" onClick={close}>Done</button></>}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function ShortcutsSheet() {
  const s = useUi((x) => x.runtime?.settings.shortcuts);
  const ui = useUiCtx();
  const bindings = bindingsWith(s);
  return (
    <Modal label="Keyboard shortcuts" onClose={() => ui.open(null)} style={{ gridTemplateColumns: '1fr', width: 720, height: 'auto' }}>
      <div className="mbody">
        <div style={{ display: 'flex', alignItems: 'center' }}><h3 style={{ flex: 1 }}>Keyboard shortcuts</h3><button className="ib" aria-label="Close" onClick={() => ui.open(null)}><Icon name="x" /></button></div>
        <div className="keys">{(Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]).map((a) => <div key={a}><span>{SHORTCUT_LABELS[a]}</span><Kbd>{formatShortcut(bindings[a])}</Kbd></div>)}</div>
        <p className="hint">Search, Switch space, New space and Move current tab also work from any page, as browser shortcuts.</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}><button className="btn" onClick={() => ui.open({ kind: 'settings', tab: 'Shortcuts' })}>Customize in Settings</button><button className="btn ghost" onClick={() => act.openUrl('chrome://extensions/shortcuts')}>Open chrome://extensions/shortcuts</button></div>
      </div>
    </Modal>
  );
}

export function Overlays() {
  const ui = useUiCtx();
  const o = ui.overlay;
  if (!o) return null;
  switch (o.kind) {
    case 'palette': return <Palette key={o.mode} mode={o.mode} />;
    case 'quickmove': return <QuickMove chromeTabId={o.chromeTabId} title={o.title} />;
    case 'prompt': return <Prompt o={o} />;
    case 'confirm': return <Confirm o={o} />;
    case 'history': return <History />;
    case 'settings': return <Settings initialTab={o.tab} focusLog={o.focusLog} request={o} />;
    case 'reorganize': return <ReorganizeModal spaceId={o.spaceId} mode={o.mode} />;
    case 'share': return <ShareModal key={o.spaceId} spaceId={o.spaceId} />;
    case 'import': return <ImportWizard />;
    case 'duplicates': return <Duplicates spaceId={o.spaceId} />;
    case 'shortcuts': return <ShortcutsSheet />;
  }
}
