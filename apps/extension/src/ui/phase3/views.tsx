import { useState, type ReactNode } from 'react';
import { Icon, Modal, Seg, Toggle, plural, relativeTime } from '../kit';
import { StatusPill } from '../phase2/views';

// Phase 3 views (sync backends, end-to-end encryption, share links), kept free of the store like
// phase2/views.tsx: each draws what it is given. The live containers (SyncSettings, ShareModal)
// pass runtime state and RPCs; the dev-only states page passes fixtures.

type Tone = 'ok' | 'err' | 'off' | 'busy' | 'warn';

export type ServerState = 'unset' | 'testing' | 'connected' | 'syncing' | 'offline' | 'unauthorized' | 'tooLarge' | 'locked' | 'permissionRemoved';
export interface ServerSyncView { url: string; tokenSaved: boolean; state: ServerState; lastSyncedAt?: number; blocked: number }
export type DriveState = 'unset' | 'connecting' | 'connected' | 'syncing' | 'signInAgain';
export interface DriveSyncView { clientId: string; redirectUri: string; state: DriveState; lastSyncedAt?: number }
export interface MacFolderView { mode: 'off' | 'icloud' | 'folder'; path?: string; lastSyncedAt?: number; companionRunning: boolean }
export type E2eState = 'off' | 'setup' | 'on' | 'migrating' | 'locked';
export interface E2eView { state: E2eState; migration?: { done: number; total: number }; recoveryKey?: string; error?: string }
export interface ShareRow { id: string; title: string; color: string; tabCount: number; createdAt: number; expiresAt: number | null; passcode: boolean }

export interface SyncSettingsProps {
  layout?: 'stacked' | 'overview';
  server: ServerSyncView; drive: DriveSyncView; folder: MacFolderView; e2e: E2eView; shares: ShareRow[] | null;
  /** The row the overview layout shows open. */
  openBackend?: 'server' | 'drive' | 'folder';
  error?: string;
  now?: number;
}

const SERVER_STATUS: Record<ServerState, [string, Tone]> = {
  unset: ['Not set up', 'off'], testing: ['Testing connection…', 'busy'], connected: ['Connected', 'ok'], syncing: ['Syncing…', 'busy'], offline: ['Offline', 'warn'],
  unauthorized: ['Token rejected', 'err'], tooLarge: ['Payload too large', 'err'], locked: ['Locked', 'warn'], permissionRemoved: ['Permission removed', 'err'],
};
const DRIVE_STATUS: Record<DriveState, [string, Tone]> = { unset: ['Not set up', 'off'], connecting: ['Waiting for Google…', 'busy'], connected: ['Connected', 'ok'], syncing: ['Syncing…', 'busy'], signInAgain: ['Sign in again', 'err'] };
const E2E_STATUS: Record<E2eState, [string, Tone]> = { off: ['Off', 'off'], setup: ['Not on yet', 'off'], on: ['On', 'ok'], migrating: ['Encrypting…', 'busy'], locked: ['Locked', 'warn'] };

const ErrText = ({ children }: { children: ReactNode }) => <p className="err-text" role="alert" style={{ display: 'flex', gap: 6 }}><Icon name="alert" sm />{children}</p>;
const WarnText = ({ children }: { children: ReactNode }) => <p className="warn-text" role="status"><Icon name="info" sm />{children}</p>;
/** "Last synced 2 min ago", "Last synced yesterday", "Last synced Dec 18". */
const synced = (at: number, now?: number) => { const t = relativeTime(at, now); return `Last synced ${t === 'Yesterday' ? 'yesterday' : t}`; };
const fmtDate = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '') || 'the server';

function KeyField({ id, label, saved, placeholder }: { id: string; label: string; saved: boolean; placeholder: string }) {
  return (
    <div className="fld"><label htmlFor={id}>{label}</label>
      <div className="inp"><input id={id} type="password" autoComplete="off" spellCheck={false} placeholder={saved ? 'Paste to replace' : placeholder} />{saved && <span className="saved"><Icon name="check" />Saved</span>}</div>
    </div>
  );
}

