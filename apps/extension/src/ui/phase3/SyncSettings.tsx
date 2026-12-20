import { useCallback, useEffect, useRef, useState } from 'react';
import { GDRIVE_API_BASE, originPattern, type ShareSummary, type SyncView } from '@tabla/shared-schema';
import { useUiCtx } from '../context';
import { copyText, downloadText } from '../kit';
import { rpc, showToast, useUi } from '../store';
import { SyncSettingsView, type E2eView, type MacFolderView, type ShareRow, type SyncHandlers } from './views';

const hostOf = (pattern: string) => pattern.replace(/^https?:\/\/|\/\*$/g, '');
export const shareRow = (s: ShareSummary): ShareRow => ({ id: s.token, title: s.title, color: `var(--sp-${s.color})`, tabCount: s.tabCount, createdAt: s.createdAt, expiresAt: s.expiresAt, passcode: s.hasPasscode });

/** What the sidebar's sync cue says, or null while no destination is set up. */
export function syncCueOf(sync: SyncView | undefined): { state: 'synced' | 'syncing' | 'offline' | 'locked' | 'error'; at?: number } | null {
  if (!sync) return null;
  const { server, drive, e2e } = sync;
  if (server.state === 'unset' && drive.state === 'unset') return null;
  const at = Math.max(server.lastSyncedAt ?? 0, drive.lastSyncedAt ?? 0) || undefined;
  const states = [server.state, drive.state];
  if (e2e.state === 'locked') return { state: 'locked', at };
  // A switch that is stuck, or sending paused because another device still encrypts.
  if (e2e.error) return { state: 'error', at };
  if (states.some((s) => s === 'unauthorized' || s === 'tooLarge' || s === 'permissionRemoved' || s === 'signInAgain') || server.blocked + drive.blocked > 0) return { state: 'error', at };
  if (states.includes('offline')) return { state: 'offline', at };
  if (states.some((s) => s === 'syncing' || s === 'testing' || s === 'connecting')) return { state: 'syncing', at };
  return { state: 'synced', at };
}

