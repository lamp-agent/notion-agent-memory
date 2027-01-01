import { z } from 'zod';
import { canonicalHash } from '../domain/types.js';
import { linkTerms, linkRanker, type LinkNode } from '../search/link-rank.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { editionTimes, expansionFor } from './evidence.js';
import { mentionQuestion } from './find-mentions.js';
import { appendPagePin, type LinkedPassage, type PackedPassage } from './group-linked-pins.js';
import {
  native,
  oversized,
  protectParagraph,
  paragraphBudget,
  ParagraphUnavailable,
  type ParagraphSelection,
} from './native-paragraph.js';
import { otherDialogues } from './other-dialogues.js';
import { nativeId, pinnedBlocks, skipBlocks } from './pinned-selector.js';
import { compatibleWindows } from './read-around.js';
import { complementaryExcerpt, type LinkedExcerpt } from './linked-excerpt.js';
import { indirectDialogue, transcriptTurns, type TurnWindow } from './transcript-turns.js';

const previewPins = z
  .array(
    z.strictObject({
      chunk_id: nativeId,
      digest: z.string().regex(/^[0-9a-f]{64}$/u),
    }),
  )
  .min(1)
  .max(10)
  .exactOptional();

// One validity instant per request. The lead filter applies to all hops,
// so no selector may broaden the read to include expired decisions.
const linkedBlocks = pinnedBlocks.extend({
  chunk_ids: z.array(nativeId).min(1).max(16),
  include_history: z.literal(false).exactOptional(),
});

export const linkOptions = z
  .strictObject({
    sources: z.array(linkedBlocks).min(1).max(10),
    question: mentionQuestion,
    share_page_metadata: z
      .boolean()
      .exactOptional()
      .describe(
        'Allow a repeat passage to point to a prior full row by zero-based same_page_as. It keeps its own text and, by default, its own expand. Default false.',
      ),
    group_page_pins: z
      .literal(true)
      .exactOptional()
      .describe(
        'With share_page_metadata true and no dialogue options, keep the original passages and allow same-page blocks to share one ordered expand. Use chunk_index with the earlier selector. Spend saved bytes on additional whole passages.',
      ),
    restore_chunk_ids: z.array(nativeId).min(1).max(48).exactOptional(),
    turn_previews: previewPins.describe(
      'For clipped single-block L0 dialogue previews, use the digest convention of overviews. Allow complete lines from partial dialogues in place of an empty or indirect read. Reuse the selected source pin by chunk_id.',
    ),
    dialogue_overviews: z
      .literal(true)
      .exactOptional()
      .describe(
        'Also allow complete lines from the single-block L1 pins in overviews. Windows may share the result with other passages and the excerpt, always from distinct blocks.',
      ),
    extend_dialogue: z
      .literal(true)
      .exactOptional()
      .describe(
        'Requires max_bytes 3073–8192 and either turn_previews or dialogue_overviews with overviews. Keep the ordinary read and add complete dialogue lines.',
      ),
    search_dialogues: z
      .literal(true)
      .exactOptional()
      .describe(
        'Only for clipped dialogue previews with extend_dialogue:true. Return excerpts from up to three other pages, each with its own expand and offsets. Omit for ordinary notes.',
      ),
    overviews: previewPins.describe(
      'Request at most one additional excerpt using spare bytes. For clipped, selected L1 blocks supply the SHA-256 of the UTF-8 JSON string of the decoded preview, retaining clipping marks but excluding badge and block locator.',
    ),
    skip_chunk_ids: skipBlocks,
    max_bytes: paragraphBudget,
  })
  .refine(
    (args) =>
      !args.group_page_pins ||
      (args.share_page_metadata === true &&
        !args.turn_previews &&
        !args.dialogue_overviews &&
        !args.extend_dialogue &&
        !args.search_dialogues),
    'Use group_page_pins only with share_page_metadata enabled and without dialogue options.',
  )
  .refine((args) => !args.search_dialogues || !!args.extend_dialogue, {
    path: ['search_dialogues'],
    message:
      'Omit search_dialogues for ordinary notes. Dialogue search requires extend_dialogue:true with clipped dialogue previews.',
  })
  .refine(
    ({
      sources,
      overviews = [],
      dialogue_overviews,
      extend_dialogue,
      max_bytes,
      turn_previews: turns = [],
      restore_chunk_ids: restore = [],
      skip_chunk_ids: skip = [],
    }) => {
      const ids = sources.flatMap((s) => s.chunk_ids);
      return (
        (!extend_dialogue ||
          ((max_bytes ?? 3072) > 3072 && (turns.length > 0 || !!dialogue_overviews))) &&
        ids.length <= 48 &&
        new Set(ids).size === ids.length &&
        new Set(restore).size === restore.length &&
        restore.every((id) => ids.includes(id)) &&
        new Set([...overviews, ...turns].map((o) => o.chunk_id)).size ===
          overviews.length + turns.length &&
        turns.every(
          ({ chunk_id }) =>
            !restore.includes(chunk_id) &&
            sources.some((s) => s.chunk_ids.length === 1 && s.chunk_ids[0] === chunk_id),
        ) &&
        overviews.every((o) => ids.includes(o.chunk_id)) &&
        (!dialogue_overviews ||
          overviews.some((o) =>
            sources.some((s) => s.chunk_ids.length === 1 && s.chunk_ids[0] === o.chunk_id),
          )) &&
        skip.every((id) => !ids.includes(id)) &&
        sources.every((s, i) => i === 0 || compatibleWindows(sources[0]!, s))
      );
    },
    'Use distinct native selectors with identical filters and at most 48 blocks. Supply the same as_of_iso instant on every selector or omit it on all. Restore only selected IDs and skip only other IDs.',
  )
  // Zod refinements run on the server but do not appear in tools/list.
  // Expose the structural prerequisites to clients before a read is spent.
  // Matching preview IDs, filters and versions still require the server.
  .meta({
    dependentRequired: {
      search_dialogues: ['extend_dialogue'],
      dialogue_overviews: ['overviews'],
    },
    dependentSchemas: {
      extend_dialogue: {
        required: ['max_bytes'],
        properties: { max_bytes: { type: 'integer', minimum: 3073 } },
        anyOf: [
          { properties: { turn_previews: true }, required: ['turn_previews'] },
          { properties: { dialogue_overviews: true }, required: ['dialogue_overviews'] },
        ],
      },
      group_page_pins: {
        required: ['share_page_metadata'],
        properties: {
          share_page_metadata: { const: true },
          turn_previews: false,
          dialogue_overviews: false,
          extend_dialogue: false,
          search_dialogues: false,
        },
      },
    },
  });
