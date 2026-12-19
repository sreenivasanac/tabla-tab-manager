import { z } from 'zod';
import { SPACE_COLORS } from './constants';

// The four synced entities. Objects are "loose": a field added by a newer build is kept as-is
// when an older build reads and rewrites the record.

export const HlcSchema = z.string().regex(/^\d{13}:[0-9a-f]{4}:[0-9a-z]{8}$/);
export const EntityStateSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
/** 0 = active, 1 = archived, 2 = deleted (permanent tombstone). */
export type EntityState = z.infer<typeof EntityStateSchema>;

export const SpaceColorSchema = z.enum(SPACE_COLORS);
export const SpaceKindSchema = z.enum(['unclassified', 'work', 'knowledge']);
export type SpaceKind = z.infer<typeof SpaceKindSchema>;
export const SpaceKindSourceSchema = z.enum(['user', 'ai', 'default']);

const hlcFields = {
  id: z.string().min(1),
  state: EntityStateSchema,
  hlc: HlcSchema,
  fieldHlcs: z.record(z.string(), HlcSchema),
  pushedHlcByBackend: z.record(z.string(), HlcSchema).optional(),
};

export const SpaceGroupSchema = z.looseObject({
  ...hlcFields,
  title: z.string(),
  order: z.number(),
  collapsed: z.boolean(),
});
export type SpaceGroup = z.infer<typeof SpaceGroupSchema>;

export const SpaceSchema = z.looseObject({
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
  koshaSyncEnabled: z.boolean(),
  koshaLastSyncedAt: z.number().optional(),
  activeTabId: z.string().nullable(),
  lastOpenedAt: z.number(),
  /** Set when an unnamed window was closed: the Space then lists under "Unsaved". */
  closedAt: z.number().optional(),
  createdAt: z.number(),
});
export type Space = z.infer<typeof SpaceSchema>;

export const TabRecordSchema = z.looseObject({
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
  splitViewPairId: z.string().optional(),
  lastActiveAt: z.number(),
});
export type TabRecord = z.infer<typeof TabRecordSchema>;

export const TabGroupColorSchema = z.enum(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
export const TabGroupRecordSchema = z.looseObject({
  ...hlcFields,
  spaceId: z.string(),
  title: z.string(),
  color: TabGroupColorSchema,
  collapsed: z.boolean(),
});
export type TabGroupRecord = z.infer<typeof TabGroupRecordSchema>;

export type SyncedEntity = SpaceGroup | Space | TabRecord | TabGroupRecord;
export const ENTITY_STORES = ['spaceGroups', 'spaces', 'tabs', 'tabGroups'] as const;
export type EntityStore = (typeof ENTITY_STORES)[number];
export interface EntityByStore {
  spaceGroups: SpaceGroup;
  spaces: Space;
  tabs: TabRecord;
  tabGroups: TabGroupRecord;
}
