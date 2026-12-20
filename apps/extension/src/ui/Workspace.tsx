import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Space, SpaceKind, TabRecord } from '@tabla/shared-schema';
import { displayTitle, domainOf, isRestorableUrl } from '@tabla/shared-schema';
import { missingFor } from '../ai/router';
import { act, beginTabDrag, currentTabDrag, endTabDrag, kindLabel, spaceMenuItems, suggestName, useUiCtx } from './context';
import { KindPopoverBody, SuggestNameChip, type KindInfo } from './phase2/views';
import { Check, Favicon, Icon, InlineEdit, Kbd, anchorOf, copyText, plural, relativeTime, useDismiss, useFloating, type Anchor } from './kit';
import { currentSpace, myBinding, rpc, showToast, tabsBySpace, useUi } from './store';

const KIND_ICON: Record<SpaceKind, 'briefcase' | 'library'> = { work: 'briefcase', knowledge: 'library' };

const PROVIDER_LABEL: Record<string, string> = { 'apple-intelligence': 'Apple Intelligence', anthropic: 'Claude', jev: 'Jev' };

/** Explains the two Space types, lets the person pick one, and shows what the AI decided and the Kosha mirror. */
function KindPopover({ space, anchor, onClose }: { space: Space; anchor: Anchor; onClose: () => void }) {
  const { ref, pos } = useFloating(anchor, 330);
  useDismiss(ref, onClose);
  const kosha = useUi((x) => x.runtime?.kosha);
  const [syncing, setSyncing] = useState(false);
  const pick = (k: SpaceKind) => { act.update(space.id, { spaceKind: k }); onClose(); };
  const lastEntry = kosha?.log.find((e) => e.spaceId === space.id);
  const koshaState: KindInfo['koshaState'] = !kosha || kosha.state === 'unset' ? 'off' : syncing ? 'syncing' : lastEntry?.status === 'error' || (space.koshaSyncEnabled && kosha.state !== 'connected') ? 'failed' : !space.koshaSyncEnabled ? 'paused' : space.koshaLastSyncedAt ? 'synced' : 'syncing';
  const info: KindInfo = {
    kind: space.spaceKind, source: space.spaceKindSource, confidence: space.spaceKindConfidence, rationale: space.spaceKindRationale,
    // Who answered is kept with the verdict. Without it the wording stays neutral: a cloud answer is never called on-device.
    classifiedBy: PROVIDER_LABEL[space.spaceKindProvider ?? ''] ?? 'AI',
    skippedReason: space.spaceKindSource === 'default' ? space.spaceKindSkipReason : undefined, koshaState, koshaSyncedAt: space.koshaLastSyncedAt ?? null,
  };
  const syncNow = async () => { setSyncing(true); try { await rpc({ type: 'KOSHA_SYNC_SPACE', spaceId: space.id }); } catch { /* shown as a toast */ } setSyncing(false); };
  return (
    <div ref={ref} className="pop" style={pos} role="dialog" aria-label="Space type">
      <KindPopoverBody info={info} ago={space.koshaLastSyncedAt ? relativeTime(space.koshaLastSyncedAt) : undefined} onPick={pick} onSyncNow={() => void syncNow()} />
      {space.spaceKindSource === 'default' && !space.spaceKindSkipReason && <div className="foot">Work is the starting type for every space.</div>}
    </div>
  );
}

