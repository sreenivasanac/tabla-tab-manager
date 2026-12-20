import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { BUILT_IN_THEMES, SHARE_FILE_SUFFIX, THEME_FONTS, themeSpaceColors, type ShortcutBinding, type ThemeMode, type ThemeRole, type ThemeV1 } from '@tabla/shared-schema';
import { DEFAULT_SHORTCUTS, SHORTCUT_LABELS, bindingsWith, conflictOf, formatShortcut, fromEvent, isModifierOnly, type ShortcutAction } from '../config/shortcuts';
import { act, useUiCtx } from './context';
import { Icon, Modal, Seg, Toggle, downloadText, pickTextFile, relativeTime } from './kit';
import type { IconName } from './icon-paths';
import { RpcFailure, rpc, showToast, useUi } from './store';
import { AiIntegrations } from './phase2/Integrations';
import { SyncSettings } from './phase3/SyncSettings';
import { ImportShareButton } from './phase3/views';
import { activeTheme, resolveMode } from './theme';

const TABS: Array<[IconName, string]> = [['window', 'General'], ['palette', 'Appearance'], ['layers', 'Tabs'], ['keyboard', 'Shortcuts'], ['download', 'Backups and import'], ['plug', 'AI & Integrations'], ['refresh', 'Sync & Sharing']];
const ROLES: Array<[string, ThemeRole]> = [['Sidebar', 'sidebar'], ['Canvas', 'canvas'], ['Surface', 'surface'], ['Text', 'text'], ['Muted text', 'textMuted'], ['Border', 'border'], ['Accent', 'accent']];
const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

function Line({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return <div className="line"><div className="tx">{title}{note && <span>{note}</span>}</div>{children}</div>;
}

function ThemeMini({ theme, mode }: { theme: ThemeV1; mode: ThemeMode }) {
  const c = theme.variants[mode];
  const bar = (color: string, width: string, extra: CSSProperties = {}) => <span style={{ background: color, width, ...extra }} />;
  return (
    <div className="mini" style={{ background: c.canvas }} aria-hidden="true">
      <div className="ms" style={{ background: c.sidebar }}>{bar(c.textMuted, '70%')}{bar(c.text, '85%')}{bar(c.textMuted, '60%')}{bar(c.textMuted, '75%')}</div>
      <div className="mm"><div className="bar" style={{ background: themeSpaceColors(theme, mode).green }} />{bar(c.text, '50%', { height: 6, borderRadius: 3 })}
        <div className="cd" style={{ background: c.surface }}>{bar(c.text, '80%')}{bar(c.textMuted, '65%')}{bar(c.accent, '40%')}</div></div>
    </div>
  );
}

function Appearance() {
  const rt = useUi((x) => x.runtime)!;
  const theme = activeTheme(rt.themeConfig);
  const mode = resolveMode(rt.settings.appearance);
  const [error, setError] = useState<string | null>(null);
  const custom = (patch: (t: ThemeV1) => ThemeV1) => {
    const base: ThemeV1 = structuredClone(theme);
    const next = patch({ ...base, id: 'custom', name: base.id === 'custom' ? base.name : `${base.name} (custom)` });
    void rpc({ type: 'UPDATE_THEME', customTheme: next }).catch(() => undefined);
  };
  const importTheme = async () => {
    setError(null);
    let text: string | null;
    try { text = await pickTextFile(); } catch (err) { setError(`Could not read that file: ${(err as Error).message}`); return; }
    if (text === null) return;
    try { await rpc({ type: 'UPDATE_THEME', customTheme: JSON.parse(text) }, { quiet: true }); showToast({ message: 'Theme applied' }); }
    catch (err) { setError(err instanceof RpcFailure && err.code === 'SCHEMA_VERSION' ? err.message : 'That file is not a theme Tabla can read. It needs the eight base colours for Dark and Light (or one flat "colors" list), each as #rrggbb or oklch(). Nothing was changed.'); }
  };
  return (
    <>
      <h3>Appearance</h3>
      <Seg label="Appearance" value={rt.settings.appearance} onChange={(v) => act.settings({ appearance: v })} options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'System' }]} className="seg" />
      <div className="tcards" role="radiogroup" aria-label="Theme">
        {BUILT_IN_THEMES.map((t) => (
          <button key={t.id} role="radio" aria-checked={t.id === theme.id} className={`tcard ${t.id === theme.id ? 'on' : ''}`} data-theme={t.id} onClick={() => act.theme(t.id)}>
            <ThemeMini theme={t} mode={mode} /><div className="nm">{t.name}{t.id === theme.id && <Icon name="check" sm />}</div>
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
        <div className="fld" style={{ flex: 1, minWidth: 150 }}><label htmlFor="font">Font</label><div className="inp"><select id="font" value={theme.fontFamily} onChange={(e) => custom((t) => ({ ...t, fontFamily: e.target.value as ThemeV1['fontFamily'] }))}>{THEME_FONTS.map((f) => <option key={f}>{f}</option>)}</select></div></div>
        <div className="fld" style={{ flex: 1, minWidth: 150 }}><label>Size</label><Seg label="Font size" value={theme.fontSizePx} onChange={(v) => custom((t) => ({ ...t, fontSizePx: v }))} options={[13, 14, 15].map((n) => ({ value: n, label: String(n) }))} /></div>
        <div className="fld" style={{ flex: 1, minWidth: 150 }}><label>Density</label><Seg label="Density" value={theme.density} onChange={(v) => custom((t) => ({ ...t, density: v }))} options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} /></div>
      </div>
      <div className="fld"><label>Colors ({mode})</label>
        <div className="swatches">
          {ROLES.map(([label, role]) => {
            const value = theme.variants[mode][role];
            return <label key={role} className="swt"><i style={{ '--v': value } as CSSProperties} />{label}<input type="color" aria-label={`${label} colour`} value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#888888'} onChange={(e) => custom((t) => {
              // A new accent needs a new ink on top of it: drop the old one and let contrast pick.
              const { accentInk, ...rest } = t.variants[mode];
              return { ...t, variants: { ...t.variants, [mode]: { ...(role === 'accent' ? rest : { ...rest, ...(accentInk ? { accentInk } : {}) }), [role]: e.target.value.toUpperCase() } } };
            })} /></label>;
          })}
        </div>
        <span className="hint">Changing a colour, the font, size or density saves a custom theme. Dark and Light keep separate colours.</span>
      </div>
      {error && <p className="err-text" role="alert">{error}</p>}
      <div style={{ display: 'flex', gap: 8, marginTop: 'auto', flexWrap: 'wrap' }}>
        <button className="btn" onClick={() => void importTheme()}><Icon name="upload" sm />Import theme JSON</button>
        <button className="btn" onClick={() => downloadText(`tabla-theme-${theme.id}.json`, JSON.stringify(theme, null, 2))}><Icon name="download" sm />Export theme JSON</button>
        <span style={{ flex: 1 }} /><button className="btn ghost" onClick={() => act.theme(BUILT_IN_THEMES[0]!.id)}>Reset to Workona Slate</button>
      </div>
    </>
  );
}

