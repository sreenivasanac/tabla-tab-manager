import { syncCueOf } from './phase3/SyncSettings';
import { SyncCue } from './phase3/views';
import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Space, SpaceGroup, TabRecord } from '@tabla/shared-schema';
import { BUILT_IN_THEMES, displayTitle } from '@tabla/shared-schema';
import { act, currentTabDrag, spaceMenuItems, useUiCtx } from './context';
import { Favicon, Icon, InlineEdit, anchorOf, relativeTime, useFloating, plural, type Anchor, type MenuItem } from './kit';
import { currentSpace, getState, openSpaceIds, rpc, tabsBySpace, useUi, type UiState } from './store';
import { activeTheme } from './theme';

type KindFilter = 'all' | 'work' | 'knowledge';
type Row =
  | { t: 'sec'; key: 'open' | 'spaces' }
  | { t: 'sub'; key: string; label: string; count?: number; collapsed: boolean; group?: SpaceGroup }
  | { t: 'open'; space: Space }
  | { t: 'unsaved'; space: Space }
  | { t: 'space'; space: Space; open: boolean }
  | { t: 'filter' }
  | { t: 'empty'; text: string };

const byOrder = (a: Space, b: Space) => a.order - b.order || (a.id < b.id ? -1 : 1);

function buildRows(s: UiState, open: Set<string>, filter: KindFilter, unsavedOpen: boolean, archive: boolean): Row[] {
  const all = [...s.spaces.values()];
  const rows: Row[] = [{ t: 'sec', key: 'open' }];
  const openSpaces = all.filter((x) => open.has(x.id) && x.state !== 2).sort((a, b) => a.createdAt - b.createdAt);
  for (const space of openSpaces) rows.push({ t: 'open', space });
  if (openSpaces.length === 0) rows.push({ t: 'empty', text: s.runtime?.firstRunOffer && !s.runtime.firstRunOffer.dismissed ? 'Adopt a window to see it here.' : 'No space is open in a window yet.' });
  // Closed unnamed windows sit directly under Open, above Spaces.
  const unsaved = all.filter((x) => x.isTemporary && x.state === 0 && !open.has(x.id)).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  if (unsaved.length) {
    rows.push({ t: 'sub', key: 'unsaved', label: 'Unsaved', count: unsaved.length, collapsed: !unsavedOpen });
    if (unsavedOpen) for (const space of unsaved) rows.push({ t: 'unsaved', space });
  }
  rows.push({ t: 'sec', key: 'spaces' }, { t: 'filter' });
  // The Work / Knowledge filter narrows this section only; Open and Unsaved always show everything.
  const saved = all.filter((x) => !x.isTemporary && x.state === (archive ? 1 : 0) && (filter === 'all' || x.spaceKind === filter));
  const before = rows.length;
  for (const space of saved.filter((x) => !x.groupId || !s.groups.has(x.groupId)).sort(byOrder)) rows.push({ t: 'space', space, open: open.has(space.id) });
  for (const g of [...s.groups.values()].filter((x) => x.state === 0).sort((a, b) => a.order - b.order)) {
    const inGroup = saved.filter((x) => x.groupId === g.id).sort(byOrder);
    if ((filter !== 'all' || archive) && inGroup.length === 0) continue;
    rows.push({ t: 'sub', key: g.id, label: g.title, count: inGroup.length, collapsed: g.collapsed, group: g });
    if (!g.collapsed) for (const space of inGroup) rows.push({ t: 'space', space, open: open.has(space.id) });
  }
  if (rows.length === before) {
    rows.push({ t: 'empty', text: archive ? 'Nothing is archived.' : filter === 'knowledge' ? "No Knowledge spaces yet. Set a space's type from its header." : filter === 'work' ? 'No Work spaces yet.' : 'No spaces yet.' });
  }
  return rows;
}