export const linkRequest = z.strictObject({ read_links: linkOptions });
export type LinkRequest = z.infer<typeof linkRequest>;

type Row = ExpansionRow & { original?: string };

// The caller verifies every ordered selector in one read snapshot before entering here.
// Additional sources can only narrow the lead's project and trust boundary.
export function readLinks(
  store: SqliteStore,
  args: LinkRequest['read_links'],
  selections: ParagraphSelection[],
  filter: MemoryFilter,
) {
  const {
    sources,
    question,
    restore_chunk_ids: restore = [],
    skip_chunk_ids: skip = [],
    max_bytes: requested = 3072,
  } = args;
  // A larger unconstrained pack can replace a short answer with a longer
  // indirect lead. Finish exactly the smaller read in this same snapshot.
  // The request hash is always for the actual caller's arguments.
  const max_bytes = args.extend_dialogue ? 3072 : requested;
  const first = selections[0]!.rows[0]!;
  const compatible = (r: Row) =>
    r.scope === first.scope &&
    r.data_source_id === first.data_source_id &&
    r.trust_tier === first.trust_tier;
  const ids = sources.flatMap((s) => s.chunk_ids);
  const excluded = new Set([...ids, ...skip]);
  const pages = new Set<string>();
  const nodes = new Map<string, LinkNode>();
  const rows = new Map<string, { row: Row; text: string }>();
  function add(row: Row) {
    const prior = nodes.get(row.chunk_id);
    if (prior) return prior;
    if (!compatible(row) || oversized(row)) return;
    const text = protectParagraph(row);
    if (!text || !row.original) return;
    rows.set(row.chunk_id, { row, text });
    // Keep rendered citations intact, but never use Markdown link destinations as note text.
    const node: LinkNode = {
      id: row.chunk_id,
      page: row.page_id,
      text: row.original,
      neighbors: [],
    };
    nodes.set(row.chunk_id, node);
    return node;
  }
  const seeds: LinkNode[] = [];
  for (const [i, group] of selections.entries()) {
    const page = group.rows[0]!.page_id;
    if (
      group.editions.length !== 1 ||
      !group.rows.every((r) => native(r) && compatible(r)) ||
      pages.has(page)
    ) {
      if (!i)
        throw new ParagraphUnavailable('Choose visible paragraphs from a single page for the lead');
      continue;
    }
    pages.add(page);
    const selected = store.retrieval.paragraphRows(sources[i]!.chunk_ids, filter, true, page);
    if (
      selected.length !== group.rows.length ||
      selected.some((r) => oversized(r) || !protectParagraph(r))
    ) {
      if (!i) throw new ParagraphUnavailable('Choose complete, unflagged paragraphs for the lead');
      continue;
    }
    for (const row of selected) seeds.push(add(row)!);
  }
  // A window stops independently on either side at any missing or unsafe row.
  // Visit each admitted anchor once. An independently found text match never
  // inherits the position of a physical neighbor across a gap.
  for (const seed of seeds) {
    const r = rows.get(seed.id)!.row;
    const window = store.retrieval.paragraphWindow(
      r.page_id,
      r.block_id!,
      'both',
      filter,
      'checked',
    );
    for (const sign of [1, -1]) {
      const radius = seed.id === first.chunk_id ? 4 : 2;
      for (let d = 1; d <= radius; d++) {
        const row = window.get(sign * d);
        if (!row || row.page_id !== seed.page) break;
        const node = add(row);
        if (!node) break;
        node.neighbors.push({ id: seed.id, offset: sign * d });
      }
    }
  }
  // Two bounded FTS probes. The second can follow a new clue in a reply or
  // a remote paragraph. Only original note text contributes search terms.
  const used = new Set<string>();
  let limited = false;
  function probe(words: string[], markLimit = true) {
    if (!words.length) return;
    const found = store.retrieval.lexicalIds(
      {
        query: words.join(' '),
        scope: first.scope,
        data_source_id: first.data_source_id,
        clueTier: first.trust_tier,
        memory: filter,
      },
      49,
    );
    if (markLimit && found.length > 48) limited = true;
    const extra = found.slice(0, 48).filter((id) => !excluded.has(id) && !nodes.has(id));
    if (extra.length)
      for (const row of store.retrieval.paragraphRows(extra, filter, true)) add(row);
  }
  const rank = linkRanker(question, seeds, nodes.values());
  probe(linkTerms(question, seeds, used));
  const candidates = () => [...nodes.values()].filter((n) => !excluded.has(n.id));
  probe(linkTerms(question, rank(candidates()).ranked.slice(0, 6), used, true));
  const { ranked, reserved, follow } = rank(candidates());
  const dates = new Map(selections.flatMap((s) => s.occurrences));
  const editions = new Map(selections.flatMap((s) => s.editions));
  const pin = expansionFor(
    store.disclosure,
    { ...sources[0]!, pin_sources: true },
    editions,
    dates,
  );
  const asOf = sources[0]!.as_of_iso;
  const time = editionTimes(store.disclosure, asOf);
  const edition = (row: Row) => time(row.page_id, row.page_edited, dates.get(row.page_id));
  const selection = canonicalHash(args);
  const passages: LinkedPassage[] = [];
  let packed: PackedPassage[] | undefined;
  const origins = new Map<string, number>();
  const result = (
    excerpt?: LinkedExcerpt,
    turns?: TurnWindow[],
    replace = false,
    dialogue_matches?: LinkedExcerpt[],
  ) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          selection,
          limited: excerpt || turns || dialogue_matches ? true : limited,
          passages: replace ? [] : (packed ?? passages),
          excerpt,
          // A turn can replace all full passages. Account for its own
          // edition information in the same byte checks as the text.
          turns: asOf
            ? turns?.map((turn) => ({ ...turn, ...edition(rows.get(turn.chunk_id)!.row) }))
            : turns,
          dialogue_matches,
        }),
      },
    ],
  });
  function metadata(row: Row) {
    return {
      page_id: row.page_id,
      ...edition(row),
      trust_tier: row.trust_tier,
      epistemic_status: row.epistemic_status,
      valid_from: row.valid_from,
      valid_until: row.valid_until,
    };
  }
  // All pins here describe a single native block with the same filters.
  // Even an empty shared passage needs a pin. Avoid computing an edition
  // for every remaining search hit once no response could possibly fit.
  const size = () => Buffer.byteLength(JSON.stringify(result()));
  const smallest = { text: '', expand: { ...pin(first), chunk_ids: ['block:'] }, same_page_as: 0 };
  const minimum = Buffer.byteLength(JSON.stringify(JSON.stringify(smallest))) - 2;
  let remaining = max_bytes - size();
  function describe({ row, text }: { row: Row; text: string }) {
    // pin() also records occurrence dates for newly found pages.
    const expand = pin(row);
    const fields = metadata(row);
    const key = args.share_page_metadata ? JSON.stringify(fields) : undefined;
    const origin = key === undefined ? undefined : origins.get(key);
    return origin === undefined
      ? { key, passage: { ...fields, text, expand } }
      : { key: undefined, passage: { text, expand, same_page_as: origin } };
  }
  function append(id: string) {
    if (remaining < minimum) {
      limited = true;
      return false;
    }
    const item = rows.get(id);
    if (!item || minimum + Buffer.byteLength(item.text) > remaining) {
      if (!limited) {
        limited = true;
        remaining = max_bytes - size();
      }
      return false;
    }
    const { key, passage } = describe(item);
    passages.push(passage);
    const used = size();
    if (used > max_bytes) {
      passages.pop();
      limited = true;
      remaining = max_bytes - size();
      return false;
    }
    if (key !== undefined) origins.set(key, passages.length - 1);
    remaining = max_bytes - used;
    return true;
  }
  for (const id of restore) append(id);
  const replies = ranked.slice(0, reserved).filter((row) => append(row.id));
  const trail = remaining >= minimum ? follow(replies) : [];
  // Try one chain within the actual escaped wire budget. A partial chain
  // must not displace other evidence or leave a dangling same_page_as.
  const start = passages.length;
  const before = { remaining, limited };
  const complete = trail.every((row) => append(row.id));
  if (!complete) {
    passages.length = start;
    for (const [key, index] of origins) if (index >= start) origins.delete(key);
    ({ remaining, limited } = before);
  }
  for (const row of ranked.slice(reserved)) {
    if (!complete || !trail.includes(row)) append(row.id);
  }
  // Finish the ordinary read first. A larger selector must never displace
  // a passage or an excerpt, even when its text contains JSON escapes.
  function finish(excerpt?: LinkedExcerpt) {
    const original = result(excerpt);
    if (!args.group_page_pins || !passages.some((p) => 'same_page_as' in p)) return original;
    const shown = new Set<string>();
    if (excerpt && 'chunk_ids' in excerpt.expand) shown.add(excerpt.expand.chunk_ids[0]!);
    const restored = new Set(restore);
    const grouped: PackedPassage[] = [];
    for (const item of passages) {
      if (!('chunk_ids' in item.expand)) return original;
      shown.add(item.expand.chunk_ids[0]!);
      appendPagePin(grouped, item, editions, restored);
    }
    packed = grouped;
    const used = () => Buffer.byteLength(JSON.stringify(result(excerpt)));
    let left = max_bytes - used();
    if (left <= max_bytes - Buffer.byteLength(JSON.stringify(original))) return original;

    // The smallest member still needs the native ID in its parent's pin.
    const member = { text: '', same_page_as: 0, chunk_index: 1 };
    const floor =
      Buffer.byteLength(JSON.stringify(JSON.stringify(member))) - 2 + first.chunk_id.length;
    for (const id of [...restore, ...ranked.map((r) => r.id)]) {
      if (left < floor) break;
      if (shown.has(id)) continue;
      const item = rows.get(id);
      if (!item || floor + Buffer.byteLength(item.text) > left) continue;
      const { key, passage } = describe(item);
      if (appendPagePin(grouped, passage, editions, restored, () => used() <= max_bytes)) {
        if (key !== undefined) origins.set(key, grouped.length - 1);
        shown.add(id);
        left = max_bytes - used();
      }
    }
    return result(excerpt);
  }
  // Only selected, admitted seeds can contribute. A discovered neighbor
  // cannot turn a rejected secondary selection into a readable overview.
  if (!args.overviews && !args.turn_previews) return finish();
  const eligible = new Set(seeds.map((seed) => seed.id));
  const returned: Row[] = [];
  for (const { expand } of passages) {
    if (!('chunk_ids' in expand)) return finish();
    const id = expand.chunk_ids[0]!;
    eligible.delete(id);
    returned.push(rows.get(id)!.row);
  }
  let excerpt: LinkedExcerpt | undefined;
  if (args.overviews && max_bytes - size() >= minimum) {
    const excerptSources = args.overviews.flatMap(({ chunk_id, digest }) => {
      if (!eligible.has(chunk_id)) return [];
      const { row } = rows.get(chunk_id)!;
      return [{ row, digest, expand: pin(row), ...metadata(row) }];
    });
    excerpt = complementaryExcerpt(
      question,
      excerptSources,
      (item) => Buffer.byteLength(JSON.stringify(result(item))) <= max_bytes,
    );
    if (excerpt) {
      if (!('chunk_ids' in excerpt.expand)) return finish(excerpt);
      eligible.delete(excerpt.expand.chunk_ids[0]!);
    }
  }
  // A restoration, selected page, nearby reply, full trail or successful
  // excerpt always keeps its space. Older readers cannot accept mixed results.
  const independent =
    !excerpt &&
    !replies.length &&
    !(complete && trail.length) &&
    !returned.some((row) => pages.has(row.page_id));
  const mayReplace =
    independent &&
    !!args.turn_previews &&
    (!returned.length ||
      indirectDialogue(
        question,
        returned.map((row) => row.original!),
      ));
  if (!mayReplace && !args.dialogue_overviews && !args.extend_dialogue) return finish(excerpt);

  const brief = (args.turn_previews ?? []).flatMap(({ chunk_id, digest }) =>
    eligible.has(chunk_id) ? [{ row: rows.get(chunk_id)!.row, digest, overview: false }] : [],
  );
  const fits = (items: TurnWindow[], replace: boolean) =>
    Buffer.byteLength(JSON.stringify(result(excerpt, items, replace))) <= max_bytes;

  // Finish the original read first, including both neighbors of every L0
  // match that previously fit. Freeze it before offering any new evidence.
  const prior = mayReplace ? transcriptTurns(question, brief, (items) => fits(items, true)) : [];
  const replace = prior.length > 0;
  const singleBlocks = new Set(
    sources.filter((s) => s.chunk_ids.length === 1).map((s) => s.chunk_ids[0]!),
  );
  const overviews = args.dialogue_overviews
    ? args.overviews!.flatMap(({ chunk_id, digest }) =>
        eligible.has(chunk_id) && singleBlocks.has(chunk_id)
          ? [{ row: rows.get(chunk_id)!.row, digest, overview: true }]
          : [],
      )
    : [];

  // An undated window needs at least an empty quote and a native ID.
  // For a dated search the lead's edit warning or occurrence can be
  // longer than the next page's, so only test actual windows there.
  const smallestTurn = { chunk_id: first.chunk_id, start: 0, end: 1, text: '' };
  let turns = prior;
  if (
    args.dialogue_overviews &&
    prior.length < 8 &&
    (asOf || fits([...prior, smallestTurn], replace))
  ) {
    const remaining = mayReplace ? overviews : [...brief, ...overviews];
    const extra = transcriptTurns(
      question,
      remaining,
      (items) => fits([...prior, ...items], replace),
      8 - prior.length,
    );
    turns = [...prior, ...extra];
  }
  const original = turns;
  if (args.extend_dialogue) {
    // Earlier passages and the excerpt have already been removed from
    // eligible. Reuse only the original, validated single-block selections.
    turns = transcriptTurns(
      question,
      [...brief, ...overviews],
      (items) => Buffer.byteLength(JSON.stringify(result(excerpt, items, replace))) <= requested,
      8,
      turns,
    );
  }
  let matches: LinkedExcerpt[] | undefined;
  if (
    args.search_dialogues &&
    Buffer.byteLength(
      JSON.stringify(result(excerpt, original.length ? original : undefined, replace)),
    ) +
      minimum <=
      requested
  ) {
    // No preview pin authorizes another page. As for a linked passage, the
    // candidate needs a checked original, its own metadata and a fresh pin.
    const unavailable = new Set(selections.flatMap((s) => s.rows.map((r) => r.page_id)));
    if (!replace) for (const row of returned) unavailable.add(row.page_id);
    const extra = otherDialogues(
      question,
      [...brief, ...overviews],
      original,
      turns,
      (words) => {
        probe(words, false);
        return candidates().flatMap(({ id, page }) =>
          unavailable.has(page) ? [] : [rows.get(id)!.row],
        );
      },
      (row) => {
        const expand = pin(row);
        return { ...metadata(row), expand };
      },
      (windows, items) =>
        Buffer.byteLength(
          JSON.stringify(result(excerpt, windows.length ? windows : undefined, replace, items)),
        ) <= requested,
    );
    if (extra) ({ turns, matches } = extra);
  }
  return result(excerpt, turns.length ? turns : undefined, replace, matches);
}
