import { useEffect, useState, type ReactNode } from 'react';
import { ANTHROPIC_MODELS, originPattern, type KoshaTestResult, type KoshaView, type SecretName } from '@tabla/shared-schema';
import { act } from '../context';
import { Icon, Toggle, clockTime, plural, relativeTime } from '../kit';
import { getState, rpc, showToast, useUi } from '../store';
import { saveSecret } from './secrets';
import { ANTHROPIC_MODEL_LABELS, Cap, StatusPill } from './views';

type Busy = null | SecretName | 'folder' | 'backup';
const KOSHA_STATUS: Record<KoshaView['state'] | 'testing', [string, 'ok' | 'err' | 'off' | 'busy']> = {
  unset: ['Not set up', 'off'], testing: ['Testing connection…', 'busy'], connected: ['Connected', 'ok'], unsupported: ['Not accepting Tabla', 'err'],
  unauthorized: ['Token rejected', 'err'], network: ['Cannot reach server', 'err'], permissionRemoved: ['Permission removed', 'err'],
};
const LOG_ACTION: Record<string, string> = { space_upsert: 'Synced', space_archive_items: 'Archived tabs', space_archive: 'Archived space', probe: 'Connection test' };

/** A password field for a key that is never shown again once saved: only that it is saved. */
function KeyField({ id, label, saved, savedLabel = 'Saved', placeholder, value, onChange }: { id: string; label: string; saved: boolean; savedLabel?: string; placeholder: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="fld"><label htmlFor={id}>{label}</label>
      <div className="inp"><input id={id} type="password" autoComplete="off" spellCheck={false} value={value} placeholder={saved ? 'Paste to replace' : placeholder} onChange={(e) => onChange(e.target.value)} />{saved && <span className="saved"><Icon name="check" />{savedLabel}</span>}</div>
    </div>
  );
}

const ErrText = ({ children }: { children: ReactNode }) => <p className="err-text" role="alert" style={{ display: 'flex', gap: 6 }}><Icon name="alert" sm />{children}</p>;

