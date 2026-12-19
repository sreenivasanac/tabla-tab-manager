import { z } from 'zod';
import { SCHEMA_VERSION } from './constants';
import { SpaceColorSchema } from './entities';

// Matches Kosha Knowledge Library's CaptureIn envelope ({ source, kind, meta, payload }) for
// POST /api/captures. Typed and fixture-tested now; the live two-way sync is wired in Phase 2.
export const KoshaCaptureEnvelopeV1 = z.object({
  source: z.literal('tabla'),
  kind: z.enum(['space_upsert', 'space_archive_items', 'space_archive']),
  meta: z.object({
    captured_at: z.iso.datetime(),
    client: z.string().min(1),
    schema_version: z.literal(SCHEMA_VERSION),
  }),
  payload: z.object({
    spaceId: z.string().min(1),
    spaceTitle: z.string(),
    spaceColor: SpaceColorSchema,
    spaceKindSource: z.enum(['user', 'ai']),
    items: z.array(
      z.object({
        tabId: z.string().min(1),
        url: z.url(),
        strictUrlKey: z.string(),
        title: z.string(),
        description: z.string().optional(),
        capturedAt: z.iso.datetime(),
      }),
    ),
  }),
});
export type KoshaCaptureEnvelope = z.infer<typeof KoshaCaptureEnvelopeV1>;