/** Type-ahead list of Spaces to move tabs into, with "New space from N tabs". */
export function SpacePicker({ anchor, title, exclude, onPick, onNew, onClose }: { anchor: Anchor; title: string; exclude?: string; onPick: (spaceId: string) => void; onNew: (title: string) => void; onClose: () => void }) {
  const s = useUi((x) => x);
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const { ref, pos } = useFloating(anchor, 290);
  useDismiss(ref, onClose);
  const open = new Set(Object.values(s.runtime?.bindings ?? {}).map((b) => b.spaceId));
  const list = [...s.spaces.values()].filter((x) => x.state === 0 && !x.isTemporary && x.id !== exclude && x.title.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => Number(open.has(b.id)) - Number(open.has(a.id)) || b.lastOpenedAt - a.lastOpenedAt).slice(0, 8);
  const total = list.length + 1;
  const choose = (i: number) => { onClose(); if (i < list.length) onPick(list[i]!.id); else onNew(q.trim() || 'New space'); };
  return (
    <div ref={ref} className="menu" style={pos} role="dialog" aria-label={title}>
      <div className="mi" style={{ color: 'var(--text-muted)' }}>
        <Icon name="search" sm />
        <input className="lb" style={{ background: 'none', border: 0, outline: 'none', minWidth: 0 }} autoFocus placeholder={title} aria-label={title} value={q}
          onChange={(e) => { setQ(e.target.value); setAt(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setAt((at + 1) % total); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((at - 1 + total) % total); }
            else if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); choose(at); }
          }} />
      </div>
      <div className="msep" />
      {list.map((sp, i) => (
        <button key={sp.id} className={`mi ${at === i ? 'on' : ''}`} onMouseEnter={() => setAt(i)} onClick={() => choose(i)}>
          <span className={`dot c-${sp.color}`} /><span className="lb" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{sp.title}</span>
          {open.has(sp.id) ? <Kbd>open</Kbd> : s.runtime?.vault.spaces[sp.id] ? <Kbd>Vault</Kbd> : null}
        </button>
      ))}
      <div className="msep" />
      <button className={`mi ${at === list.length ? 'on' : ''}`} onMouseEnter={() => setAt(list.length)} onClick={() => choose(list.length)}><Icon name="plus" /><span className="lb">{q.trim() ? `New space “${q.trim()}”` : 'New space'}</span></button>
    </div>
  );
}

function FirstRun() {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const offer = s.runtime!.firstRunOffer!;
  const adopt = (windowId: number) => void rpc({ type: 'ADOPT_WINDOW', windowId }).catch(() => undefined);
  return (
    <div className="work">
      <div className="tabsec">
        <div className="titlerow" style={{ padding: '0 0 18px' }}><h1>Welcome to Tabla</h1></div>
        <div className="tabs-h"><Icon name="stack" /><h2>Windows already open</h2><span className="n num">{offer.windows.length}</span><span className="sp" />
          {offer.windows.length > 1 && <button className="btn primary sm" onClick={() => offer.windows.forEach((w) => adopt(w.windowId))}>Adopt all {offer.windows.length}</button>}
        </div>
        <section className="card">
          <ul className="adopt" style={{ marginTop: -1 }}>
            {offer.windows.map((w, i) => (
              <li key={w.windowId}><div className="tx"><b>{w.title}</b><span>Window {i + 1} · {plural(w.tabCount, 'tab')}</span></div><button className="btn sm" onClick={() => adopt(w.windowId)}>Adopt as space</button></li>
            ))}
            {offer.windows.length === 0 && <li><div className="tx"><b>No other windows with pages</b><span>Open a window and it will be tracked from now on.</span></div></li>}
          </ul>
        </section>
        <p className="hint" style={{ margin: '12px 4px' }}>Nothing changes in these windows until you adopt them. Adopting can be undone for 7 days. Tabla took a read-only snapshot of what was open.</p>
        <div className="tabs-h" style={{ marginTop: 18 }}><Icon name="upload" /><h2>Coming from Workona?</h2><span className="sp" /><button className="btn sm" onClick={() => ui.open({ kind: 'import' })}>Import from Workona…</button></div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 20 }}><button className="btn ghost" onClick={() => void rpc({ type: 'DISMISS_FIRST_RUN' }).catch(() => undefined)}>Not now</button></div>
      </div>
    </div>
  );
}

