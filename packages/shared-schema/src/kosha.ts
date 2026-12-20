import { z } from 'zod';
import { SCHEMA_VERSION } from './constants';
import { SpaceColorSchema } from './entities';
import { hasShareKey } from './url';

// Matches Kosha Knowledge Library's CaptureIn envelope ({ source, kind, meta, payload }) for
// POST /api/captures. A draft until Phase 2 ships the mirror, which runs one way: Tabla -> Kosha.
// An envelope that still carries a Tabla share key is refused here, whatever built it.
const noShareKey = (v: string) => !hasShareKey(v);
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
    spaceTitle: z.string().refine(noShareKey, 'a share link must not carry its key'),
    spaceColor: SpaceColorSchema,
    spaceKindSource: z.enum(['user', 'ai']),
    items: z.array(
      z.object({
        tabId: z.string().min(1),
        url: z.url().refine(noShareKey, 'a share link must not carry its key'),
        strictUrlKey: z.string().refine(noShareKey, 'a share link must not carry its key'),
        title: z.string().refine(noShareKey, 'a share link must not carry its key'),
        description: z.string().refine(noShareKey, 'a share link must not carry its key').optional(),
        capturedAt: z.iso.datetime(),
      }),
    ),
  }),
});
export type KoshaCaptureEnvelope = z.infer<typeof KoshaCaptureEnvelopeV1>;
