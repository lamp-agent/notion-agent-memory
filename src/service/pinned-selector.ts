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
  decision_context: z.boolean().exactOptional(),
  as_of_iso: z.iso.datetime({ offset: true }).exactOptional(),
  include_history: z.boolean().exactOptional(),
  tiers: z.array(z.enum(MEMORY_TIERS)).min(1).exactOptional(),
});

export const nativeId = z.string().regex(/^block:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
export const skipBlocks = z
  .array(nativeId)
  .min(1)
  .max(64)
  .refine((ids) => ids.length === new Set(ids).size, 'Use distinct chunk IDs.')
  .exactOptional()
  .describe(
    'Optional IDs of other complete paragraphs already displayed. Exclude them from results without looking them up. Do not include the current selection.',
  );
export function separateSkips({
  expand,
  skip_chunk_ids,
}: {
  expand: z.infer<typeof pinnedBlocks>;
  skip_chunk_ids?: string[];
}) {
  return !skip_chunk_ids?.some((id) => expand.chunk_ids.includes(id));
}