/** Settings → Sync & Sharing: the live container for SyncSettingsView. */
export function SyncSettings() {
  const ui = useUiCtx();
  const rt = useUi((x) => x.runtime)!;
  const sync = rt.sync;
  const [shares, setShares] = useState<ShareRow[] | null>(null);
  const [busy, setBusy] = useState<null | 'server' | 'drive' | 'e2e'>(null);
  const [error, setError] = useState<string>();
  const [setup, setSetup] = useState(false);
  const [prepared, setPrepared] = useState<{ recoveryKey: string; saltB64: string } | null>(null);
  const [e2eError, setE2eError] = useState<string>();
  const [serverSavedSeq, setServerSavedSeq] = useState(0);
  const asked = useRef(0);
  const sharesSeq = useRef(0);

  const serverState = sync?.server.state;
  const serverUrl = sync?.server.url;
  const loadShares = useCallback(async () => {
    const seq = ++sharesSeq.current;
    try {
      const rows = (await rpc<ShareSummary[]>({ type: 'LIST_SHARES' }, { quiet: true })).map(shareRow);
      if (seq === sharesSeq.current) setShares(rows);
    } catch {
      if (seq === sharesSeq.current) setShares([]);
    }
  }, []);
  // Asked again whenever the server's state or address changes (set up, switched, disconnected, back online).
  useEffect(() => { void loadShares(); }, [loadShares, serverState, serverUrl]);

  if (!sync) return <><h3>Sync &amp; Sharing</h3><p className="hint">Starting…</p></>;

  const run = (what: typeof busy, work: () => Promise<unknown>) => {
    setBusy(what);
    setError(undefined);
    void work().catch((err: Error) => setError(err.message)).finally(() => setBusy(null));
  };

  const on: SyncHandlers = {
    // The browser's permission prompt is asked for first, before anything is awaited: Chrome only
    // shows it from inside a click.
    saveServer: (url, token) => {
      const pattern = originPattern(url.trim());
      if (!pattern) { setError('Enter a server address that starts with https:// (http:// only for a server on this computer).'); return; }
      const granted = chrome.permissions.request({ origins: [pattern] });
      run('server', async () => {
        if (!(await granted)) throw new Error(`Tabla was not allowed to reach ${hostOf(pattern)}, so nothing was saved.`);
        const view = await rpc<SyncView>({ type: 'SYNC_CONFIGURE_SERVER', url: url.trim(), ...(token.trim() ? { token: token.trim() } : {}) }, { quiet: true });
        setServerSavedSeq((n) => n + 1);
        if (view.server.state === 'connected') showToast({ message: `Connected to ${hostOf(pattern)}` });
      });
    },
    disconnectServer: () => run('server', async () => { await rpc({ type: 'SYNC_CONFIGURE_SERVER', url: sync.server.url, token: null }, { quiet: true }); showToast({ message: 'Server sync turned off. Nothing on this device was changed.' }); }),
    syncNow: (backend) => void rpc({ type: 'SYNC_NOW', backend }).catch(() => undefined),
    retryBlocked: (backend) => void rpc({ type: 'SYNC_CLEAR_BLOCKED', backend }).catch(() => undefined),
    connectDrive: (clientId) => {
      const granted = chrome.permissions.request({ origins: [`${GDRIVE_API_BASE}/*`] });
      run('drive', async () => {
        if (!(await granted)) throw new Error('Tabla was not allowed to reach Google Drive, so nothing was connected.');
        await rpc({ type: 'SYNC_CONFIGURE_GDRIVE', action: 'connect', clientId: clientId.trim() }, { quiet: true });
        showToast({ message: 'Google Drive connected' });
      });
    },
    disconnectDrive: () => run('drive', () => rpc({ type: 'SYNC_CONFIGURE_GDRIVE', action: 'disconnect' }, { quiet: true })),
    copy: (text, what) => void copyText(text).then(() => showToast({ message: `${what} copied` }), () => showToast({ message: 'Could not copy. Select the text and copy it yourself.', error: true })),
    openFolderSettings: () => ui.open({ kind: 'settings', tab: 'AI & Integrations' }),
    toggleE2e: (enabled) => {
      setE2eError(undefined);
      if (enabled) { setSetup(true); return; }
      setBusy('e2e');
      void rpc({ type: 'SYNC_SET_E2E', enabled: false }, { quiet: true }).then(() => showToast({ message: 'Encryption turned off. Your library is being sent again in readable form.' }), (err: Error) => setE2eError(err.message)).finally(() => setBusy(null));
    },
    preparePassphrase: (passphrase) => {
      const mine = ++asked.current;
      setPrepared(null);
      setE2eError(undefined);
      if (passphrase === null) return;
      void rpc<{ recoveryKey: string; saltB64: string }>({ type: 'SYNC_PREPARE_E2E', passphrase }, { quiet: true }).then((res) => { if (mine === asked.current) setPrepared(res); }, (err: Error) => { if (mine === asked.current) setE2eError(err.message); });
    },
    confirmE2e: () => {
      if (!prepared) return;
      setBusy('e2e');
      void rpc({ type: 'SYNC_SET_E2E', enabled: true, ...prepared }, { quiet: true }).then(() => { setSetup(false); setPrepared(null); showToast({ message: 'Encryption is on. Your library is being sent again, encrypted.' }); }, (err: Error) => setE2eError(err.message)).finally(() => setBusy(null));
    },
    cancelE2e: () => { asked.current += 1; setSetup(false); setPrepared(null); setE2eError(undefined); },
    downloadRecoveryKey: () => { if (prepared) downloadText('tabla-recovery-key.txt', `Tabla recovery key\n\n${prepared.recoveryKey}\n\nKeep this somewhere safe. With it, a device can read your encrypted Tabla library without the passphrase.\n`); },
    unlock: (secret) => { setBusy('e2e'); void rpc({ type: 'SYNC_UNLOCK_E2E', secret }, { quiet: true }).then(() => showToast({ message: 'Sync unlocked on this device' }), () => undefined).finally(() => setBusy(null)); },
    revoke: (share) => void rpc({ type: 'REVOKE_SHARE', token: share.id }).then(() => { showToast({ message: `The link to “${share.title.length > 40 ? `${share.title.slice(0, 40)}…` : share.title}” no longer works` }); return loadShares(); }, () => undefined),
  };

  const status = rt.companion.status;
  const folder: MacFolderView = { companionRunning: rt.companion.state === 'connected', mode: status?.folderSync.mode ?? 'off', path: status?.folderSync.path, lastSyncedAt: status?.folderSync.lastSyncedAt };
  const e2e: E2eView = {
    state: sync.e2e.state === 'off' && setup ? 'setup' : sync.e2e.state, migration: sync.e2e.migration, encrypting: sync.e2e.encrypting, busy: busy === 'e2e',
    ...(prepared ? { recoveryKey: prepared.recoveryKey } : {}), ...(e2eError ?? sync.e2e.error ? { error: e2eError ?? sync.e2e.error } : {}),
  };
  return (
    <SyncSettingsView
      server={busy === 'server' ? { ...sync.server, state: 'testing' } : sync.server}
      drive={busy === 'drive' && sync.drive.state !== 'connected' ? { ...sync.drive, state: 'connecting' } : sync.drive}
      folder={folder} e2e={e2e} shares={sync.server.state === 'unset' ? [] : shares} serverSavedSeq={serverSavedSeq} error={error} on={on}
    />
  );
}
