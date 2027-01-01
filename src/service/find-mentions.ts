import { z } from 'zod';
import { paragraphMatcher, quotedPhrase } from '../search/paragraph-match.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { editionTimes, expansionFor } from './evidence.js';
import { pinnedBlocks, skipBlocks, separateSkips } from './pinned-selector.js';
import {
  paragraphBudget,
  findPhrase,
  native,
  oversized,
  protectParagraph,
  ParagraphUnavailable,
  type ParagraphSelection,
} from './native-paragraph.js';

export const mentionQuestion = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(
    (s) => s.length <= 2048 && !/[\u0000\p{Cs}]/u.test(s),
    'Use a valid question of at most 2048 UTF-16 units.',
  );

export const anchorQuote = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (s) => s.length <= 1024 && !!s.trim() && !/[\u0000\p{Cs}]/u.test(s),
    'Use an exact visible quotation of up to 1024 UTF-16 units.',
  )
  .exactOptional()
  .describe(
    'Optional verbatim text from the selected paragraph containing find. Copy a continuous passage including the searched name, without wrapper or badge. Its other words only rank literal matches.',
  );

export const mentionOptions = z
  .strictObject({
    expand: pinnedBlocks.describe(
      'Copy the complete pinned selector for native paragraphs on one page.',
    ),
    find: findPhrase.describe(
      'Copy a distinctive name, code or phrase from a selected paragraph. Use at least two letters or digits. Case and NFKC differences are ignored. Punctuation is literal.',
    ),
    context_query: mentionQuestion
      .exactOptional()
      .describe(
        'Optional original question. Use its other subject words to rank exact matches within the same project. At most 2048 UTF-16 units after trimming. It cannot broaden the search.',
      ),
    anchor_quote: anchorQuote,
    skip_chunk_ids: skipBlocks,
    max_bytes: paragraphBudget,
  })
  .refine(separateSkips, 'Exclude only IDs outside the original selection.');
export const mentionRequest = z.strictObject({ find_mentions: mentionOptions });
export type MentionRequest = z.infer<typeof mentionRequest>;

// This is a new search, not an extension of the physical paragraph window.
// Each match carries its own provenance, validity, date and versioned selector.
export function mentionPool(
  store: SqliteStore,
  { expand, find, context_query, anchor_quote, skip_chunk_ids }: MentionRequest['find_mentions'],
  selected: ParagraphSelection,
  filter: MemoryFilter,
  anchorId?: string,
) {
  const page = selected.rows[0]?.page_id;
  if (!page || selected.editions.length !== 1 || !selected.rows.every(native))
    throw new ParagraphUnavailable('Choose pinned native paragraphs from one page');
  const matches = paragraphMatcher(find);
  const mentions = (row: ExpansionRow & { original?: string }) =>
    row.original && matches(row.original) && matches(row.text);
  const seeds = store.retrieval.paragraphRows(
    anchorId ? [anchorId] : expand.chunk_ids,
    filter,
    true,
    page,
  );
  const excluded = [...expand.chunk_ids, ...(skip_chunk_ids ?? [])];
  const quoted = anchor_quote === undefined ? undefined : quotedPhrase(find, anchor_quote);
  const anchor = seeds.find(
    (row) =>
      !oversized(row) &&
      mentions(row) &&
      protectParagraph(row) &&
      (!quoted || (row.original && quoted(row.original) && quoted(row.text))),
  );
  if (!anchor && anchor_quote !== undefined)
    throw new ParagraphUnavailable(
      'Choose an exact anchor quote including the phrase from one complete, unflagged selected paragraph',
    );
  if (!anchor?.block_id)
    throw new ParagraphUnavailable('Choose a phrase from a complete, unflagged selected paragraph');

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
      if (!row || row.page_id !== page || oversized(row) || !protectParagraph(row)) {
        sides.delete(sign);
        continue;
      }
      if (!excluded.includes(row.chunk_id) && mentions(row)) nearby.push(row.chunk_id);
    }
  }
  const candidates = store.retrieval.mentionCandidates(
    page,
    excluded,
    find,
    filter,
    nearby,
    context_query,
    anchor_quote,
  );
  const dates = new Map(selected.occurrences);
  const edition = editionTimes(store.disclosure, expand.as_of_iso);
  const narrow = expansionFor(
    store.disclosure,
    { ...expand, pin_sources: true },
    new Map(selected.editions),
    dates,
  );
  const present = (row: ExpansionRow & { original?: string }) => {
    if (oversized(row) || !mentions(row)) return;
    const text = protectParagraph(row);
    if (!text) return;
    return {
      page_id: row.page_id,
      text,
      expand: narrow(row),
      ...edition(row.page_id, row.page_edited, dates.get(row.page_id)),
      trust_tier: row.trust_tier,
      epistemic_status: row.epistemic_status,
      valid_from: row.valid_from,
      valid_until: row.valid_until,
    };
  };
  return { page, nearby, neighborhood, present, ...candidates };
}
export type Mention = NonNullable<ReturnType<ReturnType<typeof mentionPool>['present']>>;

export function findMentions(
  store: SqliteStore,
  request: MentionRequest['find_mentions'],
  selected: ParagraphSelection,
  filter: MemoryFilter,
) {
  const { max_bytes = 3072 } = request;
  const {
    page,
    nearby,
    present,
    rows,
    limited: capped,
  } = mentionPool(store, request, selected, filter);
  let limited = capped;
  const chunks: Mention[] = [];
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
  const remaining = new Map(rows.map((row) => [row.chunk_id, row]));
  const offer = (row: (typeof rows)[number]) => {
    remaining.delete(row.chunk_id);
    const chunk = present(row);
    if (!chunk) return false;
    chunks.push(chunk);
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
