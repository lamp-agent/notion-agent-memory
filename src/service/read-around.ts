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
import { untrustedEnvelope } from '../security/memory-trust.js';
import { citation, editionTimes, expansionFor, sourceVersion } from './evidence.js';
import { chunkId, pinnedBlocks, skipBlocks, separateSkips } from './pinned-selector.js';

type Selector = z.infer<typeof pinnedBlocks>;

export function compatibleWindows(first: Selector, second: Selector) {
  if (first.chunk_ids.some((id) => second.chunk_ids.includes(id))) return false;
  // Refinements can still run after a failed timestamp format check.
  if (
    [first, second].some(
      (x) => x.as_of_iso !== undefined && !Number.isFinite(Date.parse(x.as_of_iso)),
    )
  )
    return false;
  // Use the same scope, time, history and tier normalization as source pins.
  const filters = ({ chunk_ids: _ids, expected_version: _version, ...rest }: Selector) =>
    sourceVersion(rest, []);
  return filters(first) === filters(second);
}

export const aroundOptions = z
  .strictObject({
    expand: pinnedBlocks.describe(
      'Copy a pinned native paragraph selector with chunk_ids, preserving order, version and filters.',
    ),
    secondary: pinnedBlocks
      .exactOptional()
      .describe(
        'Optional block selector from a different page with identical filters. Copy an expand containing chunk_ids. Omit secondary for a page_id pin. Read secondary.chunks around its first block. Requires both directions without find.',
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
  .refine(
    (x) =>
      !x.secondary ||
      (x.find === undefined &&
        (x.direction ?? 'both') === 'both' &&
        compatibleWindows(x.expand, x.secondary)),
    'Use disjoint selections with matching filters, both directions and no find for a second page.',
  )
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

type Neighbor = {
  offset: number;
  text: string;
  expand: ReturnType<ReturnType<typeof expansionFor>>;
};
function windowInfo(
  store: SqliteStore,
  selected: ParagraphSelection,
  anchor: ParagraphSelection['rows'][number],
  asOf?: string,
  traceFrom?: string,
) {
  return {
    page_id: anchor.page_id,
    anchor_chunk_id: anchor.chunk_id,
    ...(traceFrom !== undefined ? { trace_from_chunk_id: traceFrom } : {}),
    source_version: selected.version,
    ...editionTimes(store.disclosure, asOf)(
      anchor.page_id,
      anchor.page_edited,
      new Map(selected.occurrences).get(anchor.page_id),
    ),
    trust_tier: anchor.trust_tier,
    epistemic_status: anchor.epistemic_status,
    valid_from: anchor.valid_from,
    valid_until: anchor.valid_until,
  };
}

// Called only inside the snapshot where the complete source version was checked.
// The result is an addition to the cited excerpts, never a new page selector.
export function readAround(
  store: SqliteStore,
  request: AroundRequest['read_around'],
  selected: ParagraphSelection,
  filter: MemoryFilter,
  other?: ParagraphSelection,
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
  const chunks: Neighbor[] = [];
  let secondary: (ReturnType<typeof windowInfo> & { chunks: Neighbor[] }) | undefined;
  const restored: { text: string; expand: ReturnType<typeof narrow> }[] = [];
  const mentions: Mention[] = [];
  let limited = pool?.limited ?? false;
  const metadata = windowInfo(store, selected, anchor, expand.as_of_iso, trace?.from_chunk_id);
  const result = (extra = secondary) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          ...metadata,
          limited,
          chunks,
          ...(restore_chunk_ids ? { restored } : {}),
          ...(pool ? { mentions } : {}),
          ...(extra?.chunks.length ? { secondary: extra } : {}),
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

  function neighbors(
    window: typeof rows,
    owner: string,
    pin: typeof narrow,
    target: Neighbor[],
    primary: boolean,
  ) {
    // At equal distance prefer the following reply. If one side cannot fit a
    // whole paragraph, keep the opposite side eligible but stop along that path.
    const sides = new Set([1, -1]);
    const radius = primary && matches ? 32 : 4;
    for (let distance = 1; distance <= radius; distance++) {
      // Preserve the immediate exchange. Only a relevant independent match
      // can take space before more distant neighbors.
      if (primary && distance === 2) offerMentions(true);
      if (!sides.size) break;
      for (const sign of sides) {
        const offset = distance * sign;
        const row = window.get(offset);
        if (!row || oversized(row)) {
          if (row) limited = true;
          sides.delete(sign);
          continue;
        }
        const text = row.page_id === owner ? protectParagraph(row) : undefined;
        if (!text) {
          sides.delete(sign);
          continue;
        }
        if (sent.has(row.chunk_id)) continue;
        // Check the original strings, never the escaped wrapper or link target.
        if (
          primary &&
          matches &&
          (!matches(row.text) ||
            !row.original ||
            (row.original !== row.text && !matches(row.original)))
        )
          continue;
        pending.delete(row.chunk_id);
        if (!fit(target, { offset, text, expand: pin(row) })) sides.delete(sign);
      }
    }
    target.sort((a, b) => a.offset - b.offset);
  }
  neighbors(rows, page, narrow, chunks, true);
  offerMentions(false);

  // The second page never competes with the lead, including exact mentions.
  // Its metadata is charged only if at least one whole paragraph fits.
  const second = other?.rows[0];
  if (
    other &&
    request.secondary &&
    second?.block_id &&
    other.editions.length === 1 &&
    other.rows.every(native) &&
    second.page_id !== page &&
    second.scope === anchor.scope &&
    second.data_source_id === anchor.data_source_id &&
    second.trust_tier === anchor.trust_tier
  ) {
    const pin = expansionFor(
      store.disclosure,
      { ...request.secondary, pin_sources: true },
      new Map(other.editions),
    );
    const info = windowInfo(store, other, second, request.secondary.as_of_iso);
    // Only shortcut an already limited response. Otherwise an empty or
    // ineligible window must leave limited=false. Keep both version checks.
    if (limited) {
      // Underestimate every variable part of the smallest whole neighbor.
      // A real block adds its ID, a nonempty body and possibly an URL suffix.
      const text =
        second.trust_tier === 'external_untrusted'
          ? untrustedEnvelope('', citation(second.page_id)).text
          : '';
      const expand = { ...pin(second), chunk_ids: ['block:'] };
      const lowerBound = result({ ...info, chunks: [{ offset: 1, text, expand }] });
      if (Buffer.byteLength(JSON.stringify(lowerBound)) > max_bytes) return result();
    }
    const window = store.retrieval.paragraphWindow(
      second.page_id,
      second.block_id,
      'both',
      filter,
      'checked',
    );
    const center = window.get(0);
    if (center?.chunk_id === second.chunk_id && !oversized(center) && protectParagraph(center)) {
      secondary = { ...info, chunks: [] };
      for (const id of request.secondary.chunk_ids) sent.add(id);
      neighbors(window, second.page_id, pin, secondary.chunks, false);
    }
  }
  return result();
}