/** Self-hosted or Tabla server: address, origin-bound token, test, sync now and the quarantine notice. */
function ServerBody({ s, now }: { s: ServerSyncView; now?: number }) {
  const busy = s.state === 'testing' || s.state === 'syncing';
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
        <div className="fld"><label htmlFor="surl">Server address</label><div className="inp"><input id="surl" defaultValue={s.url} placeholder="https://tabla.example.com" spellCheck={false} autoComplete="off" /></div></div>
        <KeyField id="stok" label="Access token" saved={s.tokenSaved} placeholder="Paste the server's token" />
      </div>
      {notes[s.state] && (s.state === 'offline' || s.state === 'locked' ? <WarnText>{notes[s.state]}</WarnText> : <ErrText>{notes[s.state]}</ErrText>)}
      {s.blocked > 0 && (
        <div className="qnote" role="status">
          <Icon name="alert" sm />
          <div className="tx"><b>{plural(s.blocked, 'item')} could not sync</b><span>The server refused {s.blocked === 1 ? 'it' : 'them'}. Everything else keeps syncing, and nothing was deleted.</span></div>
          <button className="btn sm">Retry blocked items</button>
        </div>
      )}
      <div className="btnrow">
        <button className="btn primary" disabled={busy}>{s.state === 'testing' ? <><span className="spin" />Testing connection…</> : 'Save and test'}</button>
        {s.tokenSaved && <button className="btn" disabled={busy || s.state === 'locked'}>{s.state === 'syncing' ? <><span className="spin" />Syncing…</> : <><Icon name="refresh" sm />Sync now</>}</button>}
        {s.lastSyncedAt && <span className="hint num">{synced(s.lastSyncedAt, now)}</span>}
      </div>
    </>
  );
}

function DriveBody({ d, now }: { d: DriveSyncView; now?: number }) {
  return (
    <>
      <div className="row2">
        <div className="fld"><label htmlFor="gcid">OAuth client ID</label><div className="inp"><input id="gcid" defaultValue={d.clientId} placeholder="1234-abc.apps.googleusercontent.com" spellCheck={false} autoComplete="off" /></div></div>
        <div className="fld"><label>Redirect URI for Google Cloud</label>
          <div className="inp ro" style={{ overflow: 'hidden', paddingRight: 4 }}><span className="ell">{d.redirectUri}</span><button className="ib" aria-label="Copy redirect URI" title="Copy"><Icon name="copy" sm /></button></div>
        </div>
      </div>
      {d.state === 'signInAgain' && <ErrText>Google signed Tabla out. Sign in again to keep syncing; your tabs here are unchanged.</ErrText>}
      <div className="btnrow">
        {d.state === 'connected' || d.state === 'syncing'
          ? <><button className="btn" disabled={d.state === 'syncing'}>{d.state === 'syncing' ? <><span className="spin" />Syncing…</> : <><Icon name="refresh" sm />Sync now</>}</button><button className="btn ghost">Disconnect</button></>
          : <button className="btn primary" disabled={!d.clientId || d.state === 'connecting'}>{d.state === 'connecting' ? <><span className="spin" />Waiting for Google…</> : d.state === 'signInAgain' ? 'Sign in again' : 'Connect Google Drive'}</button>}
        {d.lastSyncedAt && <span className="hint num">{synced(d.lastSyncedAt, now)}</span>}
      </div>
      <span className="hint">Stored in Drive's hidden app folder: only Tabla can read it, and it does not count as a file you can see.</span>
    </>
  );
}

function FolderBody({ f, now }: { f: MacFolderView; now?: number }) {
  return (
    <div className="line fline" style={{ borderBottom: 0, padding: 0 }}>
      <div className="tx" style={{ minWidth: 0 }}>{f.mode === 'off' ? 'Off' : <span className="ell" style={{ display: 'block', color: 'var(--text)', fontSize: 'inherit' }} title={f.path}>{f.path}</span>}
        <span>{!f.companionRunning ? 'Needs the Mac app running.' : f.mode === 'off' ? 'Keeps this library in step with your other Macs through a folder.' : f.lastSyncedAt ? synced(f.lastSyncedAt, now) : 'Not synced yet'}</span></div>
      <button className="btn">Open in AI &amp; Integrations</button>
    </div>
  );
}