function Banners({ space }: { space?: Space }) {
  const s = useUi((x) => x);
  const b = myBinding(s);
  const backup = s.runtime?.backup;
  const restoring = s.runtime?.restoring;
  if (!restoring && !b?.shrinkPending && backup?.state !== 'interrupted') return null;
  return (
    <div className="banners">
      {restoring && <span className="statpill"><span className="spin" />{s.runtime?.recoveryPending ? 'Still restoring your windows. Edits pause until this finishes.' : 'Restoring windows after the browser restarted. Edits pause until this finishes.'}</span>}
      {backup?.state === 'interrupted' && (
        <div className="bn warn" role="alert"><Icon name="alert" />
          <div className="tx"><strong>Backup paused</strong><span>{backup.error ?? 'Chrome did not finish saving the backup file.'}</span></div>
          <button className="btn sm" onClick={() => act.openUrl('chrome://settings/downloads')}>Download settings</button>
          <button className="btn sm primary" onClick={() => void rpc({ type: 'EXPORT_BACKUP' }).catch(() => undefined)}>Back up now</button>
        </div>
      )}
      {b?.shrinkPending && space && (
        <div className="bn danger" role="alert"><Icon name="alert" />
          <div className="tx"><strong>This window went from {plural(b.shrinkPending.from, 'tab')} to {b.shrinkPending.to}</strong><span>Tabla did not overwrite the space. Your {plural(b.shrinkPending.from, 'saved tab')} are safe.</span></div>
          <button className="btn sm" onClick={() => void rpc({ type: 'RESOLVE_SHRINK', windowId: s.windowId, action: 'keep' }).catch(() => undefined)}>Keep {plural(b.shrinkPending.to, 'tab')}</button>
          <button className="btn sm primary" onClick={() => void rpc({ type: 'RESOLVE_SHRINK', windowId: s.windowId, action: 'restore' }).catch(() => undefined)}>Restore {plural(b.shrinkPending.from - b.shrinkPending.to, 'tab')}</button>
        </div>
      )}
    </div>
  );
}

