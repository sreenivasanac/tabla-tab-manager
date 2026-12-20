import { useEffect, useRef, useState, type ReactNode } from 'react';
import { E2E_PASSPHRASE_MIN, SHARE_PASSCODE_MIN, type DriveSyncState, type DriveSyncView, type ServerSyncView, type SyncBackendState } from '@tabla/shared-schema';
import { Icon, Modal, Seg, Toggle, plural, relativeTime } from '../kit';
import { StatusPill } from '../phase2/views';

// Phase 3 views (sync backends, end-to-end encryption, share links), kept free of the store like
// phase2/views.tsx: each draws what it is given. The live containers (SyncSettings, ShareModal)
// pass runtime state and handlers; the dev-only states page passes fixtures and no handlers.
// A view owns only what is typed into it. Each handler is called straight from the click, so a
// container can ask the browser for a site permission before anything is awaited.

type Tone = 'ok' | 'err' | 'off' | 'busy' | 'warn';

type ServerState = SyncBackendState;
type DriveState = DriveSyncState;
export type { DriveSyncView, ServerSyncView };
export interface MacFolderView { mode: 'off' | 'icloud' | 'folder'; path?: string; lastSyncedAt?: number; companionRunning: boolean }
/** `setup`: the person switched encryption on here and is choosing a passphrase; nothing is on yet. */
export type E2eState = 'off' | 'setup' | 'on' | 'migrating' | 'locked';
export interface E2eView { state: E2eState; migration?: { done: number; total: number }; /** While migrating: encrypting (true) or sending again readable (false). */ encrypting?: boolean; recoveryKey?: string; error?: string; busy?: boolean }
export interface ShareRow { id: string; title: string; color: string; /** null: not known here (the link was made in another profile). */ tabCount: number | null; createdAt: number; expiresAt: number | null; passcode: boolean }

/** What the person can do on the page. Left out (the states page), the controls are drawn but do nothing. */
export interface SyncHandlers {
  saveServer(url: string, token: string): void;
  disconnectServer(): void;
  syncNow(backend: 'server' | 'gdrive'): void;
  retryBlocked(backend: 'server' | 'gdrive'): void;
  connectDrive(clientId: string): void;
  disconnectDrive(): void;
  copy(text: string, what: string): void;
  openFolderSettings(): void;
  toggleE2e(on: boolean): void;
  /** Both passphrase fields agree and are long enough: the recovery key for it can be shown. */
  preparePassphrase(passphrase: string | null): void;
  confirmE2e(): void;
  cancelE2e(): void;
  downloadRecoveryKey(): void;
  unlock(secret: string): void;
  revoke(share: ShareRow): void;
}

export interface SyncSettingsProps {
  server: ServerSyncView; drive: DriveSyncView; folder: MacFolderView; e2e: E2eView; shares: ShareRow[] | null;
  /** Incremented after credentials are saved, so a replacement token draft clears only on save and not on background sync. */
  serverSavedSeq?: number;
  error?: string;
  now?: number;
  on?: Partial<SyncHandlers>;
}

const SERVER_STATUS: Record<ServerState, [string, Tone]> = {
  unset: ['Not set up', 'off'], testing: ['Testing connection…', 'busy'], connected: ['Connected', 'ok'], syncing: ['Syncing…', 'busy'], offline: ['Offline', 'warn'],
  unauthorized: ['Token rejected', 'err'], tooLarge: ['Payload too large', 'err'], locked: ['Locked', 'warn'], permissionRemoved: ['Permission removed', 'err'],
};
const DRIVE_STATUS: Record<DriveState, [string, Tone]> = { unset: ['Not set up', 'off'], connecting: ['Waiting for Google…', 'busy'], connected: ['Connected', 'ok'], syncing: ['Syncing…', 'busy'], signInAgain: ['Sign in again', 'err'], offline: ['Offline', 'warn'], locked: ['Locked', 'warn'], permissionRemoved: ['Permission removed', 'err'] };
const E2E_STATUS: Record<E2eState, [string, Tone]> = { off: ['Off', 'off'], setup: ['Not on yet', 'off'], on: ['On', 'ok'], migrating: ['Encrypting…', 'busy'], locked: ['Locked', 'warn'] };