/** End-to-end encryption: off, setting a passphrase, on, migrating, or locked on this device. */
function E2eBody({ e }: { e: E2eView }) {
  if (e.state === 'locked') return (
    <div className="lockcard">
      <div className="tx"><b>Unlock sync on this device</b><span>Another device turned on end-to-end encryption. Enter its passphrase or recovery key. Until then nothing syncs, and nothing here is overwritten.</span></div>
      <div className="fld"><label htmlFor="e2eun">Passphrase or recovery key</label><div className="inp"><input id="e2eun" type="password" autoComplete="off" /></div></div>
      {e.error && <ErrText>{e.error}</ErrText>}
      <div className="btnrow"><button className="btn primary">Unlock sync</button></div>
    </div>
  );
  if (e.state === 'setup') return (
    <>
      <div className="row2">
        <div className="fld"><label htmlFor="e2ep">Passphrase</label><div className="inp"><input id="e2ep" type="password" autoComplete="new-password" placeholder="At least 12 characters" /></div></div>
        <div className="fld"><label htmlFor="e2ep2">Repeat passphrase</label><div className="inp"><input id="e2ep2" type="password" autoComplete="new-password" /></div></div>
      </div>
      {e.recoveryKey && (
        <div className="fld"><label>Recovery key</label>
          <div className="inp ro rkey"><span className="ell">{e.recoveryKey}</span></div>
          <span className="hint">Save this somewhere safe. It is shown once, and it is the only way back in if you forget the passphrase.</span>
          <div className="btnrow"><button className="btn sm"><Icon name="copy" sm />Copy</button><button className="btn sm"><Icon name="download" sm />Download</button></div>
        </div>
      )}
      {e.error && <ErrText>{e.error}</ErrText>}
      <div className="btnrow"><button className="btn primary" disabled={!e.recoveryKey}>Turn on encryption</button><button className="btn ghost">Cancel</button></div>
    </>
  );
  return (
    <>
      <div className="line" style={{ borderBottom: 0, padding: 0 }}>
        <div className="tx">Encrypt before syncing<span>{e.state === 'off' ? 'Titles and addresses are readable by the server you sync to.' : 'Titles and addresses are encrypted on this device. The server sees only ciphertext.'}</span></div>
        <Toggle on={e.state !== 'off'} label="Encrypt before syncing" disabled={e.state === 'migrating'} />
      </div>
      {e.state === 'migrating' && e.migration && (
        <div className="fld">
          <div className="prog" role="progressbar" aria-label="Encrypting your library" aria-valuemin={0} aria-valuemax={e.migration.total} aria-valuenow={e.migration.done}><i style={{ width: `${(100 * e.migration.done) / e.migration.total}%` }} /></div>
          <span className="hint num">Encrypting {e.migration.done.toLocaleString()} of {e.migration.total.toLocaleString()} items. Safe to close: it picks up where it stopped.</span>
        </div>
      )}
    </>
  );
}

function SharesBody({ shares, now }: { shares: ShareRow[] | null; now?: number }) {
  if (shares === null) return <div className="shares">{[0, 1].map((i) => <div key={i} className="shr"><span className="skel" style={{ width: 8, height: 8, borderRadius: 4 }} /><span className="skel" style={{ width: '40%', height: 10 }} /></div>)}</div>;
  if (shares.length === 0) return <p className="hint">No active share links yet. Share a space from its ⋮ menu.</p>;
  return (
    <ul className="shares" aria-label="Active share links">
      {shares.map((s) => (
        <li key={s.id} className="shr">
          <span className="dot" style={{ background: s.color }} />
          <div className="tx"><b title={s.title}>{s.title}</b><span className="num">{plural(s.tabCount, 'tab')} · shared {relativeTime(s.createdAt, now)} · {s.expiresAt ? `until ${fmtDate(s.expiresAt)}` : 'does not expire'}</span></div>
          {s.passcode && <span className="cap" title="Needs a passcode"><Icon name="eyeoff" /><span className="hide-sm">Passcode</span></span>}
          <button className="btn sm ghost danger" aria-label={`Revoke the link to ${s.title}`}>Revoke</button>
        </li>
      ))}
    </ul>
  );
}

