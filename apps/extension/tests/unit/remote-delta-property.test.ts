import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SAVE_DEBOUNCE_MS, createHlcClock, stampPatch, toSyncItem, type TabRecord } from '@tabla/shared-schema';
import { installed, namedSpace, rpc, u, urls } from './harness';

// Whatever another device decided about the tabs of a Space that is open here (deleted, pointed at
// another page, or only at another fragment of the same page) must still stand after this window
// autosaves. The page on screen may stay on screen; it must never write itself back over the decision.
type Op = { tab: number; kind: 'tombstone' | 'readdress' | 'fragment' };
const op = fc.record({ tab: fc.integer({ min: 0, max: 3 }), kind: fc.constantFrom<Op['kind']>('tombstone', 'readdress', 'fragment') });

describe('remote changes to an open Space survive the next autosave', () => {
  it('for any mix of deletions, new addresses and fragment edits, from the server or the Mac app', async () => {
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 6 }), fc.constantFrom('server', 'native'), fc.boolean(), async (ops, source, parkFirst) => {
      const w = await installed();
      const { windowId, spaceId } = await namedSpace(w, 'Research', urls('paper', 4));
      if (parkFirst) {
        // The Space rests in the Vault while another one is on screen: the same must hold there.
        const other = await namedSpace(w, 'Other', urls('other', 2));
        await rpc(w.engine, { type: 'CLOSE_SPACE', spaceId: other.spaceId });
        await w.fx.settle();
        await w.engine.switchSpace(windowId, other.spaceId);
        await w.fx.settle();
        // Research's pages now rest in the Vault (or a parked group), no longer in a window of their own.
        expect(w.engine.vaultTabs.size + w.engine.parked.size).toBeGreaterThan(0);
      }
      const tabs = await w.engine.lib.tabsOf(spaceId);
      const remote = createHlcClock('otherdev', () => w.fx.clock.t + 60_000);
      const decided = new Map<string, TabRecord>();
      const items = ops.map((o, n) => {
        const base = decided.get(tabs[o.tab]!.id) ?? tabs[o.tab]!;
        const url = o.kind === 'readdress' ? u(`moved/${n}`) : `${base.url.split('#')[0]}#section-${n}`;
        const next = stampPatch(base, o.kind === 'tombstone' ? { state: 2 } : { url, title: `remote ${n}` }, remote.tick());
        decided.set(base.id, next);
        return toSyncItem('tabs', next);
      });
      await w.engine.applyRemoteDelta(items, { syncBackendKey: source });
      await w.fx.settle();
      // Autosave, the way it happens: a tab event, the debounce, and an explicit save of every window.
      for (const id of w.engine.bindings.keys()) { await w.fx.userOpenTab(id, u(`local/${id}`)); }
      await w.fx.advance(SAVE_DEBOUNCE_MS + 100);
      for (const id of [...w.engine.bindings.keys()]) await w.engine.saveWindow(id, 'test', true);
      await w.fx.settle();
      for (const [id, want] of decided) {
        const now = (await w.engine.lib.get('tabs', id))!;
        expect(now.state, `${want.state === 2 ? 'a deleted tab came back' : 'a remote tab was removed'}`).toBe(want.state);
        if (want.state === 0) expect(now.url).toBe(want.url);
      }
      expect(windowId).toBeGreaterThan(0);
    }), { numRuns: 25 });
  }, 60_000);
});
