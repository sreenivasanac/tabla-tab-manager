import { createContext, useContext } from 'react';
import type { AiClassifyResult, Space, SpaceColor, SpaceKind } from '@tabla/shared-schema';
import { missingFor } from '../ai/router';
import { SPACE_COLORS } from '@tabla/shared-schema';
import { IS_MAC, formatShortcut, type ShortcutAction } from '../config/shortcuts';
import type { Anchor, MenuItem } from './kit';
import { getState, rpc } from './store';

export type Overlay =
  | null
  | { kind: 'palette'; mode: 'search' | 'commands' | 'switcher' }
  | { kind: 'quickmove'; chromeTabId?: number; title?: string }
  | { kind: 'prompt'; title: string; label: string; placeholder?: string; initial?: string; confirm: string; run: (value: string) => void }
  | { kind: 'confirm'; title: string; body: string; confirm: string; danger?: boolean; run: (libraryHlc: string) => Promise<unknown> }
  | { kind: 'history' }
  | { kind: 'settings'; tab?: string; focusLog?: boolean }
  | { kind: 'reorganize'; spaceId: string; mode: 'reorganize' | 'moves' }
  | { kind: 'share'; spaceId: string }
  | { kind: 'import' }
  | { kind: 'duplicates'; spaceId?: string }
  | { kind: 'shortcuts' };

export interface Ui {
  overlay: Overlay;
  open: (o: Overlay) => void;
  hint: (a: ShortcutAction) => string;
  menu: (anchor: Anchor, items: MenuItem[], label: string, opts?: { width?: number; align?: 'left' | 'right' }) => void;
  selected: Set<string>;
  setSelected: (s: Set<string>) => void;
  renaming: string | null;
  setRenaming: (spaceId: string | null) => void;
  /** An AI name being fetched, or fetched and waiting in the rename field. */
  suggestion: NameSuggestion | null;
  setSuggestion: (s: NameSuggestion | null) => void;
}
export interface NameSuggestion { spaceId: string; busy?: boolean; title?: string; provider?: string }
export const UiContext = createContext<Ui>(null as never);
export const useUiCtx = () => useContext(UiContext);

export const MOD = IS_MAC ? '⌘' : 'Ctrl+';
export const fmt = formatShortcut;
const KIND_LABEL: Record<SpaceKind, string> = { work: 'Work', knowledge: 'Knowledge' };
export const kindLabel = (k: SpaceKind) => KIND_LABEL[k];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

// Every request shows its own error toast, so call sites can fire and forget.
const go = (p: Promise<unknown>) => void p.catch(() => undefined);
export const act = {
  switchTo: (spaceId: string, openInNewWindow = false) => go(rpc({ type: 'SWITCH_SPACE', windowId: getState().windowId, targetSpaceId: spaceId, openInNewWindow })),
  closeSpace: (spaceId: string) => go(rpc({ type: 'CLOSE_SPACE', spaceId })),
  update: (spaceId: string, patch: { title?: string; color?: SpaceColor; spaceKind?: SpaceKind; groupId?: string | null }) => go(rpc({ type: 'UPDATE_SPACE', spaceId, patch })),
  undo: (batchId: string) => go(rpc({ type: 'UNDO_BATCH', batchId })),
  closeTabs: (spaceId: string, tabIds: string[]) => { if (tabIds.length) go(rpc({ type: 'CLOSE_TABS', spaceId, tabIds })); },
  moveTabs: (tabIds: string[], fromSpaceId: string, toSpaceId: string, copy = false) => go(rpc({ type: 'MOVE_TABS', tabIds, fromSpaceId, toSpaceId, copy })),
  reorderTabs: (spaceId: string, orderedIds: string[]) => go(rpc({ type: 'REORDER_TABS', spaceId, orderedIds })),
  openUrl: (url: string, background = false) => go(rpc({ type: 'OPEN_URL', url, windowId: getState().windowId, background })),
  settings: (patch: Record<string, unknown>) => go(rpc({ type: 'UPDATE_SETTINGS', patch } as never)),
  theme: (presetId: string) => go(rpc({ type: 'UPDATE_THEME', presetId })),
  createSpace: (title: string, opts: { openHere?: boolean; fromTabIds?: string[]; fromSpaceId?: string; groupId?: string | null } = {}) =>
    go(rpc({ type: 'CREATE_SPACE', title, groupId: opts.groupId, fromTabIds: opts.fromTabIds, fromSpaceId: opts.fromSpaceId, ...(opts.openHere ? { openInWindowId: getState().windowId } : {}) })),
};

