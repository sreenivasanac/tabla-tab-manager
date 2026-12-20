import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { domainOf } from '@tabla/shared-schema';
import { ICON_PATHS, type IconName } from './icon-paths';

// Small shared pieces: icons, favicons, menus, modals and form controls. Markup and class names
// follow the approved mockups (base.css).

export function Icon({ name, sm, className = '' }: { name: IconName; sm?: boolean; className?: string }) {
  return <svg className={`i ${sm ? 'sm' : ''} ${className}`} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: ICON_PATHS[name] }} />;
}

export const Kbd = ({ children, box }: { children: ReactNode; box?: boolean }) => <span className={`kbd ${box ? 'box' : ''}`}>{children}</span>;

const TILE_COLORS = ['#5E6AD2', '#1A73E8', '#24292F', '#B9432A', '#1A7433', '#0B7A75', '#B84A00', '#274D82', '#9A6A08', '#B31B6B'];
const hash = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };

/** Site icon through Chrome's own favicon cache; a lettered tile when there is none. Never a stored data: URL. */
export function Favicon({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  const domain = domainOf(url);
  if (url.startsWith('file:') || url.startsWith('chrome:')) return <span className="fav local"><Icon name={url.startsWith('file:') ? 'file' : 'globe'} sm /></span>;
  if (failed || !/^https?:/.test(url)) return <span className="fav" style={{ '--fv': TILE_COLORS[hash(domain) % TILE_COLORS.length] } as CSSProperties}>{(domain[0] ?? '?').toUpperCase()}</span>;
  return <img className="fav img" alt="" width={16} height={16} loading="lazy" src={`${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=32`} onError={() => setFailed(true)} />;
}

export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172_800) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
export const clockTime = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
export const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

/** Calls `onClose` on Escape or a press outside `ref`. */
export function useDismiss(ref: React.RefObject<HTMLElement | null>, onClose: () => void, active = true) {
  useEffect(() => {
    if (!active) return;
    const down = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); };
  }, [ref, onClose, active]);
}

export type MenuItem =
  | 'sep'
  | { head: string }
  | { custom: ReactNode }
  | { icon?: IconName; dot?: string; label: string; hint?: string; danger?: boolean; disabled?: boolean; checked?: boolean; onSelect?: () => void; submenu?: MenuItem[] };

export interface Anchor { left: number; top: number; right: number; bottom: number }
export const anchorOf = (el: Element): Anchor => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };

/** Positions a floating box under (or over) its anchor and keeps it inside the window. */
export function useFloating(anchor: Anchor, width: number, align: 'left' | 'right' = 'left', side: 'below' | 'beside' = 'below') {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ position: 'fixed', left: -9999, top: 0, width });
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = side === 'beside' ? anchor.right + 4 : align === 'right' ? anchor.right - width : anchor.left;
    let top = side === 'beside' ? anchor.top - 8 : anchor.bottom + 4;
    if (left + width > vw - 8) left = side === 'beside' ? Math.max(8, anchor.left - width - 4) : vw - width - 8;
    if (top + h > vh - 8) top = Math.max(8, side === 'beside' ? vh - h - 8 : anchor.top - h - 4);
    setPos({ position: 'fixed', left: Math.max(8, left), top, width });
  }, [anchor.left, anchor.top, anchor.right, anchor.bottom, width, align, side]);
  return { ref, pos };
}