function Shortcuts() {
  const custom = useUi((x) => x.runtime?.settings.shortcuts) ?? {};
  const bindings = bindingsWith(custom);
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const save = (next: Record<string, ShortcutBinding>) => act.settings({ shortcuts: next });
  // While recording, the next non-modifier key press becomes the binding (matched by event.code).
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { setRecording(null); return; }
      if (isModifierOnly(e.code)) return;
      const b = fromEvent(e);
      const clash = conflictOf(recording, b, bindings);
      if (clash) { setConflict(`${formatShortcut(b)} is already used by “${SHORTCUT_LABELS[clash]}”. Pick another key.`); return; }
      setConflict(null);
      save({ ...custom, [recording]: b });
      setRecording(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  return (
    <>
      <h3>Shortcuts</h3>
      <p className="hint">These work while Tabla is in front. Click a shortcut, then press the new keys. Esc cancels.</p>
      {conflict && <p className="err-text" role="alert">{conflict}</p>}
      <div>
        {(Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]).map((a) => (
          <div key={a} className="line" style={{ padding: '7px 0' }}>
            <div className="tx">{SHORTCUT_LABELS[a]}</div>
            <button className={`btn sm shortcut-cap ${recording === a ? 'rec' : ''}`} aria-label={`Shortcut for ${SHORTCUT_LABELS[a]}: ${formatShortcut(bindings[a])}`} onClick={() => { setConflict(null); setRecording(recording === a ? null : a); }}>
              <span className="kbd" style={{ color: 'inherit' }}>{recording === a ? 'Press keys…' : formatShortcut(bindings[a])}</span>
            </button>
            {custom[a] ? <button className="ib" aria-label={`Reset ${SHORTCUT_LABELS[a]}`} title="Reset" onClick={() => { const { [a]: _drop, ...rest } = custom; save(rest); }}><Icon name="undo" sm /></button> : <span style={{ width: 28 }} />}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn" onClick={() => { setConflict(null); save({}); }}>Reset all</button>
        <button className="btn" onClick={() => act.openUrl('chrome://extensions/shortcuts')}>Browser-wide shortcuts…</button>
      </div>
      <p className="hint">Search, Switch space, New space and Move current tab are also browser shortcuts, so they work from any page. Change those on the browser's own shortcuts page.</p>
    </>
  );
}

type DirHandle = { name: string; getFileHandle(name: string, o: { create: boolean }): Promise<{ createWritable(): Promise<{ write(d: string): Promise<void>; close(): Promise<void> }> }> };

function Backups() {
  const rt = useUi((x) => x.runtime)!;
  const ui = useUiCtx();
  const [label, setLabel] = useState(rt.profileLabel);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backup = rt.backup;
  const folder = `Tabla/${rt.profileLabel.trim().replace(/[^A-Za-z0-9._-]+/g, '-') || 'Chromium'}-${rt.deviceId8}`;
  const shownPath = backup.path ?? `Downloads/${folder}`;
  /**
   * A one-off export into a folder the person picks now. The folder is asked for each time and is
   * not remembered: nothing but the service worker ever writes to Tabla's database.
   */
  const exportToFolder = async () => {
    setError(null);
    const picker = (window as unknown as { showDirectoryPicker?: (o: { mode: string }) => Promise<DirHandle> }).showDirectoryPicker;
    if (!picker) return setError('This browser cannot pick a folder here. Use Back up now: it writes to Downloads.');
    try {
      const dir = await picker({ mode: 'readwrite' });
      // The file is named after this profile, so two profiles exported to one folder never overwrite
      // each other, and it is the same validated content as the Downloads backup.
      const { json, fileName } = await rpc<{ json: string; fileName: string }>({ type: 'EXPORT_BACKUP', download: false, includeHistory: history }, { quiet: true });
      const file = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
      await file.write(json);
      await file.close();
      showToast({ message: `Exported to ${dir.name}/${fileName}` });
    } catch (err) { if ((err as Error).name !== 'AbortError') setError(`The export did not finish: ${(err as Error).message}`); }
  };
  const restore = async () => {
    setError(null);
    let text: string | null;
    try { text = await pickTextFile(); } catch (err) { setError(`Could not read that file: ${(err as Error).message}`); return; }
    if (text === null) return;
    ui.open({ kind: 'confirm', title: 'Restore from this backup?', body: 'The backup is merged into what you have now: newer edits here are kept, and anything missing comes back. You can undo it for 7 days.', confirm: 'Restore',
      run: (expectedLibraryHlc) => rpc({ type: 'RESTORE_BACKUP', rawJson: text, expectedLibraryHlc }, { quiet: true }).catch((err) => { if (err instanceof RpcFailure && err.code === 'STALE') throw err; showToast({ message: (err as Error).message, error: true }); }) });
  };
  // A share file downloaded from a share page (when Tabla was not installed in that browser). It
  // goes through the same check as the page's own Import button, and always becomes a new space.
  const importShare = async () => {
    setError(null);
    let text: string | null;
    try { text = await pickTextFile(`${SHARE_FILE_SUFFIX},application/json,.json`); } catch (err) { setError(`Could not read that file: ${(err as Error).message}`); return; }
    if (text === null) return;
    let bundle: unknown;
    try { bundle = JSON.parse(text); } catch { setError('That file is not a Tabla share. Use the .tabla-share.json file downloaded from a share link. Nothing was changed.'); return; }
    try { await rpc({ type: 'IMPORT_SHARE', bundle }, { quiet: true }); } catch (err) { setError(`${(err as Error).message} Nothing was changed.`); }
  };
  return (
    <>
      <h3>Backups and import</h3>
      <Line title="Hourly backup" note="Writes latest.json and one dated file a day (14 kept)"><Toggle on={rt.settings.backupEnabled} onChange={(v) => act.settings({ backupEnabled: v })} label="Hourly backup" /></Line>
      <div className="fld"><label htmlFor="plabel">Profile label</label>
        <div className="inp"><input id="plabel" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} onBlur={() => { if (label.trim() && label.trim() !== rt.profileLabel) act.settings({ profileLabel: label.trim() }); }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></div>
        <span className="hint">Names this browser profile's backup folder. Renaming starts a new folder; the old one stays.</span>
      </div>
      <div className="fld"><label>Backup folder</label><div className="inp ro" style={{ overflow: 'hidden' }}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{shownPath}/</span></div>
        <span className="hint num">{backup.state === 'interrupted' ? 'Backup paused: Chrome did not finish the last file. ' : ''}{backup.lastAt ? `Last backup ${relativeTime(backup.lastAt)} · ${Math.round((backup.bytes ?? 0) / 1024).toLocaleString()} KB` : 'No backup written yet'}{rt.storage ? ` · ${mb(rt.storage.usageBytes)} stored in this browser${rt.storage.persisted ? ' (protected from automatic clearing)' : ''}` : ''}</span>
        {backup.priorFolders.length > 0 && <span className="hint">Earlier folders, still on disk: {backup.priorFolders.map((f) => `Downloads/${f}/`).join(', ')}</span>}
      </div>
      <Line title="Include snapshot history in a folder export" note="Makes the file larger. The hourly backup never includes it."><Toggle on={history} onChange={setHistory} label="Include snapshot history in a folder export" /></Line>
      {error && <p className="err-text" role="alert">{error}</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={() => void rpc({ type: 'EXPORT_BACKUP' }).catch(() => undefined)}><Icon name="download" sm />Back up now</button>
        <button className="btn" onClick={() => void exportToFolder()}>Export backup to folder…</button>
        <button className="btn" onClick={() => void restore()}><Icon name="upload" sm />Restore from a Tabla backup…</button>
        <button className="btn" onClick={() => ui.open({ kind: 'import' })}>Import from Workona…</button>
        <ImportShareButton onClick={() => void importShare()} />
      </div>
      <span className="hint">Import shared Space… reads a .tabla-share.json downloaded from a share link and adds it as a new space.</span>
      <div className="note"><strong>Uninstalling keeps your backups.</strong> Tabla never deletes {shownPath}/. With the Mac app running, a second copy is written hourly to ~/Library/Application Support/Tabla/backups/.</div>
    </>
  );
}

/**
 * A numeric setting. While focused it keeps what the user types (an update from another window
 * never replaces it); otherwise it shows the stored value. On blur the text is clamped to
 * [min, max], shown as saved, and committed if it differs. Until the stored value catches up
 * (or the save fails) the committed value is shown, so refocusing never picks up the old one.
 */
function NumberSetting({ label, value, min, max, onCommit }: { label: string; value: number; min: number; max: number; onCommit: (v: number) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  useEffect(() => { setPending(null); }, [value]);
  const shown = pending ?? value;
  return (
    <div className="inp" style={{ width: 90 }}>
      <input
        type="number" aria-label={label} min={min} max={max}
        value={draft ?? String(shown)}
        onFocus={() => setDraft(String(shown))}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const raw = (draft ?? '').trim();
          const n = raw === '' ? NaN : Number(raw);
          const v = Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : shown)));
          setDraft(null);
          if (v === shown) return;
          setPending(v);
          onCommit(v).catch(() => setPending(null));
        }}
      />
    </div>
  );
}

