import { useEffect, useState } from 'react';
import { SHARE_DEFAULT_TTL_DAYS, type ShareCreated } from '@tabla/shared-schema';
import { useUiCtx } from '../context';
import { copyText } from '../kit';
import { RpcFailure, rpc, useUi } from '../store';
import { ShareModalView, type ShareExpiry, type ShareStatus } from './views';

/**
 * Share space…: opened from the Space ⋮ menu. One Space at a time, 30 days and no passcode unless
 * the person changes them. The link, with its key, is shown once here and kept nowhere.
 */
export function ShareModal({ spaceId }: { spaceId: string }) {
  const ui = useUiCtx();
  const space = useUi((x) => x.spaces.get(spaceId));
  const tabCount = useUi((x) => { let n = 0; for (const t of x.tabs.values()) if (t.spaceId === spaceId && t.state === 0) n += 1; return n; });
  const serverState = useUi((x) => x.runtime?.sync?.server.state ?? 'unset');
  const [expiryDays, setExpiryDays] = useState<ShareExpiry>(SHARE_DEFAULT_TTL_DAYS as ShareExpiry);
  const [passcode, setPasscode] = useState(false);
  const [passcodeText, setPasscodeText] = useState('');
  const [phase, setPhase] = useState<'idle' | 'creating' | 'created' | 'tooLarge' | 'error'>('idle');
  const [made, setMade] = useState<ShareCreated>();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  // Another window can remove tabs while this dialog stays open: let the user try again.
  useEffect(() => { setPhase((p) => (p === 'tooLarge' ? 'idle' : p)); }, [tabCount]);
  if (!space) return null;

  const status: ShareStatus = phase === 'created' || phase === 'creating' || phase === 'tooLarge' || phase === 'error' ? phase : serverState === 'unset' ? 'noServer' : tabCount === 0 ? 'empty' : 'idle';
  const create = async () => {
    setPhase('creating');
    setError(undefined);
    try {
      const res = await rpc<ShareCreated>({ type: 'CREATE_SHARE', spaceId, expiresInDays: expiryDays === 0 ? null : expiryDays, ...(passcode ? { passcode: passcodeText } : {}) }, { quiet: true });
      setMade(res);
      setPhase('created');
    } catch (err) {
      setError((err as Error).message);
      setPhase(err instanceof RpcFailure && err.code === 'TOO_LARGE' ? 'tooLarge' : 'error');
    }
  };
  const settings = () => ui.open({ kind: 'settings', tab: 'Sync & Sharing' });
  return (
    <ShareModalView
      space={{ title: space.title, color: `var(--sp-${space.color})`, tabCount }}
      status={status} expiryDays={expiryDays} passcode={passcode} passcodeText={passcodeText} link={made?.link} copied={copied} expiresAt={made?.expiresAt} error={error}
      onClose={() => ui.open(null)}
      // A changed choice clears an earlier refusal: the next try is a new request.
      onExpiry={(d) => { setExpiryDays(d); if (phase === 'error') setPhase('idle'); }}
      onPasscode={(on) => { setPasscode(on); if (!on) setPasscodeText(''); if (phase === 'error') setPhase('idle'); }}
      onPasscodeText={setPasscodeText}
      onCreate={() => void create()}
      onCopy={() => { if (made) { setError(undefined); void copyText(made.link).then(() => setCopied(true), () => setError('Could not copy. Select the link and copy it yourself.')); } }}
      onManage={settings} onSetUp={settings}
    />
  );
}
