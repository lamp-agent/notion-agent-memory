import { z } from 'zod';
import { chunkId, pinnedBlocks } from './pinned-selector.js';
import { validQuote } from './evidence.js';

const check = z.strictObject({
  chunk_id: chunkId,
  quote: z.string().min(1).max(4096).refine(validQuote),
  text_offset: z.number().int().min(0).max(2_147_483_647).exactOptional(),
});
const group = z
  .strictObject({
    expand: pinnedBlocks.describe(
      'Copy the full versioned chunk selector from recall, preserving order and filters.',
    ),
    quotes: z.array(check).min(1).max(16),
  })
  .refine(
    (g) => g.quotes.every((q) => g.expand.chunk_ids.includes(q.chunk_id)),
    'Each quote must name a chunk in its selector.',
  );

// Bound work across the whole call, including members whose text is never
// returned. The transport and the local service enforce the same contract.
export const quoteGroups = z
  .array(group)
  .min(1)
  .max(16)
  .refine(
    (groups) => groups.reduce((n, g) => n + g.quotes.length, 0) <= 16,
    'Verify at most 16 quotes per request.',
  )
  .refine(
    (groups) => groups.reduce((n, g) => n + g.expand.chunk_ids.length, 0) <= 64,
    'Use at most 64 chunk IDs across selectors.',
  )
  .refine(
    (groups) => Buffer.byteLength(JSON.stringify(groups)) <= 128 * 1024,
    'The quote groups must fit in 128 KiB.',
  );
export const quoteBatch = z.strictObject({ verify_quotes: quoteGroups });
export type QuoteBatch = z.infer<typeof quoteBatch>;
