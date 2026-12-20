import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { TabRecord } from '@tabla/shared-schema';
import { assignWindows, isMassShrink, isRebindMatch, mergeOrder, multisetIntersection, pickMaterialized, planReconcile, scoreMatch, tabKey } from '../../src/engine/pure';

const keys = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => tabKey(false, `https://example.com/${prefix}/${i}`));
const rec = (id: string, url: string, pinned = false) => ({ id, url, pinned, state: 0 }) as unknown as TabRecord;

describe('re-bind scoring', () => {
  it('a single dragged-out tab never claims a 10-tab Space', () => {
    const space = keys('a', 10);
    const s = scoreMatch([space[0]!], space);
    expect(s).toEqual({ overlap: 1, containment: 1, coverage: 0.1 });
    expect(isRebindMatch(s, 10, 0.5)).toBe(false);
  });

  it('a one-tab Space can be reclaimed by its one tab', () => {
    expect(isRebindMatch(scoreMatch(keys('a', 1), keys('a', 1)), 1, 0.8)).toBe(true);
  });

  it('needs the window to be mostly the Space and the Space mostly in the window', () => {
    const space = keys('a', 10);
    expect(isRebindMatch(scoreMatch([...space, ...keys('x', 1)], space), 10, 0.5)).toBe(true); // 10/11 containment
    expect(isRebindMatch(scoreMatch([...space.slice(0, 4), ...keys('x', 2)], space), 10, 0.5)).toBe(false); // containment 0.67, coverage 0.4
    expect(isRebindMatch(scoreMatch(space.slice(0, 5), space), 10, 0.5)).toBe(true);
    // Containment alone: six of the Space's tabs but four strangers (0.6 of the window).
    expect(scoreMatch([...space.slice(0, 6), ...keys('x', 4)], space)).toEqual({ overlap: 6, containment: 0.6, coverage: 0.6 });
    expect(isRebindMatch(scoreMatch([...space.slice(0, 6), ...keys('x', 4)], space), 10, 0.5)).toBe(false);
    // Overlap alone: two tabs of a four-tab Space pass both ratios but are too few to trust.
    expect(scoreMatch(space.slice(0, 2), space.slice(0, 4))).toEqual({ overlap: 2, containment: 1, coverage: 0.5 });
    expect(isRebindMatch(scoreMatch(space.slice(0, 2), space.slice(0, 4)), 4, 0.5)).toBe(false);
    expect(isRebindMatch(scoreMatch(space.slice(0, 5), space), 10, 0.8)).toBe(false); // post-boot is stricter
  });

  it('lazy restart: a window holding only the loaded part of a 31/40/78-tab Space still matches it', () => {
    for (const total of [31, 40, 78]) {
      const all = Array.from({ length: total }, (_, i) => `t${i}`);
      const { load, defer } = pickMaterialized(all.map((id) => ({ id })), `t${Math.floor(total / 2)}`, 30, 15);
      expect(load).toHaveLength(16);
      expect(load.length + defer.length).toBe(total);
      const loadedKeys = load.map((id) => tabKey(false, `https://example.com/${id}`));
      expect(assignWindows([{ id: 1, keys: loadedKeys }], [{ id: 's', keys: loadedKeys }], 0.5).get(1)).toBe('s');
    }
  });

  it('assigns windows to Spaces one-to-one, best overlap first', () => {
    const a = keys('a', 6);
    const b = [...a.slice(0, 5), ...keys('b', 1)]; // Space B shares five tabs with A
    const out = assignWindows([{ id: 1, keys: a }, { id: 2, keys: b }], [{ id: 'A', keys: a }, { id: 'B', keys: b }], 0.5);
    expect([...out]).toEqual([[1, 'A'], [2, 'B']]);
    // Two identical windows compete for one Space: only one gets it.
    const dup = assignWindows([{ id: 1, keys: a }, { id: 2, keys: a }], [{ id: 'A', keys: a }], 0.5);
    expect(dup.size).toBe(1);
  });

  it('property: an assignment never reuses a window or a Space', () => {
    const arb = fc.array(fc.array(fc.integer({ min: 0, max: 12 }), { maxLength: 8 }), { maxLength: 6 });
    fc.assert(fc.property(arb, arb, (ws, ss) => {
      const toKeys = (xs: number[]) => xs.map((x) => `n|https://example.com/${x}`);
      const out = assignWindows(ws.map((k, i) => ({ id: i, keys: toKeys(k) })), ss.map((k, i) => ({ id: `s${i}`, keys: toKeys(k) })), 0.5);
      expect(new Set(out.values()).size).toBe(out.size);
      for (const [w, s] of out) expect(multisetIntersection(toKeys(ws[w]!), toKeys(ss[Number(s.slice(1))]!))).toBeGreaterThan(0);
    }));
  });
});

