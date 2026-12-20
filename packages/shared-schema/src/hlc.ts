import { LOCAL_ONLY_FIELD_NAMES } from './constants';

// Hybrid logical clock: "<epochMs_13>:<counter_4hex>:<deviceId_8>". Fixed width, so plain string
// comparison orders timestamps by time, then counter, then device (the deterministic tie-break).

export type HlcTimestamp = string;

const HLC_RE = /^(\d{13}):([0-9a-f]{4}):([0-9a-z]{8})$/;

export function isHlc(value: unknown): value is HlcTimestamp {
  return typeof value === 'string' && HLC_RE.test(value);
}

export function formatHlc(epochMs: number, counter: number, deviceId8: string): HlcTimestamp {
  return `${String(epochMs).padStart(13, '0')}:${counter.toString(16).padStart(4, '0')}:${deviceId8}`;
}

export function parseHlc(hlc: HlcTimestamp): { epochMs: number; counter: number; deviceId: string } {
  const m = HLC_RE.exec(hlc);
  if (!m) throw new Error(`Invalid HLC: ${hlc}`);
  return { epochMs: Number(m[1]), counter: parseInt(m[2]!, 16), deviceId: m[3]! };
}

export function compareHlc(a: HlcTimestamp | undefined, b: HlcTimestamp | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return -1;
  if (b === undefined) return 1;
  return a < b ? -1 : 1;
}

export function maxHlc(a: HlcTimestamp | undefined, b: HlcTimestamp | undefined): HlcTimestamp | undefined {
  return compareHlc(a, b) >= 0 ? a : b;
}

export interface HlcClock {
  /** A timestamp strictly greater than every one this clock has issued or received. */
  tick(): HlcTimestamp;
  /** Fold in a timestamp seen from another device so later ticks sort after it. */
  receive(remote: HlcTimestamp): void;
  last(): HlcTimestamp | undefined;
  /** The clock's whole state, to put back with `restore` when the work that ticked it was abandoned. */
  state(): HlcClockState;
  restore(state: HlcClockState): void;
}
export interface HlcClockState { lastMs: number; counter: number; last: HlcTimestamp | undefined }

export function createHlcClock(deviceId8: string, now: () => number = Date.now, seed?: HlcTimestamp): HlcClock {
  let lastMs = 0;
  let counter = 0;
  let last: HlcTimestamp | undefined;
  const absorb = (hlc: HlcTimestamp) => {
    const p = parseHlc(hlc);
    if (p.epochMs > lastMs || (p.epochMs === lastMs && p.counter > counter)) {
      lastMs = p.epochMs;
      counter = p.counter;
    }
    // last() is the high-water mark of everything issued or seen, so it survives a restart
    // (seed) and a restore (receive) even before the next local tick.
    if (compareHlc(hlc, last) > 0) last = hlc;
  };
  if (seed) absorb(seed);
  return {
    tick() {
      const wall = now();
      if (wall > lastMs) {
        lastMs = wall;
        counter = 0;
      } else if (counter >= 0xffff) {
        // Counter exhausted inside one millisecond: borrow the next millisecond.
        lastMs += 1;
        counter = 0;
      } else {
        counter += 1;
      }
      last = formatHlc(lastMs, counter, deviceId8);
      return last;
    },
    receive: absorb,
    last: () => last,
    state: () => ({ lastMs, counter, last }),
    restore(state) { ({ lastMs, counter, last } = state); },
  };
}

export interface HlcEntity {
  id: string;
  state: 0 | 1 | 2;
  hlc: HlcTimestamp;
  fieldHlcs: Record<string, HlcTimestamp>;
}

const META_FIELDS = new Set(['id', 'hlc', 'fieldHlcs', 'pushedHlcByBackend']);
/** Local-only fields are stored on the entity but take no part in clocks or merging. */
const isLocalOnly = (key: string) => LOCAL_ONLY_FIELD_NAMES.has(key);

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** True when applying `patch` would change at least one field. Lets a writer skip a no-op. */
export function patchChanges<T extends HlcEntity>(entity: T, patch: Partial<T>): boolean {
  return Object.entries(patch).some(([key, value]) => !META_FIELDS.has(key) && !sameValue((entity as Record<string, unknown>)[key], value));
}

/** True when `patch` would change a synced field, which is the only kind of change that needs a new clock. */
export function patchChangesSynced<T extends HlcEntity>(entity: T, patch: Partial<T>): boolean {
  return Object.entries(patch).some(([key, value]) => !META_FIELDS.has(key) && !isLocalOnly(key) && !sameValue((entity as Record<string, unknown>)[key], value));
}

/**
 * Apply a local edit: only fields whose value actually changes get a fresh field clock, so an
 * untouched field keeps losing to a newer remote edit of that field. A local-only field is written
 * without a clock; `hlc` is only used (and must be fresh) when a synced field changes.
 */
export function stampPatch<T extends HlcEntity>(entity: T, patch: Partial<T>, hlc: HlcTimestamp): T {
  const next = { ...entity, fieldHlcs: { ...entity.fieldHlcs } } as T;
  let changed = false;
  let synced = false;
  for (const [key, value] of Object.entries(patch)) {
    if (META_FIELDS.has(key)) continue;
    if (sameValue((entity as Record<string, unknown>)[key], value)) continue;
    (next as Record<string, unknown>)[key] = value;
    changed = true;
    if (isLocalOnly(key)) continue;
    next.fieldHlcs[key] = hlc;
    synced = true;
  }
  if (synced) next.hlc = hlc;
  return changed ? next : entity;
}

/** A brand-new entity: every synced field starts at the same clock. */
export function stampNew<T extends HlcEntity>(fields: Omit<T, 'hlc' | 'fieldHlcs'>, hlc: HlcTimestamp): T {
  const fieldHlcs: Record<string, HlcTimestamp> = {};
  for (const key of Object.keys(fields)) if (!META_FIELDS.has(key) && !isLocalOnly(key)) fieldHlcs[key] = hlc;
  return { ...fields, hlc, fieldHlcs } as T;
}

/**
 * Deterministic field-level merge. For each field the higher field clock wins. `state` moves only
 * through `fieldHlcs.state`, so a late title edit can never bring back a deleted entity. Fields
 * this version does not know are carried through untouched. Local-only fields always stay as they
 * are on this side.
 */
export function mergeEntity<T extends HlcEntity>(local: T, incoming: T): T {
  const out = { ...local, fieldHlcs: { ...local.fieldHlcs } } as T;
  // A field can be absent and still have a clock: it was removed at that time. The clocks' own keys
  // are walked too, or the removal's clock is lost and an older assignment brings the field back.
  const keys = new Set([...Object.keys(local), ...Object.keys(incoming), ...Object.keys(local.fieldHlcs), ...Object.keys(incoming.fieldHlcs)]);
  for (const key of keys) {
    if (META_FIELDS.has(key) || isLocalOnly(key)) continue;
    const l = local.fieldHlcs[key];
    const r = incoming.fieldHlcs[key];
    const cmp = compareHlc(r, l);
    const localHas = key in local;
    if (cmp > 0 || (!localHas && r === undefined && l === undefined)) {
      if (key in incoming) (out as Record<string, unknown>)[key] = (incoming as Record<string, unknown>)[key];
      else delete (out as Record<string, unknown>)[key];
      if (r !== undefined) out.fieldHlcs[key] = r;
    }
  }
  out.hlc = maxHlc(local.hlc, incoming.hlc)!;
  return out;
}