// ---- dragging tabs ----

/** What a drag from the Tabs card carries: saved tab ids and the Space they are in. */
export interface TabDrag { spaceId: string; tabIds: string[] }
export const TAB_DRAG_TYPE = 'application/x-tabla-tabs';
// A drop target may only read the payload on drop, but has to decide earlier whether to accept
// the drag. The drag always starts and ends in this page, so the payload is kept here meanwhile.
let tabDrag: TabDrag | null = null;
export const beginTabDrag = (e: React.DragEvent, drag: TabDrag) => { tabDrag = drag; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData(TAB_DRAG_TYPE, JSON.stringify(drag)); };
export const endTabDrag = () => { tabDrag = null; };
/** The tabs being dragged, if this drag event is one of ours. */
export const currentTabDrag = (e: React.DragEvent): TabDrag | null => (e.dataTransfer.types.includes(TAB_DRAG_TYPE) ? tabDrag : null);

/**
 * The AI entries of the Space menu. Each is enabled only when a provider that can do it is there;
 * otherwise its hint says what is missing. An unnamed window gets Suggest name only.
 */
function aiMenuItems(space: Space, ui: Ui): MenuItem[] {
  const ai = getState().runtime?.ai;
  if (!ai || space.state !== 0) return [];
  const available = ai.providers;
  const off = (action: 'suggestName' | 'reorganize' | 'classify' | 'moves') => (ai.can[action] ? {} : { disabled: true, hint: missingFor(action, available).replace(/^[A-Za-z ]+ needs /, 'Needs ') });
  const name: MenuItem = { icon: 'sparkles', label: 'Suggest name', ...off('suggestName'), onSelect: () => void suggestName(space.id, ui) };
  // An unnamed window can be named, but is never classified, mirrored or reorganized.
  if (space.isTemporary) return ['sep', name];
  return [
    'sep',
    name,
    { icon: 'arrow', label: 'Find misplaced tabs…', ...off('moves'), onSelect: () => ui.open({ kind: 'reorganize', spaceId: space.id, mode: 'moves' }) },
    { icon: 'layers', label: 'Reorganize tabs…', ...off('reorganize'), onSelect: () => ui.open({ kind: 'reorganize', spaceId: space.id, mode: 'reorganize' }) },
    { icon: 'library', label: 'Classify as Work / Knowledge', ...off('classify'), onSelect: () => void rpc<AiClassifyResult>({ type: 'AI_CLASSIFY_SPACE', spaceId: space.id }).catch(() => undefined) },
  ];
}

/** Asks for a name and opens the inline rename with it filled in: the person presses Enter to keep it. */
export async function suggestName(spaceId: string, ui: Pick<Ui, 'setRenaming' | 'setSuggestion'>): Promise<void> {
  ui.setSuggestion({ spaceId, busy: true });
  try {
    const res = await rpc<{ title: string; provider: string }>({ type: 'AI_SUGGEST_NAME', spaceId });
    ui.setSuggestion({ spaceId, title: res.title, provider: res.provider });
    ui.setRenaming(spaceId);
  } catch { ui.setSuggestion(null); }
}