function Peek({ space, anchor, tabs, onEnter, onLeave, close }: { space: Space; anchor: Anchor; tabs: TabRecord[]; onEnter: () => void; onLeave: () => void; close: () => void }) {
  const ui = useUiCtx();
  const { ref, pos } = useFloating(anchor, 330, 'left', 'beside');
  const shown = tabs.slice(0, 7);
  return (
    <div ref={ref} className="peek" style={pos} onMouseEnter={onEnter} onMouseLeave={onLeave} role="dialog" aria-label={`Tabs in ${space.title}`}>
      <h4>{plural(tabs.length, 'tab')}{space.isTemporary && space.closedAt ? <span className="hint" style={{ fontWeight: 400 }}> · closed {relativeTime(space.closedAt)}</span> : null}</h4>
      {shown.map((t) => (
        <div key={t.id} className="pr">
          <Favicon url={t.url} />
          <b title={t.url}>{displayTitle(t.title, t.url)}</b>
          <button className="x ib" aria-label={`Close ${displayTitle(t.title, t.url)}`} style={{ width: 24, height: 24 }} onClick={() => act.closeTabs(space.id, [t.id])}><Icon name="x" sm /></button>
        </div>
      ))}
      {tabs.length > shown.length && <div className="pr"><b style={{ color: 'var(--text-muted)' }}>{tabs.length - shown.length} more</b></div>}
      {tabs.length === 0 && <div className="pr"><b style={{ color: 'var(--text-muted)' }}>No tabs saved</b></div>}
      {space.isTemporary && space.closedAt ? (
        <div style={{ display: 'flex', gap: 8, padding: '8px 10px 6px' }}>
          <button className="btn sm primary" onClick={() => { close(); act.switchTo(space.id, true); }}>Reopen</button>
          <button className="btn sm" onClick={() => { close(); ui.setRenaming(space.id); }}>Name it…</button>
        </div>
      ) : null}
    </div>
  );
}

