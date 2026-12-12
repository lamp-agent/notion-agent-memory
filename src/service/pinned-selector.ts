import { z } from 'zod';
import { MEMORY_TIERS } from '../domain/types.js';

export const chunkId = z.string().min(1).max(512);
export const pinnedBlocks = z.strictObject({
  chunk_ids: z
    .array(chunkId)
    .min(1)
    .max(16)
    .refine((ids) => ids.length === new Set(ids).size, 'Use distinct chunk IDs'),
  expected_version: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  scope: z.string().exactOptional(),
  as_of_iso: z.iso.datetime({ offset: true }).exactOptional(),
  include_history: z.boolean().exactOptional(),
  tiers: z.array(z.enum(MEMORY_TIERS)).min(1).exactOptional(),
});
