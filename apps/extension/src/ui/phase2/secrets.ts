import { originPattern, type SecretName, type SecretStatus, type SwRpcRequest } from '@tabla/shared-schema';

/** The site each kind of key is sent to. Kosha's is whatever address the person typed. */
const FIXED: Partial<Record<SecretName, string>> = { anthropic: 'https://api.anthropic.com/*', jev: 'https://api.typesafe.ai/*' };

export type SaveOutcome = { ok: true; status: SecretStatus } | { ok: false; reason: 'bad-address' | 'denied' | 'failed'; message: string };

export interface SaveDeps {
  /** chrome.permissions.request: only works while the click that called it is still being handled. */
  request(origins: string[]): Promise<boolean>;
  send(req: SwRpcRequest): Promise<unknown>;
}

/**
 * Saves a key or token. The browser's permission prompt for the site is asked for first, as the
 * very first thing this function does and before anything is awaited: Chrome only shows the prompt
 * from inside a click, and a click's privilege does not survive an await or a message to the
 * service worker. Only once the person has allowed the site is the key sent on to be stored.
 */
export function saveSecret(deps: SaveDeps, name: SecretName, value: string, koshaUrl?: string): Promise<SaveOutcome> {
  const pattern = name === 'kosha' ? originPattern((koshaUrl ?? '').trim()) : FIXED[name]!;
  if (!pattern) return Promise.resolve({ ok: false, reason: 'bad-address', message: 'Enter an address that starts with https:// (http:// only for a server on this Mac).' });
  const asked = deps.request([pattern]);
  return asked.then(async (granted): Promise<SaveOutcome> => {
    if (!granted) return { ok: false, reason: 'denied', message: `Tabla was not allowed to reach ${pattern.replace(/^https?:\/\/|\/\*$/g, '')}, so nothing was saved.` };
    try {
      const status = (await deps.send({ type: 'SAVE_SECRET_CONFIG', name, value, ...(name === 'kosha' ? { koshaUrl: (koshaUrl ?? '').trim() } : {}) })) as SecretStatus;
      return { ok: true, status };
    } catch (err) {
      return { ok: false, reason: 'failed', message: (err as Error)?.message ?? 'The key could not be saved.' };
    }
  }, (): SaveOutcome => ({ ok: false, reason: 'denied', message: 'The browser did not show the permission prompt. Click Save again.' }));
}
