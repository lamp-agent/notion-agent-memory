import { z } from 'zod';
import { anchorQuote, mentionPool, mentionQuestion, type Mention } from './find-mentions.js';
import { paragraphMatcher } from '../search/paragraph-match.js';
import {
  findPhrase,
  paragraphBudget,
  native,
  oversized,
  protectParagraph,
  ParagraphUnavailable,
  type ParagraphSelection,
} from './native-paragraph.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { editionTime, expansionFor } from './evidence.js';
import { chunkId, pinnedBlocks, skipBlocks, separateSkips } from './pinned-selector.js';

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
    restore_chunk_ids: z
      .array(chunkId)
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length, 'Use distinct chunk IDs.')
      .exactOptional()
      .describe(
        'List selected block IDs whose previews were clipped. Try these whole paragraphs first, in order, in restored. Cannot combine with find.',
      ),
    skip_chunk_ids: skipBlocks,
    trace: z
      .strictObject({
        find: findPhrase.describe('Copy a literal name or phrase from the trace source.'),
        from_chunk_id: chunkId
          .exactOptional()
          .describe(
            'Source of find in expand.chunk_ids. Defaults to anchor_chunk_id. If specified, include an exact anchor_quote from this paragraph. The neighboring chunks stay centered on anchor_chunk_id.',
          ),
        anchor_quote: anchorQuote,
        context_query: mentionQuestion.describe(
          'The original question, used only to rank matching paragraphs.',
        ),
      })
      .refine(
        (x) => x.from_chunk_id === undefined || x.anchor_quote !== undefined,
        'Include anchor_quote when specifying from_chunk_id.',
      )
      .exactOptional()
      .describe(
        'Optional project lookup in the same byte budget. Use only with both directions and without the separate find option. Read mentions separately from the neighboring chunks.',
      ),
    direction: z.enum(['before', 'after', 'both']).exactOptional(),
    max_bytes: paragraphBudget,
  })
  .refine(separateSkips, 'Exclude only IDs outside the original selection.')
  .refine(
    (x) => x.anchor_chunk_id === undefined || x.expand.chunk_ids.includes(x.anchor_chunk_id),
    'Choose an anchor from the original selection.',
  )
  .refine(
    (x) =>
      x.trace?.from_chunk_id === undefined || x.expand.chunk_ids.includes(x.trace.from_chunk_id),
    'Choose the trace source from the original selection.',
  )
  .refine(
    (x) =>
      !x.restore_chunk_ids || x.restore_chunk_ids.every((id) => x.expand.chunk_ids.includes(id)),
    'Only restore members of the original selection.',
  )
  .refine(
    (x) => x.find === undefined || (!x.restore_chunk_ids && !x.trace),
    'Use find separately from restoration and tracing.',
  )
  .refine(
    (x) => !x.trace || (x.direction ?? 'both') === 'both',
    'Tracing requires both directions.',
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
    restore_chunk_ids,
    skip_chunk_ids,
    trace,
    direction = 'both',
    anchor_chunk_id = expand.chunk_ids[0],
    max_bytes = 3072,
  } = request;
  const anchor = selected.rows.find((row) => row.chunk_id === anchor_chunk_id);
  if (!anchor?.block_id || selected.editions.length !== 1 || !selected.rows.every(native))
    throw new ParagraphUnavailable('Choose pinned native paragraphs from one page');
  const page = anchor.page_id;
  const matches = find === undefined ? undefined : paragraphMatcher(find);
  const fromId = trace?.from_chunk_id ?? anchor_chunk_id;
  const pool = trace
    ? mentionPool(
        store,
        { expand, ...trace, ...(skip_chunk_ids ? { skip_chunk_ids } : {}) },
        selected,
        filter,
        fromId,
      )
    : undefined;
  const rows =
    (fromId === anchor_chunk_id ? pool?.neighborhood : undefined) ??
    store.retrieval.paragraphWindow(
      page,
      anchor.block_id,
      direction,
      filter,
      matches ? 'literal' : 'checked',
    );
  const narrow = expansionFor(
    store.disclosure,
    { ...expand, pin_sources: true },
    new Map(selected.editions),
  );
  const original = rows.get(0);
  if (!original || oversized(original) || original.page_id !== page || !protectParagraph(original))
    throw new ParagraphUnavailable('Choose a complete, unflagged paragraph as the anchor');
  const chunks: { offset: number; text: string; expand: ReturnType<typeof narrow> }[] = [];
  const restored: { text: string; expand: ReturnType<typeof narrow> }[] = [];
  const mentions: Mention[] = [];
  let limited = pool?.limited ?? false;
  const metadata = {
    page_id: page,
    anchor_chunk_id,
    ...(trace?.from_chunk_id !== undefined ? { trace_from_chunk_id: trace.from_chunk_id } : {}),
    source_version: selected.version,
    ...editionTime(anchor.page_edited, expand.as_of_iso, new Map(selected.occurrences).get(page)),
    trust_tier: anchor.trust_tier,
    epistemic_status: anchor.epistemic_status,
    valid_from: anchor.valid_from,
    valid_until: anchor.valid_until,
  };
  const result = () => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          ...metadata,
          limited,
          chunks,
          ...(restore_chunk_ids ? { restored } : {}),
          ...(pool ? { mentions } : {}),
        }),
      },
    ],
  });
  const fits = () => Buffer.byteLength(JSON.stringify(result())) <= max_bytes;
  if (!fits()) throw new Error('Source metadata exceeds read_around budget');
  function fit<T>(items: T[], item: T) {
    items.push(item);
    if (fits()) return true;
    items.pop();
    limited = true;
    return false;
  }

  // Validate every restoration, even after a previous member exhausted the budget.
  if (restore_chunk_ids) {
    const requested = store.retrieval.paragraphRows(restore_chunk_ids, filter, true, page);
    if (requested.length !== restore_chunk_ids.length)
      throw new Error('Missing selected paragraph');
    for (const row of requested) {
      const text = !oversized(row) && protectParagraph(row);
      if (!text) throw new ParagraphUnavailable('Choose complete, unflagged paragraphs to restore');
      fit(restored, { text, expand: narrow(row) });
    }
  }

  // Exact hits can be noncontiguous, even on this page. Keep them in
  // mentions so an offset never suggests a continuous exchange across a gap.
  const pending = new Map(pool?.rows.map((row) => [row.chunk_id, row]));
  const sent = new Set([...expand.chunk_ids, ...(skip_chunk_ids ?? [])]);
  function offerMentions(priorityOnly: boolean) {
    if (!pool) return;
    const ranked = [...pending.values()];
    if (priorityOnly) ranked.sort((a, b) => b.relevance - a.relevance);
    for (const row of ranked) {
      if (priorityOnly && (!row.relevance || mentions.length >= 2)) break;
      pending.delete(row.chunk_id);
      const item = pool.present(row);
      if (item && fit(mentions, item)) sent.add(row.chunk_id);
    }
  }

  // At equal distance prefer the following reply. If one side cannot fit a
  // whole paragraph, keep the opposite side eligible but stop along that path.
  const sides = new Set([1, -1]);
  const radius = matches ? 32 : 4;
  for (let distance = 1; distance <= radius; distance++) {
    // Preserve the immediate exchange. Only a relevant independent match
    // can take space before more distant neighbors.
    if (distance === 2) offerMentions(true);
    if (!sides.size) break;
    for (const sign of sides) {
      const offset = distance * sign;
      const row = rows.get(offset);
      if (!row || oversized(row)) {
        if (row) limited = true;
        sides.delete(sign);
        continue;
      }
      const text = row.page_id === page ? protectParagraph(row) : undefined;
      if (!text) {
        sides.delete(sign);
        continue;
      }
      if (sent.has(row.chunk_id)) continue;
      // Check the original strings, never the escaped wrapper or link target.
      if (
        matches &&
        (!matches(row.text) ||
          !row.original ||
          (row.original !== row.text && !matches(row.original)))
      )
        continue;
      pending.delete(row.chunk_id);
      if (!fit(chunks, { offset, text, expand: narrow(row) })) sides.delete(sign);
    }
  }
  offerMentions(false);
  chunks.sort((a, b) => a.offset - b.offset);
  return result();
}
