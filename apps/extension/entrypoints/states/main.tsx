import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../../src/ui/base.css';
import '../../src/ui/app.css';
import '../../src/ui/phase2.css';
import '../../src/ui/phase3.css';
import './states.css';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BUILT_IN_THEMES } from '@tabla/shared-schema';
import { Icon } from '../../src/ui/kit';
import type { IconName } from '../../src/ui/icon-paths';
import { applyTheme } from '../../src/ui/theme';
import { ImportShareButton, ShareModalView, SyncCue, SyncSettingsView, type DriveSyncView, type E2eView, type MacFolderView, type ServerSyncView, type ShareRow, type SyncSettingsProps } from '../../src/ui/phase3/views';

// Development-only states page for Phase 3 (wxt.config.ts drops it from production builds).
// Every option and state side by side, with fixture data and one worst-case row per list.
// ?mode=light|dark picks the theme; ?only=<frame id> shows a single frame.

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'light' ? 'light' : 'dark';
applyTheme({ presetId: BUILT_IN_THEMES[0]!.id }, mode);
const only = params.get('only');

const NOW = Date.UTC(2026, 11, 20, 17, 0);
const min = 60_000, day = 86_400_000;
const sp = (c: string) => `var(--sp-${c})`;
const LONG = 'Quarterly planning for the platform migration, vendor evaluations, the security review backlog and every reading list we said we would get to before the offsite in Lisbon next spring (draft 7, final, really final)';

const server: Record<string, ServerSyncView> = {
  unset: { url: 'https://tabla.pragnyalabs.com', tokenSaved: false, state: 'unset', blocked: 0 },
  connected: { url: 'https://tabla.pragnyalabs.com', tokenSaved: true, state: 'connected', lastSyncedAt: NOW - 2 * min, blocked: 0 },
  syncing: { url: 'https://tabla.pragnyalabs.com', tokenSaved: true, state: 'syncing', lastSyncedAt: NOW - 6 * min, blocked: 0 },
  blocked: { url: 'https://tabla.pragnyalabs.com', tokenSaved: true, state: 'connected', lastSyncedAt: NOW - 1 * min, blocked: 3 },
  unauthorized: { url: 'https://sync.my-really-long-self-hosted-domain.example.org:8443', tokenSaved: true, state: 'unauthorized', lastSyncedAt: NOW - 3 * day, blocked: 0 },
  offline: { url: 'https://tabla.pragnyalabs.com', tokenSaved: true, state: 'offline', lastSyncedAt: NOW - 47 * min, blocked: 0 },
  locked: { url: 'https://tabla.pragnyalabs.com', tokenSaved: true, state: 'locked', lastSyncedAt: NOW - 2 * day, blocked: 0 },
};
const REDIRECT = 'https://lpddibbbijjicelbhnfbhaakkpncedjj.chromiumapp.org/';
const drive: Record<string, DriveSyncView> = {
  unset: { clientId: '', redirectUri: REDIRECT, state: 'unset', blocked: 0 },
  connected: { clientId: '204981173320-q8u1t7n2mnc3f8v0.apps.googleusercontent.com', redirectUri: REDIRECT, state: 'connected', lastSyncedAt: NOW - 4 * min, blocked: 0 },
  signInAgain: { clientId: '204981173320-q8u1t7n2mnc3f8v0.apps.googleusercontent.com', redirectUri: REDIRECT, state: 'signInAgain', lastSyncedAt: NOW - 26 * 60 * min, blocked: 0 },
};
const folder: Record<string, MacFolderView> = {
  off: { mode: 'off', companionRunning: false },
  on: { mode: 'icloud', path: '~/Library/Mobile Documents/com~apple~CloudDocs/Tabla/sync', lastSyncedAt: NOW - 3 * min, companionRunning: true },
};
const e2e: Record<string, E2eView> = {
  off: { state: 'off' },
  on: { state: 'on' },
  setup: { state: 'setup', recoveryKey: 'TBLA-7Q4M-X2PK-9VHD-3NRC-WF6E-JA8T-L5YB-2GQZ-MKD4-H7XC-PR3N-E9UV' },
  migrating: { state: 'migrating', migration: { done: 4_212, total: 7_384 } },
  locked: { state: 'locked' },
  lockedWrong: { state: 'locked', error: 'That passphrase does not unlock this library. Check it, or use the recovery key.' },
};
const shares: ShareRow[] = [
  { id: 's1', title: 'Q1 launch research', color: sp('green'), tabCount: 18, createdAt: NOW - 2 * day, expiresAt: NOW + 28 * day, passcode: false },
  { id: 's2', title: 'Rust async reading list', color: sp('purple'), tabCount: 42, createdAt: NOW - 9 * day, expiresAt: null, passcode: true },
  { id: 's3', title: LONG, color: sp('orange'), tabCount: 1_204, createdAt: NOW - 40 * min, expiresAt: NOW + 7 * day, passcode: true },
];