describe('mass-shrink guard', () => {
  it('trips on 30% or more than 20 unexplained losses, whatever the size of the Space', () => {
    expect(isMassShrink(22, 21)).toBe(true);
    expect(isMassShrink(20, 6)).toBe(true);
    expect(isMassShrink(100, 21)).toBe(true);
    expect(isMassShrink(100, 20)).toBe(false);
    expect(isMassShrink(10, 2)).toBe(false);
    expect(isMassShrink(10, 3)).toBe(true);
    expect(isMassShrink(4, 2)).toBe(true); // small Spaces are covered too
    expect(isMassShrink(4, 1)).toBe(false);
    expect(isMassShrink(0, 0)).toBe(false);
  });
});

describe('planReconcile', () => {
  const records = [rec('r1', 'https://example.com/1'), rec('r2', 'https://example.com/2'), rec('r3', 'https://example.com/3'), rec('r4', 'https://example.com/4')];
  const live = (chromeId: number, url: string, pinned = false) => ({ chromeId, url, title: url, pinned });

  it('keeps known ids paired even after navigation, adds new tabs, removes closed ones', () => {
    const plan = planReconcile([live(1, 'https://example.com/1-navigated'), live(9, 'https://example.com/new')], records.slice(0, 2), { 1: 'r1', 2: 'r2' }, new Set());
    expect(plan.pairs.map((p) => p.recordId)).toEqual(['r1', null]);
    expect(plan.removed).toEqual(['r2']);
    expect(plan.loadedBefore).toBe(2);
  });

  it('never counts not-loaded tabs as removed', () => {
    const plan = planReconcile([live(1, 'https://example.com/1')], records, { 1: 'r1' }, new Set(['r3', 'r4']));
    expect(plan.removed).toEqual(['r2']);
    expect(plan.loadedBefore).toBe(2);
  });

  it('re-pairs by pinned state and address when ids are unknown (after a restart)', () => {
    const plan = planReconcile([live(51, 'https://example.com/2'), live(52, 'https://example.com/1'), live(53, 'https://example.com/1')], records.slice(0, 2), {}, new Set());
    expect(plan.pairs.map((p) => p.recordId)).toEqual(['r2', 'r1', null]);
    expect(plan.removed).toEqual([]);
  });

  it('property: every record is paired at most once and removed ones are never paired', () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 10 }), fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 10 }), (liveN, recN) => {
      const recs = recN.map((n, i) => rec(`r${i}`, `https://example.com/${n}`));
      const plan = planReconcile(liveN.map((n, i) => live(i, `https://example.com/${n}`)), recs, {}, new Set());
      const paired = plan.pairs.map((p) => p.recordId).filter((x): x is string => !!x);
      expect(new Set(paired).size).toBe(paired.length);
      expect(plan.removed.some((id) => paired.includes(id))).toBe(false);
      expect(paired.length + plan.removed.length).toBe(recs.length);
    }));
  });
});