/**
 * For a button whose work is under way (or cannot run right now for a reason shown beside it). It
 * is marked aria-disabled and ignores presses, but is not `disabled`: a disabled button drops the
 * keyboard focus to the page, and the person would have to find their place again.
 */
const held = (on: boolean, run?: () => void) => ({ 'aria-disabled': on || undefined, onClick: () => { if (!on) run?.(); } });

const ErrText = ({ children }: { children: ReactNode }) => <p className="err-text" role="alert" style={{ display: 'flex', gap: 6 }}><Icon name="alert" sm />{children}</p>;
const WarnText = ({ children }: { children: ReactNode }) => <p className="warn-text" role="status"><Icon name="info" sm />{children}</p>;
/** "Last synced 2 min ago", "Last synced yesterday", "Last synced Dec 18". */
const synced = (at: number, now?: number) => { const t = relativeTime(at, now); return `Last synced ${t === 'Yesterday' ? 'yesterday' : t}`; };
const fmtDate = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '') || 'the server';

function KeyField({ id, label, saved, placeholder, value, onChange }: { id: string; label: string; saved: boolean; placeholder: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="fld"><label htmlFor={id}>{label}</label>
      <div className="inp"><input id={id} type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} placeholder={saved ? 'Paste to replace' : placeholder} />{saved && <span className="saved"><Icon name="check" />Saved</span>}</div>
    </div>
  );
}

/** Self-hosted or Tabla server: address, origin-bound token, test, sync now and the quarantine notice. */
function ServerBody({ s, savedSeq, now, on }: { s: ServerSyncView; savedSeq?: number; now?: number; on?: Partial<SyncHandlers> }) {
  const busy = s.state === 'testing' || s.state === 'syncing';
  const [url, setUrl] = useState(s.url);
  const [token, setToken] = useState('');
  const prevSavedSeq = useRef(savedSeq);
  const prevTokenSaved = useRef(s.tokenSaved);
  const submittedToken = useRef<string | null>(null);
  const wasTesting = useRef(false);
  // The address shown follows what is saved until the person types a different one; a token draft
  // clears only if it still matches what was submitted (or was saved elsewhere), never on a background sync.
  useEffect(() => { setUrl(s.url); }, [s.url]);
  useEffect(() => {
    const savedHere = savedSeq !== prevSavedSeq.current;
    const savedElsewhere = !prevTokenSaved.current && s.tokenSaved && s.state !== 'testing' && submittedToken.current === null;
    prevSavedSeq.current = savedSeq;
    prevTokenSaved.current = s.tokenSaved;
    if (savedHere) {
      const submitted = submittedToken.current;
      submittedToken.current = null;
      setToken((cur) => (cur === submitted ? '' : cur));
    } else if (savedElsewhere) {
      setToken('');
    } else if (wasTesting.current && s.state !== 'testing') {
      submittedToken.current = null;
    }
    wasTesting.current = s.state === 'testing';
  }, [savedSeq, s.tokenSaved, s.state]);
  const notes: Partial<Record<ServerState, ReactNode>> = {
    offline: <>Could not reach {host(s.url)}. Changes stay on this device and sync when it is back.</>,
    unauthorized: <>{host(s.url)} rejected the token. Paste a new token and save again. Nothing on this device was changed.</>,
    tooLarge: <>The server refused a batch as too large. Tabla sends smaller batches and tries again.</>,
    locked: <>Sync is paused until you unlock end-to-end encryption below. Nothing is sent or overwritten while locked.</>,
    permissionRemoved: <>The browser no longer lets Tabla reach {host(s.url)}. Press Save and test to allow it again.</>,
  };
  return (
    <>
      <div className="row2">
        <div className="fld"><label htmlFor="surl">Server address</label><div className="inp"><input id="surl" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://tabla.example.com" spellCheck={false} autoComplete="off" /></div></div>
        <KeyField id="stok" label="Access token" saved={s.tokenSaved} placeholder="Paste the server's token" value={token} onChange={setToken} />
      </div>
      {notes[s.state] && (s.state === 'offline' || s.state === 'locked' ? <WarnText>{notes[s.state]}</WarnText> : <ErrText>{notes[s.state]}</ErrText>)}
      {s.blocked > 0 && (
        <div className="qnote" role="status">
          <Icon name="alert" sm />
          <div className="tx"><b>{plural(s.blocked, 'item')} could not sync</b><span>The server refused {s.blocked === 1 ? 'it' : 'them'}. Everything else keeps syncing, and nothing was deleted.</span></div>
          <button className="btn sm" onClick={() => on?.retryBlocked?.('server')}>Retry blocked items</button>
        </div>
      )}
      <div className="btnrow">
        <button className="btn primary" disabled={!busy && !s.tokenSaved && !token.trim()} {...held(busy, () => { submittedToken.current = token; on?.saveServer?.(url, token); })}>{s.state === 'testing' ? <><span className="spin" />Testing connection…</> : 'Save and test'}</button>
        {s.tokenSaved && <button className="btn" disabled={!busy && s.state === 'locked'} {...held(busy, () => on?.syncNow?.('server'))}>{s.state === 'syncing' ? <><span className="spin" />Syncing…</> : <><Icon name="refresh" sm />Sync now</>}</button>}
        {s.tokenSaved && <button className="btn ghost" {...held(busy, () => on?.disconnectServer?.())}>Disconnect</button>}
        {s.lastSyncedAt && <span className="hint num">{synced(s.lastSyncedAt, now)}</span>}
      </div>
    </>
  );
}

