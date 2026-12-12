import { z } from 'zod';
import { paragraphMatcher } from '../search/paragraph-match.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { editionTime, expansionFor } from './evidence.js';
import { pinnedBlocks } from './pinned-selector.js';
import {
  paragraphBudget,
  findPhrase,
  native,
  oversized,
  protectParagraph,
  type ParagraphSelection,
} from './native-paragraph.js';

export const mentionOptions = z.strictObject({
  expand: pinnedBlocks.describe(
    'Copy the complete pinned selector for native paragraphs on one page.',
  ),
  find: findPhrase.describe(
    'Copy a distinctive name, code or phrase from a selected paragraph. Use at least two letters or digits. Case and NFKC differences are ignored. Punctuation is literal.',
  ),
  context_query: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
      (s) => s.length <= 2048 && !/[\u0000\p{Cs}]/u.test(s),
      'Use a valid question of at most 2048 UTF-16 units.',
    )
    .exactOptional()
    .describe(
      'Optional original question. Use its other subject words to rank exact matches within the same project. At most 2048 UTF-16 units after trimming. It cannot broaden the search.',
    ),
  max_bytes: paragraphBudget,
});
export const mentionRequest = z.strictObject({ find_mentions: mentionOptions });
export type MentionRequest = z.infer<typeof mentionRequest>;

// This is a new search, not an extension of the physical paragraph window.
// Each match carries its own provenance, validity, date and versioned selector.
export function findMentions(
  store: SqliteStore,
  { expand, find, context_query, max_bytes = 3072 }: MentionRequest['find_mentions'],
  selected: ParagraphSelection,
  filter: MemoryFilter,
) {
  const page = selected.rows[0]?.page_id;
  if (!page || selected.editions.length !== 1 || !selected.rows.every(native))
    throw new Error('Choose pinned native paragraphs from one page');
  const matches = paragraphMatcher(find);
  const mentions = (row: ExpansionRow & { original?: string }) =>
    row.original && matches(row.original) && matches(row.text);
  const seeds = store.retrieval.paragraphRows(expand.chunk_ids, filter, true, page);
  const anchor = seeds.find(
    (row) => !oversized(row) && mentions(row) && protectParagraph(row, true),
  );
  if (!anchor?.block_id)
    throw new Error('Choose a phrase from a complete, unflagged selected paragraph');

  // Treat the closest repeats as local evidence only within this section.
  // A search can still find an independent mention beyond a barrier.
  const neighborhood = store.retrieval.paragraphWindow(
    page,
    anchor.block_id,
    'both',
    filter,
    'literal',
  );
  const nearby: string[] = [];
  const sides = new Set([1, -1]);
  for (let distance = 1; sides.size; distance++) {
    for (const sign of sides) {
      const row = neighborhood.get(sign * distance);
      if (!row || row.page_id !== page || oversized(row) || !protectParagraph(row, true)) {
        sides.delete(sign);
        continue;
      }
      if (!expand.chunk_ids.includes(row.chunk_id) && mentions(row)) nearby.push(row.chunk_id);
    }
  }
  const candidates = store.retrieval.mentionCandidates(
    page,
    expand.chunk_ids,
    find,
    filter,
    nearby,
    context_query,
  );
  let limited = candidates.limited;
  const dates = new Map(selected.occurrences);
  const narrow = expansionFor(
    store.disclosure,
    { ...expand, pin_sources: true },
    new Map(selected.editions),
    dates,
  );
  const present = (row: ExpansionRow, text: string) => ({
    page_id: row.page_id,
    text,
    expand: narrow(row),
    ...editionTime(row.page_edited, expand.as_of_iso, dates.get(row.page_id)),
    trust_tier: row.trust_tier,
    epistemic_status: row.epistemic_status,
    valid_from: row.valid_from,
    valid_until: row.valid_until,
  });
  const chunks: ReturnType<typeof present>[] = [];
  const result = () => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ source_version: selected.version, limited, chunks }),
      },
    ],
  });
  // Try one nearby repeat and one other page before filling the rest
  // in relevance order. A skipped whole paragraph cannot fit later.
  const remaining = new Map(candidates.rows.map((row) => [row.chunk_id, row]));
  const offer = (row: ExpansionRow) => {
    remaining.delete(row.chunk_id);
    if (oversized(row) || !mentions(row)) return false;
    const text = protectParagraph(row, true);
    if (!text) return false;
    chunks.push(present(row, text));
    if (Buffer.byteLength(JSON.stringify(result())) <= max_bytes) return true;
    chunks.pop();
    limited = true;
    return false;
  };
  for (const id of nearby) {
    const row = remaining.get(id);
    if (row && offer(row)) break;
  }
  for (const row of remaining.values()) {
    if (row.page_id !== page && offer(row)) break;
  }
  for (const row of remaining.values()) offer(row);
  return result();
}