export function Menu({ anchor, items, onClose, width = 250, align = 'left', label }: { anchor: Anchor; items: MenuItem[]; onClose: () => void; width?: number; align?: 'left' | 'right'; label: string }) {
  const [stack, setStack] = useState<MenuItem[][]>([items]);
  const [active, setActive] = useState(-1);
  const list = stack[stack.length - 1]!;
  const { ref, pos } = useFloating(anchor, width, align);
  const opener = useRef<Element | null>(document.activeElement);
  const close = () => { onClose(); (opener.current as HTMLElement | null)?.focus?.(); };
  useDismiss(ref, close);
  useEffect(() => { ref.current?.focus(); }, [ref, stack.length]);
  const selectable = list.map((it, i) => (typeof it === 'object' && 'label' in it && !it.disabled ? i : -1)).filter((i) => i >= 0);
  const run = (it: MenuItem) => {
    if (typeof it !== 'object' || !('label' in it) || it.disabled) return;
    if (it.submenu) { setStack([...stack, it.submenu]); setActive(-1); return; }
    onClose();
    // Focus goes back to what opened the menu before the item runs. Whatever the item then opens (a
    // dialog) takes that as the place to return focus to when it closes; left on the vanishing
    // menu, focus would end up on the page body.
    (opener.current as HTMLElement | null)?.focus?.();
    it.onSelect?.();
  };
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const at = selectable.indexOf(active);
      setActive(selectable[(at + (e.key === 'ArrowDown' ? 1 : -1) + selectable.length) % selectable.length] ?? -1);
    } else if (e.key === 'Home') setActive(selectable[0] ?? -1);
    else if (e.key === 'End') setActive(selectable.at(-1) ?? -1);
    else if (e.key === 'Enter' || e.key === ' ') {
      // A focused button (reached with Tab) activates itself, unless the arrow keys have since
      // highlighted another item: then the highlighted one runs.
      const focused = e.target !== ref.current ? (e.target as HTMLElement).getAttribute('data-i') : undefined;
      if (focused === null || (focused !== undefined && Number(focused) === active)) return;
      e.preventDefault();
      if (active >= 0) run(list[active]!);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const it = active >= 0 ? list[active] : undefined;
      if (it && typeof it === 'object' && 'submenu' in it && it.submenu) run(it); // opens a submenu, never runs an action
    }
    else if ((e.key === 'ArrowLeft' || e.key === 'Backspace') && stack.length > 1) setStack(stack.slice(0, -1));
  };
  return (
    <div ref={ref} className="menu" role="menu" aria-label={label} tabIndex={-1} style={pos} onKeyDown={onKey}>
      {stack.length > 1 && <button className="mi" role="menuitem" onClick={() => setStack(stack.slice(0, -1))}><Icon name="left" /><span className="lb">Back</span></button>}
      {list.map((it, i) => {
        if (it === 'sep') return <div key={i} className="msep" role="separator" />;
        if ('head' in it) return <div key={i} className="mhead">{it.head}</div>;
        if ('custom' in it) return <div key={i}>{it.custom}</div>;
        return (
          <button key={i} data-i={i} type="button" role="menuitem" disabled={it.disabled} className={`mi ${active === i ? 'on' : ''} ${it.danger ? 'danger' : ''} ${it.disabled ? 'dis' : ''}`} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => run(it)}>
            {it.dot ? <span className={`dot c-${it.dot}`} style={{ margin: '0 4px' }} /> : it.icon ? <Icon name={it.icon} /> : <span className="i" />}
            <span className="lb">{it.label}</span>
            {it.checked && <Icon name="check" sm />}
            {it.submenu ? <Kbd>›</Kbd> : it.hint ? <Kbd>{it.hint}</Kbd> : null}
          </button>
        );
      })}
    </div>
  );
}

/** Dialog shell: scrim, Escape to close, focus moved in and kept in while open, and returned after. */
export function Modal({ label, onClose, children, className = 'modal', style, scrim = true }: { label: string; onClose: () => void; children: ReactNode; className?: string; style?: CSSProperties; scrim?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () => [...(ref.current?.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])') ?? [])];
    (ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? focusables()[0] ?? ref.current)?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
      if (e.key !== 'Tab') return;
      const f = focusables();
      if (f.length === 0) return;
      const first = f[0]!;
      const last = f.at(-1)!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('keydown', key, true); opener?.focus?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <>
      {scrim && <div className="scrim" onClick={onClose} />}
      <div ref={ref} className={className} style={style} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>{children}</div>
    </>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange?: (on: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={`tg ${on ? '' : 'off'}`} style={disabled ? { opacity: 0.5 } : undefined} onClick={() => onChange?.(!on)} />;
}

export function Seg<T extends string | number>({ value, options, onChange, label, className = 'seg' }: { value: T; options: Array<{ value: T; label: ReactNode }>; onChange: (v: T) => void; label: string; className?: string }) {
  return (
    <div className={className} role="radiogroup" aria-label={label}>
      {options.map((o) => <button key={String(o.value)} type="button" role="radio" aria-checked={o.value === value} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>)}
    </div>
  );
}

export function Check({ on, onChange, label }: { on: boolean; onChange: (on: boolean, e: React.MouseEvent) => void; label: string }) {
  return <button type="button" role="checkbox" aria-checked={on} aria-label={label} className={`cb ${on ? 'on' : ''}`} onClick={(e) => { e.stopPropagation(); onChange(!on, e); }}>{on && <Icon name="check" />}</button>;
}

/** Single-line text input that commits on Enter (never while an IME is composing) and cancels on Escape. */
export function InlineEdit({ initial, placeholder, onCommit, onCancel, className = 'ed', label, saved = initial }: { initial: string; placeholder?: string; onCommit: (value: string) => void; onCancel: () => void; className?: string; label: string; /** What is saved now, when the field opens with something else (a suggestion): Enter keeps whatever differs from this. */ saved?: string }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (commit: boolean) => { if (done.current) return; done.current = true; if (commit && value.trim() && value.trim() !== saved) onCommit(value.trim()); else onCancel(); };
  return (
    <input
      className={className} aria-label={label} value={value} placeholder={placeholder} autoFocus spellCheck={false}
      onFocus={(e) => e.currentTarget.select()} onChange={(e) => setValue(e.target.value)}
      // Losing focus because the whole window went to the background is not "done typing".
      onBlur={() => { if (document.hasFocus()) finish(true); }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
    />
  );
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/** Opens a file picker and resolves with the chosen file's text, or null if cancelled. Rejects if reading fails. */
export function pickTextFile(accept = 'application/json,.json'): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) resolve(null);
      else void file.text().then(resolve, reject);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