function DriveBody({ d, now, on }: { d: DriveSyncView; now?: number; on?: Partial<SyncHandlers> }) {
  const [clientId, setClientId] = useState(d.clientId);
  useEffect(() => { setClientId(d.clientId); }, [d.clientId]);
  return (
    <>
      <div className="row2">
        <div className="fld"><label htmlFor="gcid">OAuth client ID</label><div className="inp"><input id="gcid" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="1234-abc.apps.googleusercontent.com" spellCheck={false} autoComplete="off" /></div></div>
        <div className="fld"><label>Redirect URI for Google Cloud</label>
          <div className="inp ro" style={{ overflow: 'hidden', paddingRight: 4 }}><span className="ell">{d.redirectUri}</span><button className="ib" aria-label="Copy redirect URI" title="Copy" onClick={() => on?.copy?.(d.redirectUri, 'Redirect URI')}><Icon name="copy" sm /></button></div>
        </div>
      </div>
      {d.state === 'signInAgain' && <ErrText>Google signed Tabla out. Sign in again to keep syncing; your tabs here are unchanged.</ErrText>}
      {d.state === 'permissionRemoved' && <ErrText>The browser no longer lets Tabla reach Google Drive, so nothing is syncing there. Press Connect Google Drive to allow it again.</ErrText>}
      {d.blocked > 0 && (
        <div className="qnote" role="status">
          <Icon name="alert" sm />
          <div className="tx"><b>{plural(d.blocked, 'item')} could not sync</b><span>Google Drive did not take {d.blocked === 1 ? 'it' : 'them'}. Everything else keeps syncing, and nothing was deleted.</span></div>
          <button className="btn sm" onClick={() => on?.retryBlocked?.('gdrive')}>Retry blocked items</button>
        </div>
      )}
      {d.state === 'offline' && <WarnText>Could not reach Google Drive. Changes stay on this device and sync when it is back.</WarnText>}
      <div className="btnrow">
        {d.state === 'connected' || d.state === 'syncing' || d.state === 'offline' || d.state === 'locked'
          ? <><button className="btn" disabled={d.state === 'locked'} {...held(d.state === 'syncing', () => on?.syncNow?.('gdrive'))}>{d.state === 'syncing' ? <><span className="spin" />Syncing…</> : <><Icon name="refresh" sm />Sync now</>}</button><button className="btn ghost" onClick={() => on?.disconnectDrive?.()}>Disconnect</button></>
          : <><button className="btn primary" disabled={!clientId.trim() && d.state !== 'connecting'} {...held(d.state === 'connecting', () => on?.connectDrive?.(clientId))}>{d.state === 'connecting' ? <><span className="spin" />Waiting for Google…</> : d.state === 'signInAgain' ? 'Sign in again' : 'Connect Google Drive'}</button>{(d.state === 'signInAgain' || d.state === 'permissionRemoved') && <button className="btn ghost" onClick={() => on?.disconnectDrive?.()}>Disconnect</button>}</>}
        {d.lastSyncedAt && <span className="hint num">{synced(d.lastSyncedAt, now)}</span>}
      </div>
      <span className="hint">Stored in Drive's hidden app folder: only Tabla can read it, and it does not count as a file you can see.</span>
    </>
  );
}

