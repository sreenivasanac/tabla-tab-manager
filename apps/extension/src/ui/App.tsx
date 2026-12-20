import { useCallback, useEffect, useMemo, useState } from 'react';
import { UNDO_TOAST_MS } from '@tabla/shared-schema';
import { actionFor, bindingsWith, formatShortcut, type ShortcutAction } from '../config/shortcuts';
import { UiContext, act, type NameSuggestion, type Overlay, type Ui } from './context';
import { Icon, Menu, copyText, type Anchor, type MenuItem } from './kit';
import { Overlays } from './Overlays';
import { Sidebar } from './Sidebar';
import { clearIntent, clearToast, currentSpace, myBinding, rpc, tabsBySpace, useUi } from './store';
import { applyTheme, setSpaceFavicon } from './theme';
import { Workspace } from './Workspace';

const inField = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** The one app root, shared by the pinned Home Tab and the Side Panel. */
export function TablaApp() {
  const s = useUi((x) => x);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [menu, setMenu] = useState<{ anchor: Anchor; items: MenuItem[]; label: string; width?: number; align?: 'left' | 'right' } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [renaming, setRenamingRaw] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<NameSuggestion | null>(null);
  // Leaving the rename field (saved or cancelled) also lets go of the suggestion that filled it.
  const setRenaming = useCallback((id: string | null) => { setRenamingRaw(id); if (id === null) setSuggestion(null); }, []);
  const [drawer, setDrawer] = useState(false);
  const settings = s.runtime?.settings;
  const space = currentSpace(s);
  const bindings = useMemo(() => bindingsWith(settings?.shortcuts), [settings?.shortcuts]);

  const ui: Ui = useMemo(() => ({
    overlay, open: setOverlay, hint: (a: ShortcutAction) => formatShortcut(bindings[a]),
    menu: (anchor, items, label, opts) => setMenu({ anchor, items, label, ...opts }),
    selected, setSelected, renaming, setRenaming, suggestion, setSuggestion,
  }), [overlay, bindings, selected, renaming, suggestion, setRenaming]);
  // The Space shown in this window is renamed in the header; any other one inline in the sidebar.

  // Theme: applied through CSS custom properties whenever the config or the OS preference changes.
  const themeKey = JSON.stringify(s.runtime?.themeConfig ?? null);
  const appearance = settings?.appearance ?? 'dark';
  useEffect(() => {
    if (!s.runtime) return;
    const apply = () => applyTheme(s.runtime!.themeConfig, appearance);
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeKey, appearance]);

  // Home Tab identity: the tab's title and favicon show which Space this window holds.
  useEffect(() => {
    document.title = space ? (space.isTemporary ? `Unsaved · ${space.title}` : space.title) : 'Tabla';
    if (s.host !== 'homeTab' || !s.runtime) return;
    const css = getComputedStyle(document.documentElement);
    const color = css.getPropertyValue(`--sp-${space && !space.isTemporary ? space.color : 'neutral'}`).trim() || '#8B8F98';
    setSpaceFavicon(space && !space.isTemporary ? space.title : 'Tabla', color, '#FFFFFF');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space?.id, space?.title, space?.color, space?.isTemporary, themeKey, appearance, s.host, !!s.runtime]);

  useEffect(() => { setSelected(new Set()); setRenaming(null); }, [space?.id]);

  const run = useCallback((action: ShortcutAction | 'quick-move-intent', subjectTabId?: number) => {
    const st = s;
    const sp = currentSpace(st);
    switch (action) {
      case 'search': return setOverlay({ kind: 'palette', mode: 'search' });
      case 'palette': return setOverlay({ kind: 'palette', mode: 'commands' });
      case 'switcher': return setOverlay({ kind: 'palette', mode: 'switcher' });
      case 'new-space': return setOverlay({ kind: 'prompt', title: 'New space', label: 'Space name', placeholder: 'For example: Trip planning', confirm: 'Create and open', run: (title) => act.createSpace(title, { openHere: true }) });
      case 'quick-move':
      case 'quick-move-intent': {
        const last = st.runtime?.lastActiveContentTabByWindow[st.windowId];
        const chromeTabId = subjectTabId ?? last?.chromeTabId;
        return setOverlay({ kind: 'quickmove', chromeTabId, title: chromeTabId === last?.chromeTabId ? last?.title : undefined });
      }
      case 'close-space': if (sp) act.closeSpace(sp.id); return;
      case 'history': if (sp) setOverlay({ kind: 'history' }); return;
      case 'copy-links': if (sp) void copyText((tabsBySpace(st).get(sp.id) ?? []).map((t) => t.url).join('\n')); return;
      case 'settings': return setOverlay({ kind: 'settings' });
      case 'shortcuts': return setOverlay({ kind: 'shortcuts' });
      case 'select-all': if (sp) setSelected(new Set((tabsBySpace(st).get(sp.id) ?? []).map((t) => t.id))); return;
    }
  }, [s]);

  // A browser-level shortcut (possibly pressed while the worker slept) arrives as a durable intent.
  useEffect(() => {
    if (!s.intent || !s.ready) return;
    const { intent, subjectTabId } = s.intent;
    clearIntent();
    if (intent === 'quick-move') run('quick-move-intent', subjectTabId);
    else if (intent === 'close-space') run('close-space');
    else run(intent === 'new-space' ? 'new-space' : intent === 'switcher' ? 'switcher' : intent === 'palette' ? 'palette' : 'search');
  }, [s.intent, s.ready, run]);

  // In-app shortcuts: matched on event.code, skipped inside text fields and during IME composition.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === 'Escape' && !inField(e.target)) { if (selected.size) setSelected(new Set()); else if (drawer) setDrawer(false); return; }
      const action = actionFor(e, bindings);
      if (!action) return;
      const typing = inField(e.target);
      // Inside a field only the modifier combos that cannot type a character stay live.
      if (typing && !(e.metaKey || e.ctrlKey)) return;
      if (typing && action === 'select-all') return;
      if (overlay && overlay.kind !== 'palette' && !['search', 'palette', 'switcher'].includes(action)) return;
      e.preventDefault();
      run(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bindings, overlay, run, selected, drawer]);

  // Undo toast: 8 seconds, then it goes away on its own.
  useEffect(() => {
    if (!s.toast) return;
    const id = s.toast.id;
    const timer = setTimeout(() => clearToast(id), s.toast.error ? 10_000 : UNDO_TOAST_MS);
    return () => clearTimeout(timer);
  }, [s.toast]);

  if (s.fatal) return <div className="app"><main className="main"><div className="work"><div className="unbound"><h1>Tabla could not start</h1><p>{s.fatal}</p><button className="btn" onClick={() => location.reload()}>Try again</button></div></div></main></div>;
  const toast = s.toast;
  return (
    <UiContext.Provider value={ui}>
      <div className={`app ${drawer ? 'drawer-open' : ''}`} data-ready={s.ready} data-space={space?.id ?? ''} data-binding={myBinding(s)?.spaceId ?? ''}>
        <Sidebar onNavigate={() => setDrawer(false)} />
        {drawer && <div className="drawer-scrim" onClick={() => setDrawer(false)} />}
        <Workspace onMenuButton={() => setDrawer(!drawer)} />
        <Overlays />
        {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
        {toast && (
          <div className={`toast ${toast.error ? 'err' : ''}`} role="status" aria-live="polite" style={{ left: 20, bottom: 20 }}>
            <Icon name={toast.error ? 'alert' : 'check'} />
            <span>{toast.message}</span>
            {toast.batchId && <button className="btn sm" onClick={() => { act.undo(toast.batchId!); clearToast(toast.id); }}><Icon name="undo" sm />Undo</button>}
            {toast.action === 'kosha-log' && <button className="btn sm link" onClick={() => { setOverlay({ kind: 'settings', tab: 'AI & Integrations', focusLog: true }); clearToast(toast.id); }}>View log</button>}
            {toast.switchBack && <button className="btn sm" onClick={() => { void rpc({ type: 'SWITCH_SPACE', windowId: toast.switchBack!.windowId, targetSpaceId: toast.switchBack!.spaceId }).catch(() => undefined); clearToast(toast.id); }}><Icon name="undo" sm />Undo</button>}
            <button className="ib" aria-label="Dismiss" style={{ color: 'inherit' }} onClick={() => clearToast(toast.id)}><Icon name="x" sm /></button>
          </div>
        )}
      </div>
    </UiContext.Provider>
  );
}