describe('ordering', () => {
  it('keeps not-loaded tabs after the tab they used to follow', () => {
    expect(mergeOrder(['b', 'a', 'new'], ['a', 'd1', 'b', 'd2', 'c'], new Set(['d1', 'd2']))).toEqual(['b', 'd2', 'a', 'd1', 'new']);
    expect(mergeOrder(['a'], ['d0', 'a'], new Set(['d0']))).toEqual(['d0', 'a']);
  });

  it('property: merged order holds every loaded and not-loaded tab exactly once', () => {
    fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { maxLength: 20 }), fc.integer({ min: 0, max: 20 }), (ids, cut) => {
      const prev = ids.map(String);
      const deferred = new Set(prev.slice(0, cut));
      const liveOrder = prev.filter((x) => !deferred.has(x)).reverse();
      const out = mergeOrder(liveOrder, prev, deferred);
      expect([...out].sort()).toEqual([...prev].sort());
      expect(out.filter((x) => !deferred.has(x))).toEqual(liveOrder);
    }));
  });

  it('loads everything for a small Space and a window around the active tab for a big one', () => {
    const ids = Array.from({ length: 78 }, (_, i) => `t${i}`);
    const cand = ids.map((id) => ({ id }));
    expect(pickMaterialized(cand.slice(0, 30), null, 30, 15)).toEqual({ load: ids.slice(0, 30), defer: [] });
    const first = pickMaterialized(cand, null, 30, 15);
    expect(first.load).toEqual(ids.slice(0, 16));
    const last = pickMaterialized(cand, 't77', 30, 15);
    expect(last.load).toEqual(ids.slice(62));
    expect(pickMaterialized(cand, 't40', 30, 15).load).toContain('t40');
  });

  it('never cuts a tab group or a Split View pair in two at the lazy cut-off', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `t${i}`);
    // Active tab t0 loads t0..t15. A group spans t14..t19 and a pair spans t15 and t16.
    const grouped = ids.map((id, i) => ({ id, ...(i >= 14 && i <= 19 ? { tabGroupId: 'G' } : {}), ...(i === 15 || i === 16 ? { splitViewPairId: 'P' } : {}) }));
    const { load, defer } = pickMaterialized(grouped, 't0', 30, 15);
    expect(load).toEqual(ids.slice(0, 20)); // the whole group came along, in saved order
    expect(defer).toEqual(ids.slice(20));
    // A pair on the edge brings its other half; a group that the pair reaches into comes too.
    const chained = ids.map((id, i) => ({ id, ...(i === 15 || i === 30 ? { splitViewPairId: 'P' } : {}), ...(i >= 30 && i <= 32 ? { tabGroupId: 'H' } : {}) }));
    expect(pickMaterialized(chained, 't0', 30, 15).load).toEqual([...ids.slice(0, 16), 't30', 't31', 't32']);
    // Clusters outside the window stay unloaded, whole.
    const far = ids.map((id, i) => ({ id, ...(i >= 40 && i <= 45 ? { tabGroupId: 'F' } : {}) }));
    expect(pickMaterialized(far, 't0', 30, 15).load).toEqual(ids.slice(0, 16));
  });

  it('property: a cluster is always loaded whole or not at all, and nothing is lost or repeated', () => {
    fc.assert(fc.property(fc.integer({ min: 31, max: 90 }), fc.array(fc.tuple(fc.nat(89), fc.integer({ min: 1, max: 6 })), { maxLength: 6 }), fc.nat(89), (n, groups, active) => {
      const tabs = Array.from({ length: n }, (_, i) => ({ id: `t${i}` } as { id: string; tabGroupId?: string }));
      groups.forEach(([start, len], g) => { for (let i = start; i < Math.min(n, start + len); i++) tabs[i]!.tabGroupId ??= `g${g}`; });
      const { load, defer } = pickMaterialized(tabs, `t${active % n}`, 30, 15);
      expect([...load, ...defer].sort()).toEqual(tabs.map((t) => t.id).sort());
      const loaded = new Set(load);
      for (const g of new Set(tabs.map((t) => t.tabGroupId).filter(Boolean))) {
        const members = tabs.filter((t) => t.tabGroupId === g);
        expect(new Set(members.map((t) => loaded.has(t.id))).size).toBe(1);
      }
    }));
  });
});