const base: SyncSettingsProps = { server: server.connected!, drive: drive.unset!, folder: folder.on!, e2e: e2e.off!, shares, now: NOW };

const SETTINGS_TABS: Array<[IconName, string]> = [['window', 'General'], ['palette', 'Appearance'], ['layers', 'Tabs'], ['keyboard', 'Shortcuts'], ['download', 'Backups and import'], ['plug', 'AI & Integrations'], ['refresh', 'Sync & Sharing']];

/** A static copy of the Settings modal frame, so several can sit on one page. */
function SettingsFrame({ tab, children }: { tab: string; children: ReactNode }) {
  return (
    <div className="modal sframe" role="group" aria-label={`Settings, ${tab}`}>
      <nav className="mnav" aria-label="Settings sections"><h2>Settings</h2>
        {SETTINGS_TABS.map(([icon, l]) => <a key={l} href="#" role="tab" aria-selected={l === tab} className={l === tab ? 'on' : ''} onClick={(e) => e.preventDefault()}><Icon name={icon} />{l}</a>)}
      </nav>
      <div className="mbody" style={{ position: 'relative' }}>
        <button className="ib" aria-label="Close settings" style={{ position: 'absolute', right: 14, top: 14 }}><Icon name="x" /></button>
        {children}
      </div>
    </div>
  );
}

interface Frame { id: string; title: string; node: ReactNode }
const space = { title: 'Q1 launch research', color: sp('green'), tabCount: 18 };
const LINK = 'https://tabla.pragnyalabs.com/s/7mX2pQ9vLk4R#k=Zt3uQ8bN1rY6wE5cV0aH2jK9mP4sD7fG1hL3xC8vB5n';

