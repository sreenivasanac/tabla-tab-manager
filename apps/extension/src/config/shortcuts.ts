import type { ShortcutBinding } from '@tabla/shared-schema';

// In-app shortcuts. They are matched on event.code plus modifier flags, never event.key, because on
// macOS Option changes the key ("⌥W" reports key "∑"). The same four defaults are also registered
// as browser commands in the manifest, so they work when Tabla's page is not focused.

export type ShortcutAction = 'search' | 'palette' | 'switcher' | 'new-space' | 'quick-move' | 'close-space' | 'history' | 'copy-links' | 'settings' | 'shortcuts' | 'select-all';

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const b = (code: string, mods: Partial<Omit<ShortcutBinding, 'code'>> = {}): ShortcutBinding => ({ code, alt: false, ctrl: false, meta: false, shift: false, ...mods });
/** ⌘ on macOS, Ctrl elsewhere. */
const cmd = (code: string, extra: Partial<Omit<ShortcutBinding, 'code'>> = {}) => b(code, { ...(IS_MAC ? { meta: true } : { ctrl: true }), ...extra });

export const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
  search: 'Search tabs and spaces', palette: 'Command palette', switcher: 'Switch space', 'new-space': 'New space', 'quick-move': 'Move current tab to a space',
  'close-space': 'Close space', history: 'Restore previous tabs', 'copy-links': 'Copy all links', settings: 'Settings', shortcuts: 'Keyboard shortcuts', 'select-all': 'Select all tabs',
};

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, ShortcutBinding> = {
  search: b('KeyS', { alt: true }), palette: cmd('KeyK'), switcher: b('KeyA', { alt: true }), 'new-space': b('KeyN', { alt: true }),
  'quick-move': b(IS_MAC ? 'KeyD' : 'KeyT', { alt: true }), 'close-space': b('KeyW', { alt: true }), history: b('KeyH', { alt: true }),
  'copy-links': b('KeyC', { alt: true, shift: true }), settings: cmd('Comma'), shortcuts: b('Slash', { shift: true }), 'select-all': cmd('KeyA'),
};

export const bindingsWith = (custom: Record<string, ShortcutBinding> = {}): Record<ShortcutAction, ShortcutBinding> => ({ ...DEFAULT_SHORTCUTS, ...(custom as Partial<Record<ShortcutAction, ShortcutBinding>>) });

type KeyLike = Pick<KeyboardEvent, 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>;
export const matches = (e: KeyLike, s: ShortcutBinding) => e.code === s.code && e.altKey === s.alt && e.ctrlKey === s.ctrl && e.metaKey === s.meta && e.shiftKey === s.shift;
export const fromEvent = (e: KeyLike): ShortcutBinding => ({ code: e.code, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
export const sameBinding = (a: ShortcutBinding, c: ShortcutBinding) => a.code === c.code && a.alt === c.alt && a.ctrl === c.ctrl && a.meta === c.meta && a.shift === c.shift;
export const isModifierOnly = (code: string) => /^(Alt|Control|Meta|Shift|OS)(Left|Right)?$/.test(code);

/** The action a key event triggers, or undefined. */
export function actionFor(e: KeyLike, bindings: Record<ShortcutAction, ShortcutBinding>): ShortcutAction | undefined {
  return (Object.keys(bindings) as ShortcutAction[]).find((a) => matches(e, bindings[a]));
}

/** Which other action already uses this binding, if any. */
export function conflictOf(action: ShortcutAction, binding: ShortcutBinding, bindings: Record<ShortcutAction, ShortcutBinding>): ShortcutAction | undefined {
  return (Object.keys(bindings) as ShortcutAction[]).find((a) => a !== action && sameBinding(bindings[a], binding));
}

const KEY_NAMES: Record<string, string> = { Comma: ',', Slash: '/', Period: '.', Backspace: '⌫', Enter: '↵', Escape: 'Esc', Space: 'Space', ArrowUp: '↑', ArrowDown: '↓', Minus: '-', Equal: '=' };
/** "⌥S" on macOS, "Alt+S" elsewhere. */
export function formatShortcut(s: ShortcutBinding, mac = IS_MAC): string {
  const key = KEY_NAMES[s.code] ?? s.code.replace(/^Key|^Digit/, '');
  if (s.code === 'Slash' && s.shift && !s.alt && !s.ctrl && !s.meta) return '?';
  const mods = mac ? `${s.ctrl ? '⌃' : ''}${s.alt ? '⌥' : ''}${s.shift ? '⇧' : ''}${s.meta ? '⌘' : ''}` : `${s.ctrl ? 'Ctrl+' : ''}${s.alt ? 'Alt+' : ''}${s.shift ? 'Shift+' : ''}${s.meta ? 'Win+' : ''}`;
  return `${mods}${key}`;
}
