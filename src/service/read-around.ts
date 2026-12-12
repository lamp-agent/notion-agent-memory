import { z } from 'zod';
import { paragraphMatcher } from '../search/paragraph-match.js';
import {
  findPhrase,
  paragraphBudget,
  native,
  oversized,
  protectParagraph,
  type ParagraphSelection,
} from './native-paragraph.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { editionTime, expansionFor } from './evidence.js';
import { chunkId, pinnedBlocks } from './pinned-selector.js';

export const aroundOptions = z
  .strictObject({
    expand: pinnedBlocks.describe(
      'Copy the complete pinned block selector, including filters and order.',
    ),
    anchor_chunk_id: chunkId
      .exactOptional()
      .describe('A member of expand.chunk_ids. Defaults to the first.'),
    find: findPhrase
      .exactOptional()
      .describe(
        'Optional name, code or phrase. Return literal matches within 32 sibling positions per side. Ignore case and outer spaces, normalize Unicode (NFKC), and require whole Latin and numeric edges.',
      ),
    direction: z.enum(['before', 'after', 'both']).exactOptional(),
    max_bytes: paragraphBudget,
  })
  .refine(
    (x) => x.anchor_chunk_id === undefined || x.expand.chunk_ids.includes(x.anchor_chunk_id),
    'Choose an anchor from the original selection.',
  );
export const aroundRequest = z.strictObject({ read_around: aroundOptions });
export type AroundRequest = z.infer<typeof aroundRequest>;

// Called only inside the snapshot where the complete source version was checked.
// The result is an addition to the cited excerpts, never a new page selector.
export function readAround(
  store: SqliteStore,
  request: AroundRequest['read_around'],
  selected: ParagraphSelection,
  filter: MemoryFilter,
) {
  const {
    expand,
    find,
    direction = 'both',
    anchor_chunk_id = expand.chunk_ids[0],
    max_bytes = 3072,
  } = request;
  const anchor = selected.rows.find((row) => row.chunk_id === anchor_chunk_id);
  if (!anchor?.block_id || selected.editions.length !== 1 || !selected.rows.every(native))
    throw new Error('Choose pinned native paragraphs from one page');
  const page = anchor.page_id;
  const matches = find === undefined ? undefined : paragraphMatcher(find);
  const rows = store.retrieval.paragraphWindow(
    page,
    anchor.block_id,
    direction,
    filter,
    matches ? 'literal' : 'nearby',
  );
  const narrow = expansionFor(
    store.disclosure,
    { ...expand, pin_sources: true },
    new Map(selected.editions),
  );
  const original = rows.get(0);
  if (
    !original ||
    oversized(original) ||
    original.page_id !== page ||
    !protectParagraph(original, !!matches)
  )
    throw new Error('Choose a complete, unflagged paragraph as the anchor');
  const chunks: { offset: number; text: string; expand: ReturnType<typeof narrow> }[] = [];
  let limited = false;
  const metadata = {
    page_id: page,
    anchor_chunk_id,
    source_version: selected.version,
    ...editionTime(anchor.page_edited, expand.as_of_iso, new Map(selected.occurrences).get(page)),
    trust_tier: anchor.trust_tier,
    epistemic_status: anchor.epistemic_status,
    valid_from: anchor.valid_from,
    valid_until: anchor.valid_until,
  };
  const result = () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ ...metadata, limited, chunks }) }],
  });
  const fits = () => Buffer.byteLength(JSON.stringify(result())) <= max_bytes;
  if (!fits()) throw new Error('Source metadata exceeds read_around budget');
  // At equal distance prefer the following reply. If one side cannot fit a
  // whole paragraph, keep the opposite side eligible but stop along that path.
  const sides = new Set([1, -1]);
  for (let distance = 1; sides.size; distance++) {
    for (const sign of sides) {
      const offset = distance * sign;
      const row = rows.get(offset);
      if (!row || oversized(row)) {
        if (row) limited = true;
        sides.delete(sign);
        continue;
      }
      const text = row.page_id === page ? protectParagraph(row, !!matches) : undefined;
      if (!text) {
        sides.delete(sign);
        continue;
      }
      if (expand.chunk_ids.includes(row.chunk_id)) continue;
      // Check the original strings, never the escaped wrapper or link target.
      if (
        matches &&
        (!matches(row.text) ||
          !row.original ||
          (row.original !== row.text && !matches(row.original)))
      )
        continue;
      chunks.push({ offset, text, expand: narrow(row) });
      if (!fits()) {
        chunks.pop();
        limited = true;
        sides.delete(sign);
      }
    }
  }
  chunks.sort((a, b) => a.offset - b.offset);
  return result();
}