function Section({ id, icon, title, status, children }: { id: string; icon: Parameters<typeof Icon>[0]['name']; title: string; status: [string, Tone]; children: ReactNode }) {
  return (
    <section className="isec" aria-labelledby={id}>
      <div className="isec-h"><h4 id={id}><Icon name={icon} />{title}</h4><StatusPill tone={status[1]}>{status[0]}</StatusPill></div>
      {children}
    </section>
  );
}

const folderStatus = (f: MacFolderView): [string, Tone] => !f.companionRunning ? ['Mac app not running', 'off'] : f.mode === 'off' ? ['Off', 'off'] : ['On', 'ok'];

/** Settings → Sync & Sharing. `stacked`: one section per backend, as AI & Integrations does. `overview`: one list of destinations, one open at a time. */
export function SyncSettingsView({ layout = 'stacked', server, drive, folder, e2e, shares, openBackend = 'server', error, now }: SyncSettingsProps) {
  const [open, setOpen] = useState(openBackend);
  const e2eSec = <Section id="sec-e2e" icon="eyeoff" title="End-to-end encryption" status={E2E_STATUS[e2e.state]}><E2eBody e={e2e} /></Section>;
  const shareSec = <Section id="sec-share" icon="link" title="Share links" status={shares?.length ? [`${shares.length} active`, 'ok'] : ['None', 'off']}><SharesBody shares={shares} now={now} /></Section>;
  if (layout === 'overview') {
    const dests: Array<{ key: 'server' | 'drive' | 'folder'; icon: Parameters<typeof Icon>[0]['name']; name: string; sub: string; status: [string, Tone]; body: ReactNode }> = [
      { key: 'server', icon: 'globe', name: 'Tabla server', sub: server.state === 'unset' ? 'Self-hosted or tabla.pragnyalabs.com' : host(server.url), status: SERVER_STATUS[server.state], body: <ServerBody s={server} now={now} /> },
      { key: 'drive', icon: 'archive', name: 'Google Drive', sub: drive.state === 'unset' ? 'Your own Google Cloud client ID' : drive.lastSyncedAt ? `Last synced ${relativeTime(drive.lastSyncedAt, now)}` : 'Hidden app folder', status: DRIVE_STATUS[drive.state], body: <DriveBody d={drive} now={now} /> },
      { key: 'folder', icon: 'monitor', name: 'Mac folder', sub: folder.mode === 'off' ? 'Through the Mac app' : folder.path ?? '', status: folderStatus(folder), body: <FolderBody f={folder} now={now} /> },
    ];
    return (
      <>
        <h3>Sync &amp; Sharing</h3>
        {error && <ErrText>{error}</ErrText>}
        <section aria-label="Where this library syncs" className="dests">
          {dests.map((d) => (
            <div key={d.key} className={`dest ${open === d.key ? 'open' : ''}`}>
              <button className="dest-h" aria-expanded={open === d.key} onClick={() => setOpen(d.key)}>
                <Icon name={d.icon} /><div className="tx"><b>{d.name}</b><span className="ell">{d.sub}</span></div>
                <StatusPill tone={d.status[1]}>{d.status[0]}</StatusPill><Icon name="down" sm className="chev" />
              </button>
              {open === d.key && <div className="dest-b">{d.body}</div>}
            </div>
          ))}
        </section>
        {e2eSec}
        {shareSec}
      </>
    );
  }
  return (
    <>
      <h3>Sync &amp; Sharing</h3>
      {error && <ErrText>{error}</ErrText>}
      <Section id="sec-server" icon="globe" title="Tabla server" status={SERVER_STATUS[server.state]}><ServerBody s={server} now={now} /></Section>
      <Section id="sec-drive" icon="archive" title="Google Drive" status={DRIVE_STATUS[drive.state]}><DriveBody d={drive} now={now} /></Section>
      <Section id="sec-folder" icon="monitor" title="Mac folder" status={folderStatus(folder)}><FolderBody f={folder} now={now} /></Section>
      {e2eSec}
      {shareSec}
    </>
  );
}

