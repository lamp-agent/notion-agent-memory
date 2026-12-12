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
  max_bytes: paragraphBudget,
});
export const mentionRequest = z.strictObject({ find_mentions: mentionOptions });
export type MentionRequest = z.infer<typeof mentionRequest>;

// This is a new search, not an extension of the physical paragraph window.
// Each match carries its own provenance, validity, date and versioned selector.
export function findMentions(
  store: SqliteStore,
  { expand, find, max_bytes = 3072 }: MentionRequest['find_mentions'],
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
  if (!seeds.some((row) => !oversized(row) && mentions(row) && protectParagraph(row, true)))
    throw new Error('Choose a phrase from a complete, unflagged selected paragraph');

  const candidates = store.retrieval.mentionCandidates(page, expand.chunk_ids, find, filter);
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
  for (const row of candidates.rows) {
    if (oversized(row) || !mentions(row)) continue;
    const text = protectParagraph(row, true);
    if (!text) continue;
    chunks.push(present(row, text));
    if (Buffer.byteLength(JSON.stringify(result())) > max_bytes) {
      chunks.pop();
      limited = true;
    }
  }
  return result();
}