export function Sidebar({ onNavigate }: { onNavigate: () => void }) {
  const s = useUi((x) => x);
  const ui = useUiCtx();
  const [filter, setFilter] = useState<KindFilter>('all');
  const [unsavedOpen, setUnsavedOpen] = useState(true);
  const [archive, setArchive] = useState(false);
  const [peek, setPeek] = useState<{ spaceId: string; anchor: Anchor } | null>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const open = useMemo(() => openSpaceIds(s), [s.runtime]);
  const rows = useMemo(() => buildRows(s, open, filter, unsavedOpen, archive), [s.version, s.runtime, open, filter, unsavedOpen, archive]);
  const bySpace = tabsBySpace(s);
  const current = currentSpace(s);
  const settings = s.runtime?.settings;
  const counts = settings?.showTabCounts !== false;
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: (i) => (rows[i]!.t === 'sec' ? 46 : rows[i]!.t === 'sub' ? 34 : rows[i]!.t === 'empty' ? 52 : 32), overscan: 12 });

  const hoverIn = (space: Space, el: HTMLElement) => { clearTimeout(peekTimer.current); const anchor = anchorOf(el); peekTimer.current = setTimeout(() => setPeek({ spaceId: space.id, anchor }), 450); };
  const hoverOut = () => { clearTimeout(peekTimer.current); peekTimer.current = setTimeout(() => setPeek(null), 220); };
  const go = (space: Space, e: React.MouseEvent | React.KeyboardEvent) => { setPeek(null); onNavigate(); act.switchTo(space.id, e.metaKey || e.ctrlKey); };
  const rename = (space: Space) => <InlineEdit label={`Name for ${space.title}`} initial={space.isTemporary ? '' : space.title} placeholder="Name this space" onCommit={(title) => { ui.setRenaming(null); act.update(space.id, { title }); }} onCancel={() => ui.setRenaming(null)} />;
  const spaceMenu = (space: Space, el: Element) => ui.menu(anchorOf(el), spaceMenuItems(space, ui, { isCurrent: space.id === current?.id, isOpen: open.has(space.id) }), `Menu for ${space.title}`, { width: 290 });
  // Tabs dragged from the Tabs card can be dropped on a Space (move them there) or on "+" (a new Space from them).
  const [dropOn, setDropOn] = useState<string | null>(null);
  const dropTarget = (key: string, accepts: (fromSpaceId: string) => boolean, onTabs: (tabIds: string[], fromSpaceId: string) => void) => ({
    onDragOver: (e: React.DragEvent) => { const d = currentTabDrag(e); if (!d || !accepts(d.spaceId)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropOn !== key) setDropOn(key); },
    onDragLeave: (e: React.DragEvent) => { if (!(e.currentTarget as Element).contains(e.relatedTarget as Node | null)) setDropOn((cur) => (cur === key ? null : cur)); },
    onDrop: (e: React.DragEvent) => { const d = currentTabDrag(e); setDropOn(null); if (!d || !accepts(d.spaceId)) return; e.preventDefault(); ui.setSelected(new Set()); onTabs(d.tabIds, d.spaceId); },
  });
  const spaceDrop = (space: Space) => dropTarget(space.id, (from) => from !== space.id, (tabIds, from) => act.moveTabs(tabIds, from, space.id));
  const newSpaceDrop = dropTarget('new', () => true, (tabIds, from) => ui.open({ kind: 'prompt', title: `New space from ${plural(tabIds.length, 'tab')}`, label: 'Space name', confirm: 'Create and move', run: (title) => act.createSpace(title, { fromTabIds: tabIds, fromSpaceId: from }) }));
  const rowKeys = (space: Space) => ({ tabIndex: 0, role: 'button' as const, onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && e.key === 'Enter' && !e.nativeEvent.isComposing) go(space, e); } });

  const renderRow = (row: Row) => {
    switch (row.t) {
      case 'sec':
        return row.key === 'open' ? (
          <div className="sec-h">
            <Icon name="stack" /><span className="lb">Open</span>
            <button className="ib" aria-label="Open spaces menu" onClick={(e) => ui.menu(anchorOf(e.currentTarget), [
              { icon: 'x', label: 'Close all spaces', onSelect: () => void rpc({ type: 'CLOSE_ALL_SPACES', exceptWindowId: s.windowId }).catch(() => undefined) },
              { icon: 'x', label: 'Close all unsaved spaces', onSelect: () => void rpc({ type: 'CLOSE_ALL_UNSAVED_SPACES', exceptWindowId: s.windowId }).catch(() => undefined) },
            ], 'Open spaces')}><Icon name="more" sm /></button>
            <button className={`ib plus ${dropOn === 'new' ? 'drop' : ''}`} {...newSpaceDrop} aria-label="New space" title={`New space  ${ui.hint('new-space')}`} onClick={() => ui.open({ kind: 'prompt', title: 'New space', label: 'Space name', placeholder: 'For example: Trip planning', confirm: 'Create and open', run: (title) => act.createSpace(title, { openHere: true }) })}><Icon name="plus" sm /></button>
          </div>
        ) : (
          <div className="sec-h">
            <Icon name="layers" /><span className="lb">{archive ? 'Archived spaces' : 'Spaces'}</span>
            <button className={`ib ${archive ? 'on' : ''}`} aria-label={archive ? 'Show spaces' : 'Show archived spaces'} aria-pressed={archive} title={archive ? 'Back to spaces' : 'Archive'} onClick={() => setArchive(!archive)}><Icon name="archive" sm /></button>
          </div>
        );
      case 'sub': {
        const toggle = () => (row.group ? void rpc({ type: 'UPDATE_GROUP', groupId: row.group.id, patch: { collapsed: !row.collapsed } }).catch(() => undefined) : setUnsavedOpen(row.collapsed));
        const menu: MenuItem[] = row.group ? [
          { icon: 'plus', label: 'New space here', onSelect: () => ui.open({ kind: 'prompt', title: `New space in ${row.label}`, label: 'Space name', confirm: 'Create', run: (title) => act.createSpace(title, { groupId: row.group!.id }) }) },
          { icon: 'pencil', label: 'Rename section', onSelect: () => ui.open({ kind: 'prompt', title: 'Rename section', label: 'Section name', initial: row.label, confirm: 'Rename', run: (title) => void rpc({ type: 'UPDATE_GROUP', groupId: row.group!.id, patch: { title } }).catch(() => undefined) }) },
          { icon: 'trash', label: 'Delete section', danger: true, onSelect: () => void rpc({ type: 'DELETE_GROUP', groupId: row.group!.id }).catch(() => undefined) },
        ] : [
          // Exactly the entries listed now, at the library revision they were listed at: one that changes in between is refused, not cleared.
          { icon: 'trash', label: 'Clear unsaved', danger: true, onSelect: () => { const st = getState(); const openNow = openSpaceIds(st); void rpc({ type: 'CLEAR_UNSAVED_CLOSED', spaceIds: [...st.spaces.values()].filter((sp) => sp.isTemporary && sp.state === 0 && !openNow.has(sp.id)).map((sp) => sp.id), expectedLibraryHlc: st.runtime?.libraryHlc ?? '' }).catch(() => undefined); } },
        ];
        return (
          <div className="sec-h sub">
            <button className="lb" aria-expanded={!row.collapsed} onClick={toggle}><Icon name={row.collapsed ? 'right' : 'down'} sm />{row.label}</button>
            {counts && row.count !== undefined ? <span className="n num">{row.count}</span> : null}
            <button className="ib" aria-label={`${row.label} menu`} onClick={(e) => ui.menu(anchorOf(e.currentTarget), menu, row.label)}><Icon name="more" sm /></button>
          </div>
        );
      }
      case 'open': {
        const { space } = row;
        if (ui.renaming === space.id && space.id !== current?.id) return <div className={`row renaming c-${space.isTemporary ? 'neutral' : space.color}`}>{rename(space)}</div>;
        const vault = s.runtime?.vault.spaces[space.id];
        const bound = Object.values(s.runtime?.bindings ?? {}).some((b) => b.spaceId === space.id);
        const active = space.id === current?.id;
        return (
          <div className={`row c-${space.isTemporary ? 'neutral' : space.color} ${active ? 'active' : ''} ${space.isTemporary ? 'live' : ''} ${dropOn === space.id ? 'drop' : ''}`} {...rowKeys(space)} {...(space.isTemporary ? {} : spaceDrop(space))} aria-current={active ? 'page' : undefined}
            onClick={(e) => go(space, e)} onDoubleClick={() => ui.setRenaming(space.id)} onMouseEnter={(e) => hoverIn(space, e.currentTarget)} onMouseLeave={hoverOut}>
            <span className="nm" title={space.isTemporary ? 'Unsaved window. Double-click to name it.' : space.title}>{space.title}</span>
            <span className="cue">
              {!bound && vault ? <span title="Kept in the Vault window"><Icon name="vault" sm /></span> : null}
              {vault?.audible ? (
                <button className="aud" aria-label={vault.muted ? `Unmute ${space.title}` : `Mute ${space.title}`} title={vault.muted ? 'Muted. Click to unmute' : 'Playing audio. Click to mute'}
                  onClick={(e) => { e.stopPropagation(); void rpc({ type: 'MUTE_SPACE_TABS', spaceId: space.id, muted: !vault.muted }).catch(() => undefined); }}><Icon name={vault.muted ? 'mute' : 'vol'} sm /></button>
              ) : null}
            </span>
            {counts && <span className="ct num">{bySpace.get(space.id)?.length ?? 0}</span>}
            <span className="ex">
              <button className="ib" aria-label={`Open ${space.title} in a new window`} onClick={(e) => { e.stopPropagation(); act.switchTo(space.id, true); }}><Icon name="ext" sm /></button>
              {space.isTemporary
                ? <button className="ib" aria-label={`Close ${space.title}`} onClick={(e) => { e.stopPropagation(); act.closeSpace(space.id); }}><Icon name="x" sm /></button>
                : <button className="ib" aria-label={`Menu for ${space.title}`} onClick={(e) => { e.stopPropagation(); spaceMenu(space, e.currentTarget); }}><Icon name="more" sm /></button>}
            </span>
          </div>
        );
      }
      case 'unsaved': {
        const { space } = row;
        if (ui.renaming === space.id) return <div className="row renaming unsaved c-neutral">{rename(space)}</div>;
        return (
          <div className="row unsaved c-neutral" {...rowKeys(space)} onClick={(e) => go(space, e)} onMouseEnter={(e) => hoverIn(space, e.currentTarget)} onMouseLeave={hoverOut}>
            <span className="nm">{space.title}</span>
            <span className="age ct">{space.closedAt ? relativeTime(space.closedAt) : ''}</span>
            <span className="ex">
              <button className="ib" aria-label={`Reopen ${space.title}`} title="Reopen" onClick={(e) => { e.stopPropagation(); act.switchTo(space.id, true); }}><Icon name="ext" sm /></button>
              <button className="ib" aria-label={`Name ${space.title}`} title="Name it" onClick={(e) => { e.stopPropagation(); ui.setRenaming(space.id); }}><Icon name="pencil" sm /></button>
            </span>
          </div>
        );
      }
      case 'space': {
        const { space } = row;
        if (ui.renaming === space.id && !row.open) return <div className={`row renaming c-${space.color}`}>{rename(space)}</div>;
        return (
          <div className={`row c-${space.color} ${row.open ? 'dim' : ''} ${dropOn === space.id ? 'drop' : ''}`} {...rowKeys(space)} {...spaceDrop(space)} onClick={(e) => go(space, e)} onDoubleClick={() => ui.setRenaming(space.id)} onMouseEnter={(e) => hoverIn(space, e.currentTarget)} onMouseLeave={hoverOut}>
            <span className="nm" title={space.title}>{space.title}</span>
            {space.spaceKind === 'knowledge' ? <span className="cue auto" title="Knowledge space"><Icon name="library" sm /></span> : null}
            {counts && <span className="ct num">{bySpace.get(space.id)?.length ?? 0}</span>}
            <span className="ex">
              <button className="ib" aria-label={`Open ${space.title} in a new window`} onClick={(e) => { e.stopPropagation(); act.switchTo(space.id, true); }}><Icon name="ext" sm /></button>
              <button className="ib" aria-label={`Menu for ${space.title}`} onClick={(e) => { e.stopPropagation(); spaceMenu(space, e.currentTarget); }}><Icon name="more" sm /></button>
            </span>
          </div>
        );
      }
      case 'filter':
        return (
          <div className="kfilter" role="radiogroup" aria-label="Filter spaces by type">
            {(['all', 'work', 'knowledge'] as const).map((k) => <button key={k} role="radio" aria-checked={filter === k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : k === 'work' ? 'Work' : 'Knowledge'}</button>)}
          </div>
        );
      case 'empty':
        return <div className="sb-empty">{row.text}</div>;
    }
  };

  const backup = s.runtime?.backup;
  const cue = syncCueOf(useUi((x) => x.runtime?.sync));
  const backupText = !backup || backup.state === 'idle' ? (settings?.backupEnabled === false ? 'Backups off' : 'No backup yet') : backup.state === 'interrupted' ? 'Backup paused' : backup.state === 'running' ? 'Backing up…' : `Backed up ${relativeTime(backup.lastAt ?? Date.now())}`;
  const label = s.runtime?.profileLabel ?? 'Tabla';
  const theme = activeTheme(s.runtime?.themeConfig);
  const peekSpace = peek ? s.spaces.get(peek.spaceId) : undefined;
  const avatarMenu = (el: Element) => ui.menu(anchorOf(el), [
    { head: `${label} profile` },
    { custom: (
      <div className="seg3" role="radiogroup" aria-label="Appearance">
        {(['dark', 'light', 'system'] as const).map((m) => <button key={m} role="radio" aria-checked={settings?.appearance === m} className={settings?.appearance === m ? 'on' : ''} onClick={() => act.settings({ appearance: m })}><Icon name={m === 'dark' ? 'moon' : m === 'light' ? 'sun' : 'monitor'} sm />{m === 'dark' ? 'Dark' : m === 'light' ? 'Light' : 'System'}</button>)}
      </div>
    ) },
    { icon: 'palette', label: `Theme: ${theme.name}`, submenu: BUILT_IN_THEMES.map((t) => ({ label: t.name, checked: t.id === theme.id, onSelect: () => act.theme(t.id) })) },
    'sep',
    { icon: 'sliders', label: 'Settings', hint: ui.hint('settings'), onSelect: () => ui.open({ kind: 'settings' }) },
    { icon: 'keyboard', label: 'Keyboard shortcuts', hint: ui.hint('shortcuts'), onSelect: () => ui.open({ kind: 'shortcuts' }) },
    { icon: 'upload', label: 'Import from Workona', onSelect: () => ui.open({ kind: 'import' }) },
    'sep',
    { custom: <button className="mi" role="menuitem" onClick={() => ui.open({ kind: 'settings', tab: 'Backups and import' })}><span className={`led ${backup?.state === 'interrupted' ? 'warn' : ''}`} style={{ margin: '0 4px' }} /><span className="lb">{backupText}</span></button> },
    { icon: 'help', label: 'Help', onSelect: () => act.openUrl('https://github.com/sreenivasanac/tabla-tab-manager#readme') },
  ], 'Profile', { width: 270 });

  return (
    <aside className="sb" aria-label="Spaces">
      <div className="sb-top">
        <span className="logo" aria-hidden="true">T</span><span className="brand">Tabla</span>
        <button className="avatar" aria-label="Profile menu" aria-haspopup="menu" onClick={(e) => avatarMenu(e.currentTarget)}>{label.slice(0, 2).toUpperCase()}</button>
      </div>
      <div className="sb-scroll" ref={scroller}>
        <div className="vlist" style={{ height: virt.getTotalSize() }}>
          {virt.getVirtualItems().map((v) => (
            <div key={v.key} className="vrow" data-index={v.index} ref={virt.measureElement} style={{ transform: `translateY(${v.start}px)` }}>{renderRow(rows[v.index]!)}</div>
          ))}
        </div>
      </div>
      <div className="sb-foot">
        {/* With sync set up, this line says how sync is doing (quietly, never a banner). The backup
            line takes it back when a backup needs attention; it is always in the profile menu too. */}
        {cue && backup?.state !== 'interrupted'
          ? <><SyncCue state={cue.state} at={cue.at} onClick={() => ui.open({ kind: 'settings', tab: 'Sync & Sharing' })} /><span style={{ flex: 1 }} /></>
          : <button className="bk" style={{ textAlign: 'left' }} onClick={() => ui.open({ kind: 'settings', tab: 'Backups and import' })}><span className={`led ${backup?.state === 'interrupted' ? 'warn' : ''}`} />{backupText}</button>}
        <button className="ib" aria-label="Keyboard shortcuts" title={`Keyboard shortcuts  ${ui.hint('shortcuts')}`} onClick={() => ui.open({ kind: 'shortcuts' })}><Icon name="help" /></button>
        <button className="ib" aria-label="Settings" title={`Settings  ${ui.hint('settings')}`} onClick={() => ui.open({ kind: 'settings' })}><Icon name="sliders" /></button>
      </div>
      {peek && peekSpace && !ui.overlay && (
        <Peek space={peekSpace} anchor={peek.anchor} tabs={bySpace.get(peekSpace.id) ?? []} onEnter={() => clearTimeout(peekTimer.current)} onLeave={hoverOut} close={() => setPeek(null)} />
      )}
    </aside>
  );
}
