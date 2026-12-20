import { z } from 'zod';
import { LOCAL_ONLY_FIELDS, SPACE_COLORS } from './constants';

// The four synced entities. Objects are "loose": a field added by a newer build is kept as-is
// when an older build reads and rewrites the record.

export const HlcSchema = z.string().regex(/^\d{13}:[0-9a-f]{4}:[0-9a-z]{8}$/);
export const EntityStateSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
/** 0 = active, 1 = archived, 2 = deleted (permanent tombstone). */
export type EntityState = z.infer<typeof EntityStateSchema>;

export const SpaceColorSchema = z.enum(SPACE_COLORS);
/** Every Space is Work or Knowledge. A new or imported Space is Work until a person or the AI says otherwise. */
export const SpaceKindSchema = z.enum(['work', 'knowledge']);
export type SpaceKind = z.infer<typeof SpaceKindSchema>;
/** Who chose the kind: `default` (nobody yet; shown muted), the person, or the AI. */
export const SpaceKindSourceSchema = z.enum(['default', 'user', 'ai']);
export type SpaceKindSource = z.infer<typeof SpaceKindSourceSchema>;

const hlcFields = {
  id: z.string().min(1),
  state: EntityStateSchema,
  hlc: HlcSchema,
  fieldHlcs: z.record(z.string(), HlcSchema),
  pushedHlcByBackend: z.record(z.string(), HlcSchema).optional(),
};

const SpaceGroupShape = z.object({
  ...hlcFields,
  title: z.string(),
  order: z.number(),
  collapsed: z.boolean(),
});
/** Parsing keeps fields a newer build added; the TypeScript type lists only the known ones. */
export const SpaceGroupSchema = SpaceGroupShape.loose();
export type SpaceGroup = z.infer<typeof SpaceGroupShape>;

const SpaceShape = z.object({
  ...hlcFields,
  groupId: z.string().nullable(),
  title: z.string(),
  description: z.string().optional(),
  color: SpaceColorSchema,
  order: z.number(),
  isTemporary: z.boolean(),
  spaceKind: SpaceKindSchema,
  spaceKindSource: SpaceKindSourceSchema,
  spaceKindConfidence: z.number().min(0).max(1).optional(),
  spaceKindRationale: z.string().optional(),
  /** Which AI made the choice (`apple-intelligence`, `anthropic`, `jev`), so a cloud answer is never shown as on-device. Local only. */
  spaceKindProvider: z.string().optional(),
  /** Why the AI left this Space untyped (a guardrail, an unsupported language). Local only. */
  spaceKindSkipReason: z.string().optional(),
  /** Fingerprint of the tabs the AI last looked at, so it looks again only when they change. Local only. */
  spaceKindCheckedKey: z.string().optional(),
  koshaSyncEnabled: z.boolean(),
  /** When this browser profile last mirrored the Space to Kosha (epoch ms). Local only: it says what this profile did. */
  koshaLastSyncedAt: z.number().optional(),
  activeTabId: z.string().nullable(),
  lastOpenedAt: z.number(),
  /** Set when an unnamed window was closed: the Space then lists under "Unsaved". */
  closedAt: z.number().optional(),
  createdAt: z.number(),
});
/** Parsing keeps fields a newer build added; the TypeScript type lists only the known ones. */
export const SpaceSchema = SpaceShape.loose();
export type Space = z.infer<typeof SpaceShape>;

const TabRecordShape = z.object({
  ...hlcFields,
  spaceId: z.string(),
  url: z.string().max(8192),
  strictUrlKey: z.string(),
  looseUrlKey: z.string(),
  title: z.string().max(2048),
  // Inline data: favicons are never stored; the UI renders through /_favicon/?pageUrl=
  favIconUrl: z.string().refine((v) => !v.startsWith('data:'), 'data: favicons are not stored').optional(),
  order: z.number(),
  pinned: z.boolean(),
  pinnedScope: z.enum(['window', 'space']),
  keepRunning: z.boolean(),
  tabGroupId: z.string().optional(),
  /** Tabs shown side by side in one Split View share this id (Chrome 140+ reports it). */
  splitViewPairId: z.string().optional(),
  lastActiveAt: z.number(),
  /** Set on tabs created from a legacy Workona saved resource: these are never mirrored to Kosha. */
  importedFrom: z.literal('workona-resource').optional(),
});
/** Parsing keeps fields a newer build added; the TypeScript type lists only the known ones. */
export const TabRecordSchema = TabRecordShape.loose();
export type TabRecord = z.infer<typeof TabRecordShape>;

export const TabGroupColorSchema = z.enum(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
const TabGroupRecordShape = z.object({
  ...hlcFields,
  spaceId: z.string(),
  title: z.string(),
  color: TabGroupColorSchema,
  collapsed: z.boolean(),
});
/** Parsing keeps fields a newer build added; the TypeScript type lists only the known ones. */
export const TabGroupRecordSchema = TabGroupRecordShape.loose();
export type TabGroupRecord = z.infer<typeof TabGroupRecordShape>;

export type SyncedEntity = SpaceGroup | Space | TabRecord | TabGroupRecord;
export const ENTITY_STORES = ['spaceGroups', 'spaces', 'tabs', 'tabGroups'] as const;
export type EntityStore = (typeof ENTITY_STORES)[number];
export interface EntityByStore {
  spaceGroups: SpaceGroup;
  spaces: Space;
  tabs: TabRecord;
  tabGroups: TabGroupRecord;
}

/** An entity without the fields that belong to this browser profile only, and without their clocks. */
export function stripLocalOnly<S extends EntityStore>(store: S, entity: EntityByStore[S]): Record<string, unknown> {
  const drop = new Set<string>(LOCAL_ONLY_FIELDS[store]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity)) if (!drop.has(key)) out[key] = value;
  out.fieldHlcs = Object.fromEntries(Object.entries(entity.fieldHlcs).filter(([key]) => !drop.has(key)));
  return out;
}

/** Values a freshly restored or pulled entity gets for its local-only fields. */
export function localOnlyDefaults(store: EntityStore, entity: Record<string, unknown>): Record<string, unknown> {
  if (store === 'spaces') return { activeTabId: null, lastOpenedAt: typeof entity.createdAt === 'number' ? entity.createdAt : 0 };
  if (store === 'tabs') return { lastActiveAt: 0 };
  return {};
}