export function Settings({ initialTab, focusLog, request }: { initialTab?: string; focusLog?: boolean; request?: unknown }) {
  const rt = useUi((x) => x.runtime);
  const ui = useUiCtx();
  const [tab, setTab] = useState(initialTab ?? 'General');
  // Settings can be asked for a section while it is already open (a link from one section to another), including the same section name again.
  useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab, request]);
  // At phone width the section tabs are one row that scrolls sideways: the open one is kept in view.
  const nav = useRef<HTMLElement>(null);
  // Done when the section changes and whenever the row's width does (the window was narrowed).
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const show = () => el.querySelector('a.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    show();
    // A section opened from a link inside another one (not by its own tab): the control that was
    // pressed is gone with its section, so the focus goes to the tab of the section now shown.
    if (document.activeElement === document.body) el.querySelector<HTMLElement>('a.on')?.focus();
    const watch = new ResizeObserver(show);
    watch.observe(el);
    return () => watch.disconnect();
  }, [tab, !!rt]);
  if (!rt) return null;
  const st = rt.settings;
  const vaultSpaces = Object.keys(rt.vault.spaces).length;
  const vaultTabs = Object.values(rt.vault.spaces).reduce((n, v) => n + v.tabCount, 0);
  const num = (key: 'vaultMaxLiveSpaces' | 'vaultMaxLiveTabs' | 'lazyThreshold', min: number, max: number) => (
    <NumberSetting label={key} value={st[key]} min={min} max={max} onCommit={(v) => rpc({ type: 'UPDATE_SETTINGS', patch: { [key]: v } } as never)} />
  );
  return (
    <Modal label="Settings" onClose={() => ui.open(null)}>
      <nav className="mnav" aria-label="Settings sections" ref={nav}>
        <h2>Settings</h2>
        {TABS.map(([icon, l]) => <a key={l} href="#" role="tab" aria-selected={l === tab} className={l === tab ? 'on' : ''} onClick={(e) => { e.preventDefault(); setTab(l); }}><Icon name={icon} />{l}</a>)}
      </nav>
      <div className="mbody" style={{ position: 'relative' }}>
        <button className="ib" aria-label="Close settings" style={{ position: 'absolute', right: 14, top: 14 }} onClick={() => ui.open(null)}><Icon name="x" /></button>
        {tab === 'General' && (
          <>
            <h3>General</h3>
            <div className="fld"><label>Where Tabla lives</label>
              <Seg label="Host" value={st.hostMode} onChange={(v) => act.settings({ hostMode: v })} options={[{ value: 'homeTab', label: 'Pinned Home Tab' }, { value: 'sidePanel', label: 'Side Panel' }]} />
              <span className="hint">{st.hostMode === 'homeTab' ? 'A pinned Tabla tab sits at the far left of every tracked window.' : 'Tabla opens in the browser side panel from the toolbar button or a shortcut. Home Tabs are removed.'}</span>
            </div>
            <div className="fld"><label>When you switch spaces</label>
              <Seg label="Switch mode" value={st.switchMode} onChange={(v) => act.settings({ switchMode: v })} options={[{ value: 'vault', label: 'Keep tabs alive in a hidden window' }, { value: 'close', label: 'Close and reopen' }]} />
              <span className="hint">{st.switchMode === 'vault' ? 'The tabs you leave move to a minimized Vault window and come back as they were. Closing that window loses no saved tab or address; a form you were filling in or a page\'s live state does not survive it.' : 'The tabs you leave are closed and reopened from the saved copy later. Tabs playing audio stay, parked in a collapsed group.'}</span>
            </div>
            {st.switchMode === 'vault' && (
              <>
                <Line title="Spaces kept alive in the Vault" note={`${vaultSpaces} now. Beyond the limit, the least recently used one is closed (and stays saved).`}>{num('vaultMaxLiveSpaces', 0, 50)}</Line>
                <Line title="Tabs kept alive in the Vault" note={`${vaultTabs} now. Tabs playing audio are never closed for this.`}>{num('vaultMaxLiveTabs', 0, 2000)}</Line>
              </>
            )}
            <Line title="Show tab counts in the sidebar"><Toggle on={st.showTabCounts} onChange={(v) => act.settings({ showTabCounts: v })} label="Show tab counts in the sidebar" /></Line>
          </>
        )}
        {tab === 'Appearance' && <Appearance />}
        {tab === 'Tabs' && (
          <>
            <h3>Tabs</h3>
            <div className="fld"><label>Pinned tabs belong to</label>
              <Seg label="Pinned tabs" value={st.pinScope} onChange={(v) => act.settings({ pinScope: v })} options={[{ value: 'window', label: 'The window' }, { value: 'space', label: 'The space' }]} />
              <span className="hint">{st.pinScope === 'window' ? 'Pinned tabs stay put when you switch spaces in a window.' : 'Pinned tabs leave and return with their space.'}</span>
            </div>
            <Line title="Load a big space gradually" note="Spaces with more tabs than this open their active tab and 15 neighbours; the rest load when clicked.">{num('lazyThreshold', 1, 500)}</Line>
            <div className="note">Tabla does not suspend tabs. Tabs that Chrome's own Memory Saver unloaded show a pause mark.</div>
          </>
        )}
        {tab === 'Shortcuts' && <Shortcuts />}
        {tab === 'Backups and import' && <Backups />}
        {tab === 'AI & Integrations' && <AiIntegrations focusLog={focusLog} />}
        {tab === 'Sync & Sharing' && <SyncSettings />}
      </div>
    </Modal>
  );
}
