import type { AiAction, AiProviderName, AiView } from '@tabla/shared-schema';

/** Which providers can do which action. Jev only picks from choices, so it never names or reorganizes. */
export const PROVIDER_ACTIONS: Record<AiProviderName, readonly AiAction[]> = {
  'apple-intelligence': ['suggestName', 'classify', 'moves', 'reorganize'],
  anthropic: ['suggestName', 'classify', 'moves', 'reorganize'],
  jev: ['classify', 'moves'],
};
/** Free and on the Mac first; a paid key only when the Mac app cannot do it. */
const ORDER: AiProviderName[] = ['apple-intelligence', 'anthropic', 'jev'];
export const ALL_ACTIONS: AiAction[] = ['suggestName', 'classify', 'moves', 'reorganize'];

export interface ProviderSet { appleIntelligence: boolean; anthropic: boolean; jev: boolean }

/** The provider that would run `action` now, or undefined when none can. */
export function providerFor(action: AiAction, available: ProviderSet): AiProviderName | undefined {
  const has: Record<AiProviderName, boolean> = { 'apple-intelligence': available.appleIntelligence, anthropic: available.anthropic, jev: available.jev };
  return ORDER.find((p) => has[p] && PROVIDER_ACTIONS[p].includes(action));
}

export function capabilityMap(available: ProviderSet): AiView['can'] {
  const can: AiView['can'] = {};
  for (const action of ALL_ACTIONS) { const p = providerFor(action, available); if (p) can[action] = p; }
  return can;
}

/** Only the on-Mac model may run unasked: nothing that costs money ever runs in the background. */
export const mayRunUnasked = (provider: AiProviderName | undefined): boolean => provider === 'apple-intelligence';

/** What to tell someone whose providers cannot do `action`. */
export function missingFor(action: AiAction, available: ProviderSet): string {
  const label = action === 'suggestName' ? 'Suggest name' : action === 'reorganize' ? 'Reorganize' : action === 'classify' ? 'Classify' : 'Move suggestions';
  if (action === 'suggestName' || action === 'reorganize') {
    return available.jev ? `${label} needs the Mac app or a Claude key. Jev can classify and move tabs, not write names.` : `${label} needs the Mac app or a Claude key`;
  }
  return `${label} needs the Mac app, a Claude key or a Jev key`;
}