/** The Space menu, used from the header ⋮ and from sidebar rows. Order follows Workona's menu. */
export function spaceMenuItems(space: Space, ui: Ui, opts: { isCurrent: boolean; isOpen: boolean }): MenuItem[] {
  const s = getState();
  const groups = [...s.groups.values()].filter((g) => g.state === 0).sort((a, b) => a.order - b.order);
  const kinds: SpaceKind[] = ['work', 'knowledge'];
  const confirmState = (verb: string, body: string, type: 'DELETE_SPACE' | 'ARCHIVE_SPACE', archived = true) => ui.open({
    kind: 'confirm', title: `${verb} “${space.title}”?`, body, confirm: verb, danger: type === 'DELETE_SPACE',
    run: (expectedLibraryHlc) => rpc(type === 'DELETE_SPACE' ? { type, spaceId: space.id, expectedLibraryHlc } : { type, spaceId: space.id, archived, expectedLibraryHlc }, { quiet: true }),
  });
  return [
    { icon: 'ext', label: 'Open in new window', hint: `${MOD} Click`, onSelect: () => act.switchTo(space.id, true) },
    ...(opts.isCurrent ? [{ icon: 'history' as const, label: 'Restore previous tabs…', hint: ui.hint('history'), onSelect: () => ui.open({ kind: 'history' }) }] : []),
    'sep',
    { icon: 'pencil', label: 'Rename', hint: 'Double-click', onSelect: () => ui.setRenaming(space.id) },
    { icon: 'briefcase', label: `Space type: ${kindLabel(space.spaceKind)}`, submenu: kinds.map((k) => ({ icon: k === 'work' ? 'briefcase' as const : 'library' as const, label: kindLabel(k), checked: space.spaceKind === k, onSelect: () => act.update(space.id, { spaceKind: k }) })) },
    { icon: 'palette', label: 'Change color', submenu: SPACE_COLORS.map((c) => ({ dot: c, label: cap(c), checked: space.color === c, onSelect: () => act.update(space.id, { color: c }) })) },
    { icon: 'layers', label: 'Move to section', submenu: [
      { label: 'No section', checked: space.groupId === null, onSelect: () => act.update(space.id, { groupId: null }) },
      ...groups.map((g) => ({ label: g.title, checked: space.groupId === g.id, onSelect: () => act.update(space.id, { groupId: g.id }) })),
      'sep' as const,
      { icon: 'plus' as const, label: 'New section…', onSelect: () => ui.open({ kind: 'prompt', title: 'New section', label: 'Section name', confirm: 'Create', run: async (title) => { const r = await rpc<{ groupId: string }>({ type: 'CREATE_GROUP', title }); act.update(space.id, { groupId: r.groupId }); } }) },
    ] },
    { icon: 'dup', label: 'Duplicate', onSelect: () => void rpc({ type: 'DUPLICATE_SPACE', spaceId: space.id }).catch(() => undefined) },
    // Sharing lives here only: there is no Share button in the Space header. An unnamed window is named first.
    ...(space.state === 0 && !space.isTemporary ? [{ icon: 'link' as const, label: 'Share space…', onSelect: () => ui.open({ kind: 'share', spaceId: space.id }) }] : []),
    ...aiMenuItems(space, ui),
    'sep',
    ...(opts.isOpen ? [{ icon: 'x' as const, label: 'Close space', hint: ui.hint('close-space'), onSelect: () => act.closeSpace(space.id) }] : []),
    space.state === 1
      ? { icon: 'archive', label: 'Unarchive', onSelect: () => void rpc({ type: 'ARCHIVE_SPACE', spaceId: space.id, archived: false }).catch(() => undefined) }
      : { icon: 'archive', label: 'Archive', onSelect: () => confirmState('Archive', 'Its tabs stay saved. You can find it again under Spaces → Archive.', 'ARCHIVE_SPACE') },
    { icon: 'trash', label: 'Delete', danger: true, onSelect: () => confirmState('Delete', 'This removes the space and its saved tabs. You can undo this for 7 days from History → Recent actions.', 'DELETE_SPACE') },
  ];
}