/** The one addition to Settings → Backups and import: a button beside the two existing imports. */
export function BackupImportButtons() {
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button className="btn primary"><Icon name="download" sm />Back up now</button>
      <button className="btn">Export backup to folder…</button>
      <button className="btn"><Icon name="upload" sm />Restore from a Tabla backup…</button>
      <button className="btn">Import from Workona…</button>
      <button className="btn"><Icon name="link" sm />Import shared Space…</button>
    </div>
  );
}

export type ShareStatus = 'idle' | 'creating' | 'created' | 'noServer' | 'empty' | 'tooLarge' | 'error';
export interface ShareModalProps {
  space: { title: string; color: string; tabCount: number };
  status: ShareStatus; expiryDays: 7 | 30 | 90 | 0; passcode: boolean; link?: string; copied?: boolean; expiresAt?: number; error?: string;
  /** Only the states page passes false: it draws several dialogs side by side. */
  floating?: boolean;
  onClose?: () => void;
}

/** Share space…: one Space, an expiry, an optional passcode, then a link whose key never leaves the fragment. */
export function ShareModalView({ space, status, expiryDays, passcode, link, copied, expiresAt, error, floating = true, onClose }: ShareModalProps) {
  const created = status === 'created';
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
              <button className="btn primary" data-autofocus>{copied ? <><Icon name="check" sm />Link copied</> : <><Icon name="copy" sm />Copy link</>}</button>
              <button className="btn ghost">Manage share links</button>
            </div>
          </>
        ) : (
          <>
            <div className="fld"><label>Link expires</label>
              <Seg label="Link expires" value={expiryDays} onChange={() => undefined} options={[{ value: 7, label: '7 days' }, { value: 30, label: '30 days' }, { value: 90, label: '90 days' }, { value: 0, label: 'Never' }]} className="seg full" />
            </div>
            <div className="line" style={{ borderBottom: 0, padding: 0 }}>
              <div className="tx">Require a passcode<span>Share it separately from the link.</span></div>
              <Toggle on={passcode} label="Require a passcode" disabled={status === 'noServer'} />
            </div>
            {passcode && <div className="fld"><label htmlFor="spass">Passcode</label><div className="inp"><input id="spass" type="password" autoComplete="new-password" placeholder="At least 6 characters" /></div></div>}
            {status === 'empty' && <p className="warn-text" role="status"><Icon name="info" sm />This space has no tabs. The link would show an empty space.</p>}
            {status === 'tooLarge' && <ErrText>This space is too big to share (5.4 MB; the limit is 5 MB). Close some tabs or share a smaller space.</ErrText>}
            {status === 'error' && error && <ErrText>{error}</ErrText>}
            {status === 'noServer'
              ? <div className="qnote"><Icon name="info" sm /><div className="tx"><b>Sharing needs a Tabla server</b><span>Links are stored, encrypted, on your sync server.</span></div><button className="btn sm">Set up sync</button></div>
              : null}
            <div className="btnrow">
              <button className="btn primary" disabled={status === 'noServer' || status === 'creating' || status === 'tooLarge'}>{status === 'creating' ? <><span className="spin" />Creating link…</> : 'Create share link'}</button>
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
export function SyncCue({ state, at, now }: { state: SyncCueState; at?: number; now?: number }) {
  const map: Record<SyncCueState, [string, string]> = {
    synced: ['', `Synced ${at ? relativeTime(at, now) : ''}`], syncing: ['busy', 'Syncing…'], offline: ['warn', 'Offline, saved here'], locked: ['warn', 'Sync locked'], error: ['err', 'Sync needs attention'],
  };
  const [cls, label] = map[state];
  return <button className={`synccue ${cls}`} title="Open Sync & Sharing">{state === 'syncing' ? <span className="spin" /> : <span className={`led ${cls}`} />}<span className="ell">{label}</span></button>;
}