function FolderBody({ f, now, on }: { f: MacFolderView; now?: number; on?: Partial<SyncHandlers> }) {
  return (
    <div className="line fline" style={{ borderBottom: 0, padding: 0 }}>
      <div className="tx" style={{ minWidth: 0 }}>{f.mode === 'off' ? 'Off' : <span className="ell" style={{ display: 'block', color: 'var(--text)', fontSize: 'inherit' }} title={f.path}>{f.path}</span>}
        <span>{!f.companionRunning ? 'Needs the Mac app running.' : f.mode === 'off' ? 'Keeps this library in step with your other Macs through a folder.' : f.lastSyncedAt ? synced(f.lastSyncedAt, now) : 'Not synced yet'}</span></div>
      <button className="btn" onClick={() => on?.openFolderSettings?.()}>Open in AI &amp; Integrations</button>
    </div>
  );
}

/** End-to-end encryption: off, setting a passphrase, on, migrating, or locked on this device. */
function E2eBody({ e, on }: { e: E2eView; on?: Partial<SyncHandlers> }) {
  const [unlock, setUnlock] = useState('');
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const setup = e.state === 'setup';
  const mismatch = pass2.length > 0 && pass !== pass2;
  const ready = pass.length >= E2E_PASSPHRASE_MIN && pass === pass2;
  // The recovery key belongs to one passphrase: it is asked for once both fields agree, a moment
  // after typing stops, and withdrawn as soon as either field changes.
  useEffect(() => {
    if (!setup) { setPass(''); setPass2(''); return; }
    if (!ready) { on?.preparePassphrase?.(null); return; }
    const timer = setTimeout(() => on?.preparePassphrase?.(pass), 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup, ready, pass]);
  useEffect(() => { if (e.state !== 'locked') setUnlock(''); }, [e.state]);
  if (e.state === 'locked') return (
    <div className="lockcard">
      <div className="tx"><b>Unlock sync on this device</b><span>Another device turned on end-to-end encryption. Enter its passphrase or recovery key. Until then nothing syncs, and nothing here is overwritten.</span></div>
      <form style={{ display: 'contents' }} onSubmit={(ev) => { ev.preventDefault(); if (unlock.length > 0 && !e.busy) on?.unlock?.(unlock); }}>
        <div className="fld"><label htmlFor="e2eun">Passphrase or recovery key</label><div className="inp"><input id="e2eun" type="password" autoComplete="off" value={unlock} onChange={(ev) => setUnlock(ev.target.value)} /></div></div>
        {e.error && <ErrText>{e.error}</ErrText>}
        <div className="btnrow"><button type="submit" className="btn primary" disabled={unlock.length === 0 && !e.busy} aria-disabled={e.busy || undefined}>{e.busy ? <><span className="spin" />Unlocking…</> : 'Unlock sync'}</button></div>
      </form>
    </div>
  );
  if (e.state === 'setup') return (
    <>
      <div className="row2">
        <div className="fld"><label htmlFor="e2ep">Passphrase</label><div className="inp"><input id="e2ep" type="password" autoComplete="new-password" placeholder={`At least ${E2E_PASSPHRASE_MIN} characters`} value={pass} onChange={(ev) => setPass(ev.target.value)} /></div></div>
        <div className="fld"><label htmlFor="e2ep2">Repeat passphrase</label><div className="inp"><input id="e2ep2" type="password" autoComplete="new-password" value={pass2} aria-invalid={mismatch || undefined} onChange={(ev) => setPass2(ev.target.value)} /></div></div>
      </div>
      {mismatch && <ErrText>The two passphrases are not the same.</ErrText>}
      {ready && !e.recoveryKey && !e.error && <span className="hint" role="status"><span className="spin" style={{ display: 'inline-block', verticalAlign: '-2px', marginRight: 6 }} />Making your recovery key…</span>}
      {e.recoveryKey && (
        <div className="fld"><label>Recovery key</label>
          <div className="inp ro rkey"><span className="ell">{e.recoveryKey}</span></div>
          <span className="hint">Save this somewhere safe. It is shown once, and it is the only way back in if you forget the passphrase.</span>
          <div className="btnrow"><button className="btn sm" onClick={() => on?.copy?.(e.recoveryKey!, 'Recovery key')}><Icon name="copy" sm />Copy</button><button className="btn sm" onClick={() => on?.downloadRecoveryKey?.()}><Icon name="download" sm />Download</button></div>
        </div>
      )}
      {e.error && <ErrText>{e.error}</ErrText>}
      <div className="btnrow"><button className="btn primary" disabled={(!e.recoveryKey || !ready) && !e.busy} {...held(!!e.busy, () => on?.confirmE2e?.())}>{e.busy ? <><span className="spin" />Turning on…</> : 'Turn on encryption'}</button><button className="btn ghost" onClick={() => on?.cancelE2e?.()}>Cancel</button></div>
    </>
  );
  return (
    <>
      <div className="line" style={{ borderBottom: 0, padding: 0 }}>
        <div className="tx">Encrypt before syncing<span>{e.state === 'off' ? 'Titles and addresses are readable by the server you sync to.'
          : e.state === 'migrating' ? (e.encrypting === false ? 'Your library is being sent again in readable form.' : 'Your library is being sent again, encrypted. Until that finishes, some of it is still readable where you sync.')
          : 'Titles and addresses are encrypted on this device. The server sees only ciphertext.'}</span></div>
        <Toggle on={e.state !== 'off'} label="Encrypt before syncing" disabled={e.state === 'migrating' || e.busy} onChange={(v) => on?.toggleE2e?.(v)} />
      </div>
      {e.error && <ErrText>{e.error}</ErrText>}
      {e.state === 'migrating' && !e.migration && <span className="hint" role="status">Sending your library again in its new form. Safe to close: it picks up where it stopped.</span>}
      {e.state === 'migrating' && e.migration && (
        <div className="fld">
          <div className="prog" role="progressbar" aria-label={e.encrypting === false ? 'Sending your library again in readable form' : 'Encrypting your library'} aria-valuemin={0} aria-valuemax={e.migration.total} aria-valuenow={e.migration.done}><i style={{ width: `${(100 * e.migration.done) / Math.max(1, e.migration.total)}%` }} /></div>
          <span className="hint num">{e.encrypting === false ? `Sending ${e.migration.done.toLocaleString()} of ${e.migration.total.toLocaleString()} items again in readable form.` : `Encrypting ${e.migration.done.toLocaleString()} of ${e.migration.total.toLocaleString()} items.`} Safe to close: it picks up where it stopped.</span>
        </div>
      )}
    </>
  );
}

function SharesBody({ shares, now, on }: { shares: ShareRow[] | null; now?: number; on?: Partial<SyncHandlers> }) {
  if (shares === null) return <div className="shares">{[0, 1].map((i) => <div key={i} className="shr"><span className="skel" style={{ width: 8, height: 8, borderRadius: 4 }} /><span className="skel" style={{ width: '40%', height: 10 }} /></div>)}</div>;
  if (shares.length === 0) return <p className="hint">No active share links yet. Share a space from its ⋮ menu.</p>;
  return (
    <ul className="shares" aria-label="Active share links">
      {shares.map((s) => (
        <li key={s.id} className="shr">
          <span className="dot" style={{ background: s.color }} />
          <div className="tx"><b title={s.title}>{s.title}</b><span className="num">{s.tabCount === null ? '' : `${plural(s.tabCount, 'tab')} · `}shared {relativeTime(s.createdAt, now)} · {s.expiresAt ? `until ${fmtDate(s.expiresAt)}` : 'does not expire'}</span></div>
          {s.passcode && <span className="cap" title="Needs a passcode"><Icon name="eyeoff" /><span className="hide-sm">Passcode</span></span>}
          <button className="btn sm ghost danger" aria-label={`Revoke the link to ${s.title}`} onClick={() => on?.revoke?.(s)}>Revoke</button>
        </li>
      ))}
    </ul>
  );
}

function Section({ id, icon, title, status, children }: { id: string; icon: Parameters<typeof Icon>[0]['name']; title: string; status: [string, Tone]; children: ReactNode }) {
  // A section's controls come and go with its state (a form opens, a row is revoked, a button is
  // replaced). When the control that had the keyboard focus is one that went, the focus would fall
  // to the page; it is put on the section's first usable control instead, or on its heading.
  const ref = useRef<HTMLElement>(null);
  const inside = useRef(false);
  useEffect(() => {
    if (!inside.current || document.activeElement !== document.body) return;
    const el = ref.current;
    (el?.querySelector<HTMLElement>('input:not([disabled]),button:not([disabled])') ?? el?.querySelector<HTMLElement>('h4'))?.focus();
  });
  return (
    <section
      className="isec" aria-labelledby={id} ref={ref}
      onFocusCapture={() => { inside.current = true; }}
      // Left for real (to somewhere else, or by clicking away) only when the control it left is
      // still there and usable; a control that vanished did not leave by the person's doing.
      onBlurCapture={(e) => { const from = e.target as HTMLButtonElement; if (from.isConnected && !from.disabled && !ref.current?.contains(e.relatedTarget as Node | null)) inside.current = false; }}
    >
      <div className="isec-h"><h4 id={id} tabIndex={-1}><Icon name={icon} />{title}</h4><StatusPill tone={status[1]}>{status[0]}</StatusPill></div>
      {children}
    </section>
  );
}

const folderStatus = (f: MacFolderView): [string, Tone] => !f.companionRunning ? ['Mac app not running', 'off'] : f.mode === 'off' ? ['Off', 'off'] : ['On', 'ok'];

/** Settings → Sync & Sharing: one section per destination, as AI & Integrations does, then encryption and share links. */
export function SyncSettingsView({ server, drive, folder, e2e, shares, serverSavedSeq, error, now, on }: SyncSettingsProps) {
  return (
    <>
      <h3>Sync &amp; Sharing</h3>
      {error && <ErrText>{error}</ErrText>}
      <Section id="sec-server" icon="globe" title="Tabla server" status={SERVER_STATUS[server.state]}><ServerBody s={server} savedSeq={serverSavedSeq} now={now} on={on} /></Section>
      <Section id="sec-drive" icon="archive" title="Google Drive" status={DRIVE_STATUS[drive.state]}><DriveBody d={drive} now={now} on={on} /></Section>
      <Section id="sec-folder" icon="monitor" title="Mac folder" status={folderStatus(folder)}><FolderBody f={folder} now={now} on={on} /></Section>
      <Section id="sec-e2e" icon="eyeoff" title="End-to-end encryption" status={e2e.state === 'migrating' && e2e.encrypting === false ? ['Decrypting…', 'busy'] : E2E_STATUS[e2e.state]}><E2eBody e={e2e} on={on} /></Section>
      <Section id="sec-share" icon="link" title="Share links" status={shares?.length ? [`${shares.length} active`, 'ok'] : ['None', 'off']}><SharesBody shares={shares} now={now} on={on} /></Section>
    </>
  );
}

/** The one addition to Settings → Backups and import: a button beside the two existing imports. */
export function ImportShareButton({ onClick }: { onClick?: () => void }) {
  return <button className="btn" onClick={onClick}><Icon name="link" sm />Import shared Space…</button>;
}

export type ShareStatus = 'idle' | 'creating' | 'created' | 'noServer' | 'empty' | 'tooLarge' | 'error';
export type ShareExpiry = 7 | 30 | 90 | 0;
export interface ShareModalProps {
  space: { title: string; color: string; tabCount: number };
  status: ShareStatus; expiryDays: ShareExpiry; passcode: boolean; passcodeText?: string; link?: string; copied?: boolean; expiresAt?: number | null; error?: string;
  /** Only the states page passes false: it draws several dialogs side by side. */
  floating?: boolean;
  onClose?: () => void;
  onExpiry?: (days: ShareExpiry) => void;
  onPasscode?: (on: boolean) => void;
  onPasscodeText?: (text: string) => void;
  onCreate?: () => void;
  onCopy?: () => void;
  onManage?: () => void;
  onSetUp?: () => void;
}

/** Share space…: one Space, an expiry, an optional passcode, then a link whose key never leaves the fragment. */
export function ShareModalView({ space, status, expiryDays, passcode, passcodeText = '', link, copied, expiresAt, error, floating = true, onClose, onExpiry, onPasscode, onPasscodeText, onCreate, onCopy, onManage, onSetUp }: ShareModalProps) {
  const created = status === 'created';
  // The Create button is gone once the link exists: the focus it had goes to Copy link.
  const copyButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (created) copyButton.current?.focus(); }, [created]);
  const passcodeShort = passcode && passcodeText.length < SHARE_PASSCODE_MIN;
  return (
    <Modal label={`Share ${space.title}`} className={`smodal ${floating ? '' : 'inline'}`} scrim={floating} onClose={() => onClose?.()}>
      <div className="sm-h">
        <span className="dot" style={{ background: space.color }} />
        <div className="tx"><h2 title={space.title}>Share “{space.title}”</h2><span className="num">{plural(space.tabCount, 'tab')}</span></div>
        <button className="ib" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="sm-b">
        {created && link ? (
          <>
            <div className="fld"><label htmlFor="slink">Link</label>
              <div className="inp ro slink"><span className="ell" id="slink">{link}</span></div>
              <span className="hint num">Anyone with this link can see these tabs{expiresAt ? ` until ${fmtDate(expiresAt)}` : ''}{passcode ? ' after entering the passcode' : ''}.</span>
            </div>
            <div className="btnrow">
              <button className="btn primary" data-autofocus ref={copyButton} onClick={onCopy}>{copied ? <><Icon name="check" sm />Link copied</> : <><Icon name="copy" sm />Copy link</>}</button>
              <button className="btn ghost" onClick={onManage}>Manage share links</button>
            </div>
            {error && <ErrText>{error}</ErrText>}
          </>
        ) : (
          <>
            <div className="fld"><label>Link expires</label>
              <Seg label="Link expires" value={expiryDays} onChange={(v) => onExpiry?.(v)} options={[{ value: 7, label: '7 days' }, { value: 30, label: '30 days' }, { value: 90, label: '90 days' }, { value: 0, label: 'Never' }]} className="seg full" />
            </div>
            <div className="line" style={{ borderBottom: 0, padding: 0 }}>
              <div className="tx">Require a passcode<span>Share it separately from the link.</span></div>
              <Toggle on={passcode} label="Require a passcode" disabled={status === 'noServer' || status === 'creating'} onChange={onPasscode} />
            </div>
            {passcode && <div className="fld"><label htmlFor="spass">Passcode</label><div className="inp"><input id="spass" type="password" autoComplete="new-password" placeholder={`At least ${SHARE_PASSCODE_MIN} characters`} value={passcodeText} onChange={(e) => onPasscodeText?.(e.target.value)} /></div></div>}
            {status === 'empty' && <p className="warn-text" role="status"><Icon name="info" sm />This space has no tabs. The link would show an empty space.</p>}
            {status === 'tooLarge' && <ErrText>{error ?? 'This space is too big to share (the limit is 5 MB). Close some tabs or share a smaller space.'}</ErrText>}
            {status === 'error' && error && <ErrText>{error}</ErrText>}
            {status === 'noServer'
              ? <div className="qnote"><Icon name="info" sm /><div className="tx"><b>Sharing needs a Tabla server</b><span>Links are stored, encrypted, on your sync server.</span></div><button className="btn sm" onClick={onSetUp}>Set up sync</button></div>
              : null}
            <div className="btnrow">
              <button className="btn primary" data-autofocus disabled={status === 'noServer' || (passcodeShort && status !== 'creating')} {...held(status === 'creating' || status === 'tooLarge', onCreate)}>{status === 'creating' ? <><span className="spin" />Creating link…</> : 'Create share link'}</button>
            </div>
          </>
        )}
        <p className="disc"><Icon name="eyeoff" sm />Encrypted on this device. The key is only in the link, after the #, so the server cannot read your tabs.</p>
      </div>
    </Modal>
  );
}

export type SyncCueState = 'synced' | 'syncing' | 'offline' | 'locked' | 'error';
/** Sidebar footer cue: one quiet line, never a blocking banner. */
export function SyncCue({ state, at, now, onClick }: { state: SyncCueState; at?: number; now?: number; onClick?: () => void }) {
  const map: Record<SyncCueState, [string, string]> = {
    synced: ['', at ? `Synced ${relativeTime(at, now).replace(/^Yesterday$/, 'yesterday')}` : 'Sync is on'], syncing: ['busy', 'Syncing…'], offline: ['warn', 'Offline, saved here'], locked: ['warn', 'Sync locked'], error: ['err', 'Sync needs attention'],
  };
  const [cls, label] = map[state];
  return <button className={`synccue ${cls}`} title="Open Sync & Sharing" onClick={onClick}>{state === 'syncing' ? <span className="spin" /> : <span className={`led ${cls}`} />}<span className="ell">{label}</span></button>;
}