function TabsCard({ space, tabs }: { space: Space; tabs: TabRecord[] }) {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const b = myBinding(s);
  const scroller = useRef<HTMLDivElement>(null);
  const lastClicked = useRef<string | null>(null);
  const [picker, setPicker] = useState<{ anchor: Anchor; ids: string[] } | null>(null);
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 640;
  const compact = document.documentElement.dataset.density === 'compact';
  const rowH = narrow ? 46 : compact ? 34 : 40;
  const virt = useVirtualizer({ count: tabs.length, getScrollElement: () => scroller.current, estimateSize: () => rowH, overscan: 12 });
  useEffect(() => { virt.measure(); }, [rowH]); // eslint-disable-line react-hooks/exhaustive-deps
  const deferred = useMemo(() => new Set(b?.deferredTabIds ?? []), [b?.deferredTabIds]);
  // "×N": how many copies of the same page this Space holds. The chip counts exact-address extras.
  const { copies, extra } = useMemo(() => {
    const loose = new Map<string, number>();
    const strict = new Map<string, number>();
    for (const t of tabs) { loose.set(t.looseUrlKey, (loose.get(t.looseUrlKey) ?? 0) + 1); strict.set(t.strictUrlKey, (strict.get(t.strictUrlKey) ?? 0) + 1); }
    // The chip opens the "Exact address" preview, so it counts exact extras only.
    let n = 0;
    for (const c of strict.values()) n += c - 1;
    return { copies: loose, extra: n };
  }, [tabs]);
  const sel = ui.selected;
  const selIds = tabs.filter((t) => sel.has(t.id)).map((t) => t.id);
  // Where a dragged tab would land: before or after the row at `index`.
  const [drop, setDrop] = useState<{ index: number; after: boolean } | null>(null);
  const [dragging, setDragging] = useState<Set<string>>(new Set());

  /** A dragged row takes the rest of the selection with it when it is part of one. */
  const dragIds = (t: TabRecord) => (sel.has(t.id) && selIds.length > 1 ? selIds : [t.id]);
  /** The Space's order with `ids` taken out and put back, together, before the tab now at `at`. */
  const reorder = (ids: string[], at: number) => {
    const moving = new Set(ids);
    const before = tabs.slice(0, at).filter((t) => !moving.has(t.id)).map((t) => t.id);
    const after = tabs.slice(at).filter((t) => !moving.has(t.id)).map((t) => t.id);
    const next = [...before, ...tabs.filter((t) => moving.has(t.id)).map((t) => t.id), ...after];
    if (next.some((id, i) => id !== tabs[i]!.id)) act.reorderTabs(space.id, next);
  };
  const onRowDragOver = (e: React.DragEvent<HTMLElement>, index: number) => {
    const drag = currentTabDrag(e);
    if (!drag || drag.spaceId !== space.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    if (drop?.index !== index || drop.after !== after) setDrop({ index, after });
  };
  const onRowDrop = (e: React.DragEvent<HTMLElement>, index: number) => {
    const drag = currentTabDrag(e);
    const target = drop ?? { index, after: false };
    setDrop(null);
    if (!drag || drag.spaceId !== space.id) return;
    e.preventDefault();
    reorder(drag.tabIds, target.index + (target.after ? 1 : 0));
  };
  /** The same move from the keyboard: Alt+Up / Alt+Down on the handle steps the tab by one place. */
  const onGripKey = (e: React.KeyboardEvent, index: number) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const to = e.key === 'ArrowUp' ? index - 1 : index + 2;
    if (to < 0 || to > tabs.length) return;
    reorder([tabs[index]!.id], to);
    virt.scrollToIndex(Math.max(0, Math.min(tabs.length - 1, e.key === 'ArrowUp' ? index - 1 : index + 1)));
  };

  const toggle = (index: number, shift: boolean) => {
    const next = new Set(sel);
    // The anchor is kept by tab id: tabs closed or moved since the last click shift every index.
    const anchor = lastClicked.current ? tabs.findIndex((t) => t.id === lastClicked.current) : -1;
    if (shift && anchor >= 0) {
      const [from, to] = [Math.min(anchor, index), Math.max(anchor, index)];
      for (let i = from; i <= to; i++) next.add(tabs[i]!.id);
    } else if (next.has(tabs[index]!.id)) next.delete(tabs[index]!.id); else next.add(tabs[index]!.id);
    lastClicked.current = tabs[index]!.id;
    ui.setSelected(next);
  };
  const focusTab = (t: TabRecord, e: React.MouseEvent | React.KeyboardEvent) => {
    if (deferred.has(t.id) && !isRestorableUrl(t.url)) return showToast({ message: 'This address cannot be opened by an extension. Copy the link instead.', error: true });
    void rpc({ type: 'FOCUS_TAB', spaceId: space.id, tabId: t.id, windowId: s.windowId, newCopy: e.metaKey || e.ctrlKey }).catch(() => undefined);
  };
  const copyLinks = async (ids: string[]) => { const set = new Set(ids); await copyText(tabs.filter((t) => set.has(t.id)).map((t) => t.url).join('\n')); showToast({ message: `Copied ${plural(ids.length, 'link')}` }); };
  const moveTo = (ids: string[]) => (spaceId: string) => { act.moveTabs(ids, space.id, spaceId); ui.setSelected(new Set()); };
  const all = tabs.map((t) => t.id);
  const tabsMenu = (el: Element) => ui.menu(anchorOf(el), [
    { icon: 'link', label: 'Copy all links', hint: ui.hint('copy-links'), onSelect: () => void copyLinks(all) },
    'sep',
    { icon: 'sortaz', label: 'Sort alphabetically', onSelect: () => void rpc({ type: 'SORT_TABS', spaceId: space.id, by: 'title' }).catch(() => undefined) },
    { icon: 'globe', label: 'Sort by domain', onSelect: () => void rpc({ type: 'SORT_TABS', spaceId: space.id, by: 'domain' }).catch(() => undefined) },
    'sep',
    { icon: 'checksq', label: 'Select…', hint: ui.hint('select-all'), disabled: tabs.length === 0, onSelect: () => ui.setSelected(new Set(all)) },
    { icon: 'arrow', label: 'Move all tabs', disabled: tabs.length === 0, onSelect: () => setPicker({ anchor: anchorOf(el), ids: all }) },
    { icon: 'refresh', label: 'Reload all tabs', onSelect: () => void rpc({ type: 'RELOAD_TABS', spaceId: space.id }).catch(() => undefined) },
    'sep',
    { icon: 'dup', label: 'Close duplicate tabs', disabled: extra === 0, onSelect: () => ui.open({ kind: 'duplicates', spaceId: space.id }) },
    { icon: 'x', label: 'Close all tabs', disabled: tabs.length === 0, onSelect: () => act.closeTabs(space.id, all) },
  ], 'Tabs menu', { width: 262, align: 'right' });

  return (
    <div className="tabsec">
      <div className="tabs-h">
        <Icon name="window" /><h2>Tabs</h2><span className="n num">{tabs.length}</span>
        {extra > 0 && sel.size === 0 && <button className="chipbtn" onClick={() => ui.open({ kind: 'duplicates', spaceId: space.id })}><Icon name="dup" />Close duplicates</button>}
        <span className="sp" />
        <button className="ib" aria-label="History" title={`Restore previous tabs  ${ui.hint('history')}`} onClick={() => ui.open({ kind: 'history' })}><Icon name="history" /></button>
        <button className="ib" aria-label="Tabs menu" aria-haspopup="menu" onClick={(e) => tabsMenu(e.currentTarget)}><Icon name="more" /></button>
      </div>
      <section className="card scroll" ref={scroller} aria-label="Tabs">
        {selIds.length > 0 && (
          <div className="selbar" style={{ position: 'sticky', top: 0, zIndex: 2 }}>
            <span className="ct num">{selIds.length} selected</span>
            <button className="btn sm" onClick={(e) => setPicker({ anchor: anchorOf(e.currentTarget), ids: selIds })}><Icon name="arrow" sm />Move</button>
            <button className="btn sm" onClick={() => void copyLinks(selIds)}><Icon name="link" sm />Copy links</button>
            <button className="btn sm" onClick={() => { act.closeTabs(space.id, selIds); ui.setSelected(new Set()); }}><Icon name="x" sm />Close</button>
            <span className="sp" />
            <button className="btn sm ghost hide-390" onClick={() => ui.setSelected(new Set())}>Clear <Kbd>Esc</Kbd></button>
          </div>
        )}
        {tabs.length === 0 ? (
          <div className="empty"><Icon name="window" /><strong>No tabs in this space yet</strong><span>Open a page in this window and it is saved here.</span></div>
        ) : (
          <ul className="tl vlist" style={{ height: virt.getTotalSize() }}>
            {virt.getVirtualItems().map((v) => {
              const t = tabs[v.index]!;
              const live = b?.live[t.id];
              const lazy = deferred.has(t.id);
              const title = displayTitle(t.title, t.url);
              const n = copies.get(t.looseUrlKey) ?? 1;
              const local = t.url.startsWith('file:') ? 'file://' : t.url.startsWith('chrome:') ? 'chrome://' : null;
              return (
                <li key={t.id} className="vrow" style={{ height: rowH, transform: `translateY(${v.start}px)` }}>
                  <div className={`tr ${live?.active ? 'cur' : ''} ${sel.has(t.id) ? 'sel' : ''} ${lazy || live?.discarded ? 'dimt' : ''} ${dragging.has(t.id) ? 'dragging' : ''} ${drop?.index === v.index ? (drop.after ? 'drop-after' : 'drop-before') : ''}`} style={{ height: rowH }} data-tab-id={t.id}
                    onDragOver={(e) => onRowDragOver(e, v.index)} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null); }} onDrop={(e) => onRowDrop(e, v.index)}>
                    <button className="grip" draggable aria-label={`Reorder ${title}`} title="Drag to reorder, or to a space in the sidebar. Alt+↑ / Alt+↓ moves it one place." aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                      onDragStart={(e) => { const ids = dragIds(t); beginTabDrag(e, { spaceId: space.id, tabIds: ids }); const row = e.currentTarget.closest('.tr'); if (row) e.dataTransfer.setDragImage(row, 16, rowH / 2); setDragging(new Set(ids)); }}
                      onDragEnd={() => { endTabDrag(); setDragging(new Set()); setDrop(null); }} onKeyDown={(e) => onGripKey(e, v.index)}><Icon name="grip" sm /></button>
                    <Check on={sel.has(t.id)} label={`Select ${title}`} onChange={(_on, e) => toggle(v.index, e.shiftKey)} />
                    <Favicon url={t.url} />
                    <button className="tt" title={`${title}\n${t.url}`} onClick={(e) => focusTab(t, e)} onAuxClick={(e) => { if (e.button === 1) void rpc({ type: 'FOCUS_TAB', spaceId: space.id, tabId: t.id, windowId: s.windowId, background: true }).catch(() => undefined); }}>{title}</button>
                    <span className="cues">
                      {n > 1 && <span className="dupb num" title={`${n} copies open`}>×{n}</span>}
                      {local && <span className="lbadge">{local}</span>}
                      {t.pinned && <span title="Pinned"><Icon name="pin" sm /></span>}
                      {live?.discarded && <span title="Unloaded by Chrome to save memory"><Icon name="pause" sm /></span>}
                      {lazy && <span title="Not loaded yet. Click to load"><Icon name="lazy" sm /></span>}
                      {live?.audible && <span className="aud" title="Playing audio"><Icon name="vol" sm /></span>}
                    </span>
                    <span className="acts">
                      <button className="ib" aria-label="Move to space" title="Move to space" onClick={(e) => setPicker({ anchor: anchorOf(e.currentTarget), ids: [t.id] })}><Icon name="arrow" sm /></button>
                      <button className="ib" aria-label="Copy link" title="Copy link" onClick={() => void copyLinks([t.id])}><Icon name="link" sm /></button>
                      <button className="ib" aria-label="Close tab" title="Close tab" onClick={() => act.closeTabs(space.id, [t.id])}><Icon name="x" sm /></button>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {picker && (
        <SpacePicker anchor={picker.anchor} exclude={space.id} title={`Move ${plural(picker.ids.length, 'tab')} to…`} onClose={() => setPicker(null)} onPick={moveTo(picker.ids)}
          onNew={(title) => { act.createSpace(title, { fromTabIds: picker.ids, fromSpaceId: space.id }); ui.setSelected(new Set()); }} />
      )}
    </div>
  );
}

export function Workspace({ onMenuButton }: { onMenuButton: () => void }) {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const space = currentSpace(s);
  const tabs = space ? tabsBySpace(s).get(space.id) ?? [] : [];
  const [kindAnchor, setKindAnchor] = useState<Anchor | null>(null);
  const suggested = space && ui.suggestion?.spaceId === space.id ? ui.suggestion : null;
  const canName = !!s.runtime?.ai.can.suggestName;
  // The reason a disabled chip is disabled shows on hover and on keyboard focus, not only as a title.
  const [tipOpen, setTipOpen] = useState(false);
  // "Saving" is the service worker's own state: a change in this window is waiting to be written.
  const saving = !!myBinding(s)?.saving;
  const saveFailed = !!myBinding(s)?.saveFailed;

  const offer = s.runtime?.firstRunOffer;
  const editing = !!space && ui.renaming === space.id;
  const openSearch = () => ui.open({ kind: 'palette', mode: 'search' });
  const spaceMenu = (el: Element) => space && ui.menu(anchorOf(el), spaceMenuItems(space, ui, { isCurrent: true, isOpen: true }), 'Space menu', { width: 290, align: 'right' });
  const save = s.runtime?.restoring ? <><span className="spin" />Restoring</> : saveFailed ? <><Icon name="alert" />Not saved yet, retrying</> : space?.isTemporary ? <><Icon name="dot" />Unsaved</> : saving ? <><span className="spin" />Saving</> : <><Icon name="check" />Saved</>;
  const searchPill = (compact: boolean) => (
    <div className="search" role="search">
      <button className="open" onClick={openSearch} aria-label="Search tabs and spaces" aria-keyshortcuts="Alt+S"><Icon name="search" sm={compact} /><span className="lbl">{compact ? 'Search' : 'Search tabs and spaces'}</span></button>
      {/* Both ways in are hinted: ⌥S searches, ⌘K opens the same overlay as a command palette. */}
      {!compact && (
        <span className="hints">
          <button onClick={openSearch} title="Search" tabIndex={-1}><Kbd>{ui.hint('search')}</Kbd></button>
          <span className="sepdot" aria-hidden="true" />
          <button onClick={() => ui.open({ kind: 'palette', mode: 'commands' })} title="Command palette" aria-label="Command palette"><Kbd>{ui.hint('palette')}</Kbd></button>
        </span>
      )}
    </div>
  );

  let body;
  if (!s.ready) {
    body = <div className="work"><div className="tabsec"><div className="tabs-h"><Icon name="window" /><h2>Tabs</h2></div><section className="card">{[62, 48, 71, 55, 66, 40, 58].map((w, i) => <div key={i} className="tr"><span className="cb" /><span className="fav" style={{ ['--fv' as string]: 'var(--skel)' }} /><div className="skel" style={{ width: `${w}%` }} /></div>)}</section></div></div>;
  } else if (!space && offer && !offer.dismissed) {
    body = <FirstRun />;
  } else if (!space) {
    body = (
      <div className="work"><Banners />
        <div className="unbound">
          <h1>This window is not a space yet</h1>
          <p>Open a page here and Tabla tracks the window as an unsaved session. Or pick a space on the left to open it in this window.</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary" onClick={() => ui.open({ kind: 'prompt', title: 'Name this window', label: 'Space name', confirm: 'Save as space', run: (title) => void rpc({ type: 'ADOPT_WINDOW', windowId: s.windowId, title }).catch(() => undefined) })}>Save this window as a space…</button>
            <button className="btn" onClick={openSearch}>Search spaces <Kbd>{ui.hint('search')}</Kbd></button>
            <button className="btn" onClick={() => ui.open({ kind: 'import' })}>Import from Workona…</button>
          </div>
        </div>
      </div>
    );
  } else {
    body = <div className="work"><Banners space={space} /><TabsCard space={space} tabs={tabs} /></div>;
  }

  const color = space && !space.isTemporary ? space.color : 'neutral';
  return (
    <main className="main">
      <div className={`topbar c-${color}`} />
      <div className="mtop">
        <button className="ib" aria-label="Spaces" onClick={onMenuButton}><Icon name="menu" /></button>
        {searchPill(true)}
        {space && <button className="ib" aria-label="Space menu" aria-haspopup="menu" onClick={(e) => spaceMenu(e.currentTarget)}><Icon name="more" /></button>}
      </div>
      <div className="hdr">
        {searchPill(false)}
        <span className="sp" />
        {space && <span className="save" aria-live="polite">{save}</span>}
        {space && <button className="ib" aria-label="Space menu" aria-haspopup="menu" style={{ color: 'var(--text)' }} onClick={(e) => spaceMenu(e.currentTarget)}><Icon name="more" /></button>}
      </div>
      {space && (
        <div className="titlerow" onPointerOver={(e) => setTipOpen(!!(e.target as Element).closest('.tipwrap'))} onPointerLeave={() => setTipOpen(false)}>
          {editing ? (
            suggested?.title
              ? <><InlineEdit key={suggested.title} className="ed sugg-ed" label="Space name" initial={suggested.title} saved={space.title} placeholder="Name this space" onCommit={(title) => { ui.setRenaming(null); act.update(space.id, { title }); }} onCancel={() => ui.setRenaming(null)} /><span className="sugg hide-sm">Suggested by <b>{PROVIDER_LABEL[suggested.provider ?? ''] ?? 'AI'}</b> · Enter to keep, Esc to cancel</span></>
              : <><InlineEdit label="Space name" initial={space.isTemporary ? '' : space.title} placeholder="Name this space" onCommit={(title) => { ui.setRenaming(null); act.update(space.id, { title }); }} onCancel={() => ui.setRenaming(null)} /><span className="hint hide-sm">Enter to save</span></>
          ) : space.isTemporary ? (
            <><h1 className="unsaved" title="Click to name this space" role="button" tabIndex={0} onClick={() => ui.setRenaming(space.id)} onKeyDown={(e) => { if (e.key === 'Enter') ui.setRenaming(space.id); }}>Unsaved</h1><span className="hint hide-sm">{tabs[0] ? domainOf(tabs[0].url) : space.title} · {plural(tabs.length, 'tab')}</span></>
          ) : (
            <h1 title="Double-click to rename" onDoubleClick={() => ui.setRenaming(space.id)}>{space.title}</h1>
          )}
          {!space.isTemporary && !editing && (
            <button className={`pill ${space.spaceKindSource === 'default' ? 'kind-default' : `kind-${space.spaceKind}`} ${kindAnchor ? 'on' : ''}`} aria-haspopup="dialog" aria-label={`Space type: ${kindLabel(space.spaceKind)}${space.spaceKindSource === 'default' ? ' (not chosen yet)' : ''}`} onClick={(e) => setKindAnchor(anchorOf(e.currentTarget))}>
              <Icon name={KIND_ICON[space.spaceKind]} sm />{kindLabel(space.spaceKind)}
            </button>
          )}
          {/* An unnamed window is where a suggested name helps most: it gets the chip too. */}
          {!editing && (
            <SuggestNameChip
              state={suggested?.busy ? 'busy' : canName && tabs.length > 0 ? 'idle' : 'disabled'}
              reason={canName ? 'This space has no tabs to name it from' : missingFor('suggestName', s.runtime!.ai.providers)}
              showTip={tipOpen} onClick={() => void suggestName(space.id, ui)}
            />
          )}
        </div>
      )}
      {body}
      {kindAnchor && space && <KindPopover space={space} anchor={kindAnchor} onClose={() => setKindAnchor(null)} />}
    </main>
  );
}
