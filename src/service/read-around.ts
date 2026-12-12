import { z } from 'zod';
import { paragraphMatcher, validFind } from '../search/paragraph-match.js';
import { isUntrustedPassage, untrustedEnvelope } from '../security/memory-trust.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { citation, editionTime, expansionFor } from './evidence.js';
import { chunkId, pinnedBlocks } from './pinned-selector.js';

export const aroundOptions = z
  .strictObject({
    expand: pinnedBlocks.describe(
      'Copy the complete pinned block selector, including filters and order.',
    ),
    anchor_chunk_id: chunkId
      .exactOptional()
      .describe('A member of expand.chunk_ids. Defaults to the first.'),
    find: z
      .string()
      .max(128)
      .refine(
        validFind,
        'Use one line of up to 128 UTF-16 units with at least two letters or digits.',
      )
      .exactOptional()
      .describe(
        'Optional name, code or phrase. Return literal matches within 32 sibling positions per side. Ignore case and outer spaces, normalize Unicode (NFKC), and require whole Latin and numeric edges.',
      ),
    direction: z.enum(['before', 'after', 'both']).exactOptional(),
    max_bytes: z
      .number()
      .int()
      .min(1024)
      .max(8192)
      .exactOptional()
      .describe('UTF-8 bytes for the serialized tool result. Default 3072.'),
  })
  .refine(
    (x) => x.anchor_chunk_id === undefined || x.expand.chunk_ids.includes(x.anchor_chunk_id),
    'Choose an anchor from the original selection.',
  );
export const aroundRequest = z.strictObject({ read_around: aroundOptions });
export type AroundRequest = z.infer<typeof aroundRequest>;

type Selection = {
  rows: ExpansionRow[];
  version: string;
  editions: readonly (readonly [string, string])[];
  occurrences: [string, string | undefined][];
};

function native(row: ExpansionRow) {
  return (
    row.block_id &&
    row.chunk_id === 'block:' + row.block_id &&
    row.kind === 'text_block' &&
    row.block_type === 'paragraph' &&
    !row.asset_id &&
    !row.modality
  );
}

// Called only inside the snapshot where the complete source version was checked.
// The result is an addition to the cited excerpts, never a new page selector.
export function readAround(
  store: SqliteStore,
  request: AroundRequest['read_around'],
  selected: Selection,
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
  type Paragraph = ExpansionRow & { original?: string };
  const oversized = (row: Paragraph) =>
    row.text_length > 8192 ||
    (row.original !== undefined && row.original.length > 8192 && [...row.original].length > 8192);
  const protect = (row: Paragraph) => {
    if (!native(row) || row.page_id !== page || !row.text.trim()) return;
    const url = citation(page, row.block_id);
    // A different Markdown rendition cannot clear a native warning.
    if (
      matches &&
      (!row.original?.trim() ||
        (row.original !== row.text && untrustedEnvelope(row.original, url).warnings.length))
    )
      return;
    const quoted = untrustedEnvelope(row.text, url);
    if (!quoted.warnings.length)
      return isUntrustedPassage(row.trust_tier, row) ? quoted.text : row.text;
  };
  const original = rows.get(0);
  if (!original || oversized(original) || !protect(original))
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
      const text = protect(row);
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