/** Settings → AI & Integrations: three stacked sections, each with its status in the heading. */
export function AiIntegrations({ focusLog }: { focusLog?: boolean }) {
  const rt = useUi((x) => x.runtime)!;
  const knowledgeSpaces = useUi((x) => [...x.spaces.values()].filter((sp) => sp.spaceKind === 'knowledge' && sp.state === 0).length);
  const [busy, setBusy] = useState<Busy>(null);
  const [koshaUrl, setKoshaUrl] = useState(rt.kosha.url);
  const [koshaToken, setKoshaToken] = useState('');
  const [anthropicKey, setAnthropicKey] = useState('');
  const [jevKey, setJevKey] = useState('');
  const [errors, setErrors] = useState<Partial<Record<SecretName, string>>>({});
  const [tested, setTested] = useState<KoshaTestResult | null>(null);
  // The address shown follows what is saved until the person starts typing a different one.
  useEffect(() => { setKoshaUrl((cur) => (cur === '' ? rt.kosha.url : cur)); }, [rt.kosha.url]);
  // Opening this page asks the worker to look again at what the Mac app holds (a key saved or removed there).
  useEffect(() => { void rpc({ type: 'GET_SECRET_STATUS' }, { quiet: true }).catch(() => undefined); }, [rpc]);

  const companion = rt.companion;
  const status = companion.status;
  const connected = companion.state === 'connected' && !!status;
  const freeAi = connected && status.capabilities.foundationModels;
  const removed = new Set(rt.ai.permissionRemoved);
  const deps = { request: (origins: string[]) => chrome.permissions.request({ origins }), send: (req: Parameters<typeof rpc>[0]) => rpc(req, { quiet: true }) };

  // Each save handler calls saveSecret as its first statement: it asks the browser for the site
  // while the click is still being handled, before anything is awaited.
  const onSaveKey = (name: 'anthropic' | 'jev', value: string, clear: () => void) => {
    const saving = saveSecret(deps, name, value);
    setBusy(name);
    setErrors((e) => ({ ...e, [name]: undefined }));
    void saving.then((r) => { setBusy(null); if (r.ok) { clear(); showToast({ message: name === 'anthropic' ? 'Claude key saved' : 'Jev key saved' }); } else setErrors((e) => ({ ...e, [name]: r.message })); });
  };
  const onSaveKosha = () => {
    // A saved token is kept only while the address still names the same server. For another server a new token must be typed:
    // the old one is never sent there.
    const saving = koshaToken.trim() || needsToken
      ? saveSecret(deps, 'kosha', koshaToken.trim(), koshaUrl)
      : saveSecret({ ...deps, send: () => rpc({ type: 'UPDATE_SETTINGS', patch: { koshaUrl: koshaUrl.trim() } }, { quiet: true }) }, 'kosha', 'unchanged', koshaUrl);
    setBusy('kosha');
    setTested(null);
    setErrors((e) => ({ ...e, kosha: undefined }));
    void saving.then(async (r) => {
      if (!r.ok) { setBusy(null); setErrors((e) => ({ ...e, kosha: r.message })); return; }
      setKoshaToken('');
      try { setTested(await rpc<KoshaTestResult>({ type: 'KOSHA_TEST_CONNECTION' }, { quiet: true })); } catch (err) { setErrors((e) => ({ ...e, kosha: (err as Error).message })); }
      setBusy(null);
    });
  };
  const remove = (name: SecretName) => void rpc({ type: 'SAVE_SECRET_CONFIG', name, value: null }).catch(() => undefined);
  const folder = async (mode: 'off' | 'icloud' | 'choose') => { setBusy('folder'); try { await rpc({ type: 'CONFIGURE_FOLDER_SYNC', mode }); } catch { /* shown as a toast */ } setBusy(null); };

  // A token is for one server (scheme, host and port): any other address needs its own.
  const originOf = (url: string) => { try { return new URL(url).origin; } catch { return undefined; } };
  const inMac = rt.ai.keysInMacApp;
  const needsToken = !rt.kosha.tokenSaved || originOf(koshaUrl.trim()) !== originOf(rt.kosha.url);
  const koshaState: KoshaView['state'] | 'testing' = busy === 'kosha' ? 'testing' : rt.kosha.state;
  const [koshaLabel, koshaTone] = KOSHA_STATUS[koshaState];
  const koshaHost = rt.kosha.url.replace(/^https?:\/\//, '') || 'the server';
  const koshaNote: Partial<Record<typeof koshaState, ReactNode>> = {
    unsupported: <>This Kosha server does not accept Tabla yet. Update Kosha, then press Save and test. Syncing is paused until then.</>,
    unauthorized: <>Kosha rejected the token. Paste a new token and save again.</>,
    network: <>Could not reach {koshaHost}. Check that the server is running.</>,
    permissionRemoved: <>Permission removed: the browser no longer lets Tabla reach {koshaHost}. Press Save and test to allow it again.</>,
  };
  const folderSync = status?.folderSync;

  return (
    <>
      <h3>AI &amp; Integrations</h3>

      <section className="isec" aria-labelledby="sec-mac">
        <div className="isec-h"><h4 id="sec-mac"><Icon name="monitor" />Mac app</h4>{connected ? <StatusPill tone="ok">Connected · {plural(status.profiles, 'profile')}</StatusPill> : companion.state === 'connecting' ? <StatusPill tone="busy">Starting…</StatusPill> : <StatusPill tone="off">Not running</StatusPill>}</div>
        {connected ? (
          <div className="caps" aria-label="What the Mac app adds">
            <Cap on={status.capabilities.foundationModels}>Apple Intelligence</Cap>
            <Cap on={status.capabilities.localEmbeddings}>{status.embeddings.total > status.embeddings.indexed && status.capabilities.localEmbeddings ? 'Semantic search · indexing…' : 'Semantic search'}</Cap>
            <Cap on>Native backups</Cap>
          </div>
        ) : (
          <p className="hint">Tabla works without it. With Tabla Companion running on this Mac, naming, tidying and search by meaning run on your Mac for free, and backups also go to Application Support.</p>
        )}
        {connected && (
          <div className="fld"><label>Backups on this Mac</label>
            <span className="hint">{status.nativeBackup.lastAt ? `Last written ${relativeTime(status.nativeBackup.lastAt)}, hourly, beside the Downloads backup.` : 'Written hourly to Application Support, beside the Downloads backup.'}</span>
            <div className="btnrow"><button className="btn" disabled={busy === 'backup'} onClick={async () => { setBusy('backup'); try { await rpc({ type: 'COMPANION_BACKUP_NOW' }); showToast({ message: 'Backed up on this Mac' }); } catch { /* shown as a toast */ } setBusy(null); }}>{busy === 'backup' ? <><span className="spin" />Backing up…</> : 'Back up now'}</button></div>
          </div>
        )}
        <div className="fld"><label>Two-way folder sync</label>
          {!folderSync || folderSync.mode === 'off'
            ? <span className="hint">Off. Keeps this library in step with your other Macs through a folder you pick.</span>
            : <div className="inp ro" style={{ overflow: 'hidden' }}><Icon name={folderSync.mode === 'icloud' ? 'globe' : 'file'} sm /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={folderSync.path}>{folderSync.path}</span></div>}
          {folderSync && folderSync.mode !== 'off' && <span className="hint">{folderSync.error ?? (folderSync.lastSyncedAt ? `Last synced ${relativeTime(folderSync.lastSyncedAt)}` : 'Not synced yet')}</span>}
          <div className="btnrow">
            <button className="btn" disabled={!connected || busy === 'folder'} onClick={() => void folder('choose')}>Choose folder…</button>
            <button className="btn" disabled={!connected || busy === 'folder' || !status.capabilities.icloudAvailable} title={connected && !status.capabilities.icloudAvailable ? 'iCloud Drive is not set up on this Mac' : undefined} onClick={() => void folder('icloud')}>Use iCloud Drive</button>
            {folderSync && folderSync.mode !== 'off' && <button className="btn ghost" disabled={busy === 'folder'} onClick={() => void folder('off')}>Turn off</button>}
          </div>
          {!connected && <span className="hint">Start the Mac app to choose a folder.</span>}
        </div>
      </section>

      <section className="isec" aria-labelledby="sec-kosha">
        <div className="isec-h"><h4 id="sec-kosha"><Icon name="library" />Kosha knowledge library</h4><StatusPill tone={koshaTone}>{koshaLabel}</StatusPill></div>
        <div className="row2">
          <div className="fld"><label htmlFor="kurl">Server address</label><div className="inp"><input id="kurl" value={koshaUrl} placeholder="https://kosha.example.com" spellCheck={false} autoComplete="off" onChange={(e) => setKoshaUrl(e.target.value)} /></div></div>
          <KeyField id="ktok" label="Access token" saved={rt.kosha.tokenSaved && !needsToken} placeholder="Paste your Kosha token" value={koshaToken} onChange={setKoshaToken} />
        </div>
        {errors.kosha ? <ErrText>{errors.kosha}</ErrText> : koshaNote[koshaState] ? <ErrText>{koshaNote[koshaState]}</ErrText> : tested?.state === 'connected' ? <p className="hint">Connected. Knowledge spaces will be mirrored.</p> : null}
        <div className="btnrow">
          <button className="btn primary" disabled={busy === 'kosha' || !koshaUrl.trim() || (!koshaToken.trim() && needsToken)} onClick={onSaveKosha}>{busy === 'kosha' ? <><span className="spin" />Testing connection…</> : 'Save and test'}</button>
          {rt.kosha.tokenSaved && <button className="btn ghost" onClick={() => remove('kosha')}>Remove token</button>}
        </div>
        <div className="line" style={{ borderBottom: 0, paddingBottom: 0 }}>
          <div className="tx">Sync Knowledge spaces<span>{plural(knowledgeSpaces, 'Knowledge space')}. A tab you add shows up in Kosha; one you close is archived there. Nothing done in Kosha closes a tab here.</span></div>
          <Toggle on={rt.kosha.autoSync && rt.kosha.state === 'connected'} disabled={rt.kosha.state !== 'connected'} onChange={(v) => act.settings({ koshaAutoSync: v })} label="Sync Knowledge spaces" />
        </div>
        {rt.kosha.state !== 'unset' && (
          <details className="more-log" open={focusLog || undefined} id="kosha-log">
            <summary><Icon name="down" sm />Recent syncs{rt.kosha.pending > 0 ? ` · ${rt.kosha.pending} waiting` : ''}</summary>
            {rt.kosha.log.length === 0 ? <p className="hint" style={{ marginTop: 8 }}>No syncs yet</p> : (
              <table className="klog" style={{ marginTop: 6 }}><tbody>{rt.kosha.log.map((r, i) => (
                <tr key={`${r.at}-${i}`}><td className="num" title={clockTime(r.at)}>{relativeTime(r.at)}</td><td title={r.spaceTitle}>{r.spaceTitle}</td><td>{LOG_ACTION[r.kind] ?? r.kind}</td>
                  <td className={`r ${r.status === 'error' ? 'bad' : ''}`} title={r.error}>{r.status === 'ok' ? (r.kind === 'probe' ? 'OK' : plural(r.count, 'tab')) : r.status === 'retry' ? 'Will retry' : r.error ?? 'Failed'}</td></tr>
              ))}</tbody></table>
            )}
          </details>
        )}
      </section>

      <section className="isec" aria-labelledby="sec-ai">
        <div className="isec-h"><h4 id="sec-ai"><Icon name="sparkles" />Your own AI keys</h4>{rt.ai.providers.anthropic || rt.ai.providers.jev ? <StatusPill tone="ok">{[rt.ai.providers.anthropic && 'Claude', rt.ai.providers.jev && 'Jev'].filter(Boolean).join(' and ')} saved</StatusPill> : removed.has('anthropic') || removed.has('jev') ? <StatusPill tone="err">Permission removed</StatusPill> : <StatusPill tone="off">None</StatusPill>}</div>
        <div className="row2">
          <KeyField id="akey" label="Anthropic API key" saved={rt.ai.providers.anthropic || removed.has('anthropic')} savedLabel={inMac.anthropic ? 'Saved in the Mac app' : 'Saved'} placeholder="sk-ant-…" value={anthropicKey} onChange={setAnthropicKey} />
          <div className="fld"><label htmlFor="amodel">Claude model</label><div className="inp"><select id="amodel" value={rt.ai.anthropicModel} disabled={inMac.anthropic} onChange={(e) => act.settings({ anthropicModel: e.target.value })}>{ANTHROPIC_MODELS.map((m) => <option key={m} value={m}>{ANTHROPIC_MODEL_LABELS[m] ?? m}</option>)}</select></div></div>
        </div>
        <p className="disc"><Icon name="info" sm />Tab titles and URLs are sent to api.anthropic.com only when you click an AI action. Model: {rt.ai.anthropicModel}.{inMac.anthropic && <> This key is kept by the Mac app, which uses that model; change or remove it in the Mac app, under API keys. A key saved here is used instead, with the model you choose.</>}</p>
        {errors.anthropic ? <ErrText>{errors.anthropic}</ErrText> : removed.has('anthropic') ? <ErrText>Permission removed: the browser no longer lets Tabla reach api.anthropic.com. Save the key again to allow it.</ErrText> : null}
        <div className="btnrow"><button className="btn primary" disabled={busy === 'anthropic' || !anthropicKey.trim()} onClick={() => onSaveKey('anthropic', anthropicKey.trim(), () => setAnthropicKey(''))}>{busy === 'anthropic' ? <><span className="spin" />Saving…</> : 'Save Claude key'}</button>{((rt.ai.providers.anthropic && !inMac.anthropic) || removed.has('anthropic')) && <button className="btn ghost" onClick={() => remove('anthropic')}>Remove</button>}</div>
        <KeyField id="jkey" label="TypeSafe Jev API key" saved={rt.ai.providers.jev || removed.has('jev')} savedLabel={inMac.jev ? 'Saved in the Mac app' : 'Saved'} placeholder="Paste your Jev key" value={jevKey} onChange={setJevKey} />
        <p className="disc"><Icon name="info" sm />Sent to api.typesafe.ai (jev-latest) only when you click an AI action. Supports Space classification and tab moves; it cannot write names.{inMac.jev && <> This key is kept by the Mac app; change or remove it there, under API keys.</>}</p>
        {errors.jev ? <ErrText>{errors.jev}</ErrText> : removed.has('jev') ? <ErrText>Permission removed: the browser no longer lets Tabla reach api.typesafe.ai. Save the key again to allow it.</ErrText> : null}
        <div className="btnrow"><button className="btn primary" disabled={busy === 'jev' || !jevKey.trim()} onClick={() => onSaveKey('jev', jevKey.trim(), () => setJevKey(''))}>{busy === 'jev' ? <><span className="spin" />Saving…</> : 'Save Jev key'}</button>{((rt.ai.providers.jev && !inMac.jev) || removed.has('jev')) && <button className="btn ghost" onClick={() => remove('jev')}>Remove</button>}</div>
        <div className="line" style={{ borderBottom: 0, paddingBottom: 0 }}>
          <div className="tx">Classify spaces automatically<span>{freeAi ? 'Runs free on this Mac with Apple Intelligence, one space at a time while you are idle.' : 'Needs the Mac app. Your own keys are used only when you click an AI action.'}</span></div>
          <Toggle on={rt.settings.autoClassifySpaces && freeAi} disabled={!freeAi} onChange={(v) => act.settings({ autoClassifySpaces: v })} label="Classify spaces automatically" />
        </div>
      </section>
    </>
  );
}

/** How many Knowledge spaces exist, for callers outside React. */
export const knowledgeSpaceCount = () => [...getState().spaces.values()].filter((x) => x.spaceKind === 'knowledge' && x.state === 0).length;