const groups: Array<{ title: string; note: string; frames: Frame[] }> = [
  {
    title: 'Settings → Sync & Sharing',
    note: 'One section per backend, the same pattern as AI & Integrations.',
    frames: [
      { id: 'sync-settings-unconfigured-stacked', title: 'Unconfigured', node: <SyncSettingsView {...base} server={server.unset!} folder={folder.off!} shares={[]} /> },
      { id: 'sync-settings-connected-stacked', title: 'Connected, with share links (worst-case row)', node: <SyncSettingsView {...base} drive={drive.connected!} e2e={e2e.on!} /> },
      { id: 'sync-settings-syncing-stacked', title: 'Syncing, shares loading', node: <SyncSettingsView {...base} server={server.syncing!} shares={null} /> },
      { id: 'sync-settings-blocked-stacked', title: 'Blocked items, Google Drive needs sign-in', node: <SyncSettingsView {...base} server={server.blocked!} drive={drive.signInAgain!} /> },
      { id: 'sync-settings-locked-stacked', title: 'E2E locked, wrong passphrase', node: <SyncSettingsView {...base} server={server.locked!} e2e={e2e.lockedWrong!} /> },
      { id: 'sync-settings-errors-stacked', title: 'Token rejected (long self-hosted address)', node: <SyncSettingsView {...base} server={server.unauthorized!} folder={folder.off!} /> },
      { id: 'sync-settings-offline-stacked', title: 'Offline', node: <SyncSettingsView {...base} server={server.offline!} /> },
      { id: 'sync-settings-e2esetup-stacked', title: 'Turning on encryption: recovery key', node: <SyncSettingsView {...base} e2e={e2e.setup!} /> },
      { id: 'sync-settings-migrating-stacked', title: 'Encrypting the library', node: <SyncSettingsView {...base} e2e={e2e.migrating!} /> },
    ].map((f) => ({ ...f, node: <SettingsFrame tab="Sync & Sharing">{f.node}</SettingsFrame> })),
  },
  {
    title: 'Settings → Backups and import',
    note: 'Adds Import shared Space… beside the existing imports.',
    frames: [{
      id: 'backups-import-share-stacked', title: 'Import shared Space…', node: (
        <SettingsFrame tab="Backups and import"><h3>Backups and import</h3>
          <div className="fld"><label>Backup folder</label><div className="inp ro"><span className="ell">Downloads/Tabla/Work-3f9a21c0/</span></div><span className="hint num">Last backup 12 min ago · 1,204 KB</span></div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary"><Icon name="download" sm />Back up now</button>
            <button className="btn">Export backup to folder…</button>
            <button className="btn"><Icon name="upload" sm />Restore from a Tabla backup…</button>
            <button className="btn">Import from Workona…</button>
            <ImportShareButton />
          </div>
          <span className="hint">Import shared Space… reads a .tabla-share.json downloaded from a share link and adds it as a new space.</span>
        </SettingsFrame>),
    }],
  },
  {
    title: 'Share space… (from Space ⋮ only)',
    note: 'One space at a time; 30 days and no passcode by default.',
    frames: [
      { id: 'share-modal-default-stacked', title: 'Default', node: <ShareModalView floating={false} space={space} status="idle" expiryDays={30} passcode={false} /> },
      { id: 'share-modal-passcode-stacked', title: 'Passcode on', node: <ShareModalView floating={false} space={space} status="idle" expiryDays={7} passcode /> },
      { id: 'share-modal-creating-stacked', title: 'Creating', node: <ShareModalView floating={false} space={space} status="creating" expiryDays={30} passcode={false} /> },
      { id: 'share-modal-created-stacked', title: 'Created link, copied', node: <ShareModalView floating={false} space={space} status="created" expiryDays={30} passcode={false} link={LINK} copied expiresAt={NOW + 30 * day} /> },
      { id: 'share-modal-noserver-stacked', title: 'No sync server (disabled)', node: <ShareModalView floating={false} space={space} status="noServer" expiryDays={30} passcode={false} /> },
      { id: 'share-modal-empty-stacked', title: 'Empty space', node: <ShareModalView floating={false} space={{ ...space, title: 'Scratch', tabCount: 0, color: sp('neutral') }} status="empty" expiryDays={30} passcode={false} /> },
      { id: 'share-modal-toolarge-stacked', title: 'Too large, long title', node: <ShareModalView floating={false} space={{ title: LONG, color: sp('orange'), tabCount: 7_412 }} status="tooLarge" expiryDays={90} passcode={false} error="This space is too big to share (5.4 MB; the limit is 5 MB). Close some tabs or share a smaller space." /> },
    ],
  },
  {
    title: 'Sidebar footer sync cue',
    note: 'Quiet, never blocking; opens Sync & Sharing.',
    frames: [{
      id: 'sidebar-synccue-all-stacked', title: 'Synced, syncing, offline, locked, error', node: (
        <div className="cues">{(['synced', 'syncing', 'offline', 'locked', 'error'] as const).map((s) => (
          <div key={s} className="cuesb"><div className="sb-foot"><SyncCue state={s} at={NOW - 2 * min} now={NOW} /><span style={{ flex: 1 }} /><button className="ib" aria-label="Keyboard shortcuts"><Icon name="help" /></button><button className="ib" aria-label="Settings"><Icon name="sliders" /></button></div></div>
        ))}</div>),
    }],
  },
];

function StatesPage() {
  const visible = groups.map((g) => ({ ...g, frames: g.frames.filter((f) => !only || f.id === only) })).filter((g) => g.frames.length);
  return (
    <main className="states">
      {!only && <header className="st-h"><h1>Phase 3 states</h1><a href={`?mode=${mode === 'dark' ? 'light' : 'dark'}`}>{mode === 'dark' ? 'Light' : 'Dark'}</a></header>}
      {visible.map((g) => (
        <section key={g.title} className="st-g">
          {!only && <><h2>{g.title}</h2><p className="hint">{g.note}</p></>}
          {g.frames.map((f) => (
            <figure key={f.id} className="st-f" id={f.id} data-frame={f.id}>
              {!only && <figcaption>{f.title} <code>{f.id}</code></figcaption>}
              {f.node}
            </figure>
          ))}
        </section>
      ))}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<StatesPage />);
