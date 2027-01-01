import type { DecisionCheck, DecisionContext } from '../storage/decision-window.js';
import { planRecovery, eligibleParagraph, prioritizeMissing } from './compact-recovery.js';
import { leaderFullBytes, longParagraph, recommendation } from './long-paragraph.js';
import { personalLookup, personalStatement } from '../search/passage-selection.js';
import { MemoryInputError } from '../domain/types.js';
import type { PageSupport, Support } from '../search/supporting-passages.js';
import type { SearchHit } from '../storage/retrieval.js';
import type { MemoryHit } from '../search/memory-ranking.js';
import type { DialoguePlan } from '../search/dialogue-evidence.js';
import type { ReadingPlan } from '../search/compound-evidence.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import type { DisclosureRow, DisclosureStore } from '../storage/disclosure-store.js';
import { recallQuery } from '../storage/recall-query.js';
import { createFocusLocator, retrievalExcerptLength } from '../storage/segmenter.js';
import { focusPreview, headerPreview, isLineText, type LinePreview } from './line-preview.js';
import type { ConsumeAlerts, TriggeredAlert } from './prospective-memory.js';
import { literalPage, renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { expansionFor, type EvidenceFilter, type SourcePins } from './evidence.js';

export type DetailLevel = 'l0' | 'l1' | 'l2' | 'auto_budget';
type Level = Exclude<DetailLevel, 'auto_budget'>;
type Lineage = { from_page_id: string; to_page_id: string; edge_type: 'supersedes' };
type Ranked = {
  hits: MemoryHit[];
  support: PageSupport;
  readingPlan?: ReadingPlan;
  transcriptHeaders?: Set<string>;
  dialogue?: DialoguePlan;
  lineage: Lineage[];
  lineage_truncated: boolean;
};
const explicitFullLimit = 1024 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function shorten(text: string, max: number) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '');
  return cut + '…';
}

// Focus only selected lexical passages. Keep the cached summaries for page titles,
// graph-only associations and short text. Display still quotes and budgets the result.
function focusSummaries(
  store: DisclosureStore,
  hit: SearchHit,
  row: DisclosureRow,
  locate: ReturnType<typeof createFocusLocator>,
  level: DetailLevel,
  grouping?: Grouping,
) {
  if (!hit.block_id || hit.excerpt.length <= 24) return;
  const original =
    hit.excerpt.length >= retrievalExcerptLength ? store.passage(hit.chunk_id) : hit.excerpt;
  const text = original ?? hit.excerpt;
  const focused = focusPreview(text, locate, level === 'l1');
  if (!focused) return;
  const { body, offset, overview, preview } = focused;
  if (text.length > overview && offset > overview / 4) {
    const heading = hit.heading_path.at(-1);
    row.l1_overview =
      row.badge +
      (heading ? shorten(heading, 64) + '\n' : '') +
      body.replaceAll('\r', '').replaceAll('\t', ' ').trim() +
      '\n#' +
      hit.block_id;
  }
  if (preview) {
    row.l0_abstract = row.badge + preview.raw.trim();
    // Flattening preserves offsets, trimming does not. Only retain bounded
    // originals already read for a focused, multiline native paragraph.
    if (
      grouping?.focused &&
      original &&
      text.length > overview &&
      isLineText(text) &&
      preview.raw === preview.raw.trim() &&
      row.badge === '[text] ' &&
      !row.external_media &&
      eligibleParagraph(hit)
    ) {
      (grouping.lines ??= new Map()).set(hit.chunk_id, { text, ...preview });
    }
    // Remember the exact generated view only for a single cut of a whole
    // paragraph. Never infer which ellipses were added from stored text.
    if (
      hit.excerpt.length < retrievalExcerptLength &&
      body === hit.excerpt &&
      row.badge === '[text] ' &&
      !row.external_media &&
      !/[\r\n\t]/u.test(text)
    )
      return row.l0_abstract;
  }
}

// Reclaim some of a displayed date's cost from text already clipped
// at L0. Keep complete short notes, locators and higher levels intact.
function focusedHeader(
  hit: SearchHit,
  row: DisclosureRow,
  locate: ReturnType<typeof createFocusLocator>,
  span?: LinePreview,
) {
  if (!row.l0_abstract.startsWith(row.badge)) return;
  const preview = row.l0_abstract.slice(row.badge.length);
  const shorter = headerPreview(preview, hit.excerpt.length, locate, span);
  if (!shorter) return;
  row.l0_abstract = row.badge + shorter.raw;
  if (span) Object.assign(span, shorter);
}

/** Only native text may supplement a primary hit. Quote each source separately,
 * with its own locator, even when the primary also has a trust envelope. */
type Expansion = ReturnType<ReturnType<typeof expansionFor>>;
function supportingView(
  { hit, via }: Support,
  row: DisclosureRow,
  expand?: Expansion,
  full?: string,
) {
  if (!hit.block_id || row.external_media) return;
  const body = full ?? row.l1_overview;
  const protectedText =
    row.trust_tier === 'external_untrusted'
      ? untrustedEnvelope(body, hit.url)
      : { text: body, warnings: [] };
  return {
    page_id: hit.page_id,
    chunk_id: hit.chunk_id,
    block_id: hit.block_id,
    detail_level: full === undefined ? ('l1' as const) : ('l2' as const),
    matched_via: via,
    trust_tier: row.trust_tier,
    excerpt: protectedText.text,
    warnings: protectedText.warnings,
    ...(expand ? { expand } : {}),
  };
}
type SupportingView = NonNullable<ReturnType<typeof supportingView>>;

function display(
  hit: MemoryHit,
  level: Level,
  rows: Map<string, DisclosureRow>,
  compact: boolean,
  full?: { body: string; external: boolean; paragraphChars?: number },
  needsExpansion = false,
  includeCompactScores = false,
  expand?: Expansion,
  sourceTime?: string,
) {
  const row = rows.get(hit.chunk_id);
  if (!row || (level === 'l2' && !full)) return null;
  const warnings = new Set<string>();
  if (hit.decision?.edited_after_as_of)
    warnings.add('The current edition cannot prove its wording at the requested time.');
  if (hit.decision?.historical_only)
    warnings.add('Historical evidence only. This validity interval has ended.');
  const tier = row.external_media || full?.external ? 'external_untrusted' : row.trust_tier;
  function protect(value: string, url: string, external: boolean) {
    if (!external) return value;
    const safe = untrustedEnvelope(value, url);
    for (const warning of safe.warnings) warnings.add(warning);
    return safe.text;
  }
  const text = (value: string) => protect(value, hit.url, tier === 'external_untrusted');
  const excerpt = text(
    level === 'l0' ? row.l0_abstract : level === 'l1' ? row.l1_overview : full!.body,
  );
  const head = {
    ...(hit.decision ? { decision: hit.decision } : {}),
    page_id: hit.page_id,
    chunk_id: hit.chunk_id,
    detail_level: level,
    trust_tier: tier,
    excerpt,
    ...(full?.paragraphChars === undefined ? {} : { paragraph_chars: full.paragraphChars }),
    ...(sourceTime ? { source_occurred_at: sourceTime } : {}),
    ...(needsExpansion
      ? {
          requested_detail_level: 'l2' as const,
          has_more: true,
        }
      : {}),
    ...(expand ? { expand } : {}),
  };
  if (compact || level === 'l0')
    return {
      ...head,
      ...(includeCompactScores ? { memory_score: hit.memory_score } : {}),
      ...(hit.block_id === null ? {} : { block_id: hit.block_id }),
      ...(hit.asset_id === null ? {} : { asset_id: hit.asset_id }),
      ...(hit.start_ms === null ? {} : { start_ms: hit.start_ms, end_ms: hit.end_ms }),
      ...(hit.page_number === null ? {} : { page_number: hit.page_number }),
      matched_via: hit.matched_via,
      ...(hit.graph_hops === undefined ? {} : { graph_hops: hit.graph_hops }),
      warnings: [...warnings],
    };
  const citations = hit.additional_citations.slice(0, 8).flatMap((c) => {
    const details = rows.get(c.chunk_id);
    if (!details) return [];
    const external = details.trust_tier === 'external_untrusted' || !!details.external_media;
    const safe = (v: string) => protect(shorten(v, 100), c.url, external);
    return [
      {
        ...c,
        speaker: c.speaker === null ? null : safe(c.speaker),
        heading_path: c.heading_path.slice(-4).map(safe),
        context_before: null,
        context_after: null,
      },
    ];
  });
  return {
    ...hit,
    ...head,
    title: text(shorten(hit.title, 140)),
    scope: text(shorten(hit.scope, 100)),
    tags: hit.tags.slice(0, 6).map((tag) => text(shorten(tag, 48))),
    heading_path: hit.heading_path.slice(-4).map((heading) => text(shorten(heading, 100))),
    block_type:
      hit.block_type === null
        ? null
        : /^[a-z][a-z0-9_]{0,50}$/.test(hit.block_type)
          ? hit.block_type
          : text(shorten(hit.block_type, 64)),
    speaker: hit.speaker === null ? null : text(shorten(hit.speaker, 100)),
    context_before: null,
    context_after: null,
    additional_citations: citations,
    citations_truncated: hit.additional_citations.length > citations.length,
    warnings: [...warnings],
  };
}

type Passage = NonNullable<ReturnType<typeof display>> & { supporting_passages?: SupportingView[] };

export type CompactPassage = Pick<SupportingView, 'page_id' | 'trust_tier' | 'excerpt'> & {
  detail_level: Level;
  source_occurred_at?: string;
  decision?: DecisionContext;
  expand: Extract<Expansion, { expected_version: string }>;
  block_id?: string;
  warnings?: string[];
  matched_via?: Exclude<MemoryHit['matched_via'] | Support['via'], 'retrieval'> | 'related';
  graph_hops?: number;
  memory_score?: number;
  asset_id?: string | null;
  start_ms?: number | null;
  end_ms?: number | null;
  page_number?: number | null;
  requested_detail_level?: 'l2';
  has_more?: boolean;
};

// Compact citations use the very same expansion arguments as the detailed
// format. Keep media block IDs: an asset selector does not name its block.
function compactPassage(passage: Passage | SupportingView): CompactPassage {
  const { chunk_id, block_id, warnings, matched_via, expand, ...rest } = passage;
  if (!expand || !('expected_version' in expand)) throw new Error('Missing pinned source');
  return {
    ...rest,
    expand,
    ...(block_id && chunk_id !== 'block:' + block_id ? { block_id } : {}),
    ...(matched_via === 'retrieval' ? {} : { matched_via }),
    ...(warnings.length ? { warnings } : {}),
  };
}

export type GroupMember = Pick<
  CompactPassage,
  'detail_level' | 'excerpt' | 'matched_via' | 'warnings'
>;
export type CompactHit = CompactPassage & {
  /** Zero-based reference to the first full, identical decision in this response. */
  same_decision_as?: number;
  supporting_passages?: CompactPassage[];
  /** Entry i uses the parent selector's chunk_ids[i+1]. */
  grouped_passages?: GroupMember[];
};

function compactHit({ supporting_passages, ...main }: Passage): CompactHit {
  return {
    ...compactPassage(main),
    ...(supporting_passages
      ? { supporting_passages: supporting_passages.map(compactPassage) }
      : {}),
  };
}

// Charge the decimal width of tokens_used itself, including transitions
// across powers of ten. The payload passed here excludes those digits.
export function wireSize(payload: number) {
  let total = payload;
  for (;;) {
    const size = payload + String(total).length;
    if (size === total) return size;
    total = size;
  }
}

const leadingPages = 3;
const personalParagraphBytes = 1024;

function shortMatch(candidate: Support) {
  return candidate.via === 'retrieval' && candidate.hit.excerpt.length < retrievalExcerptLength;
}

function nativeParagraph(h: SearchHit) {
  return h.block_type === 'paragraph' && !h.modality && !h.external_media;
}

function directLexicalLead(lead: MemoryHit) {
  return (
    nativeParagraph(lead) &&
    lead.retrieval?.lexical_rank === 1 &&
    lead.retrieval.mode === 'lexical' &&
    lead.retrieval.rerank_score === null &&
    lead.matched_via === 'retrieval' &&
    lead.excerpt.length >= retrievalExcerptLength
  );
}

// Offer evidence in priority order. The caller checks the actual serialized
// cost, keeps the original primary on every page and rejects duplicates.
function prioritizePersonalEvidence(
  pages: readonly MemoryHit[],
  candidates: readonly Support[][],
  offer: (index: number, candidate: Support) => void,
  upgrade: (index: number, detail: 'l1' | 'l2', limit?: number) => void,
) {
  // A direct match may supply the missing half of a leading paragraph.
  for (const [i, [first]] of candidates.slice(0, leadingPages).entries()) {
    if (first && shortMatch(first)) offer(i, first);
  }
  // Retrieval excerpts can be clipped even for a modestly sized note.
  // Try a bounded full read before dedicating space to secondary details.
  for (const [i, h] of pages.slice(0, leadingPages).entries()) {
    if (nativeParagraph(h) && personalStatement(h.excerpt))
      upgrade(i, 'l2', personalParagraphBytes);
  }
  for (const [i, [, second]] of candidates.slice(0, 2).entries()) {
    if (second && shortMatch(second) && personalStatement(second.hit.excerpt)) offer(i, second);
  }
  // Give later pages a chance to contribute a specific fact before
  // returning to the normal expansion of longer matches.
  for (let i = leadingPages; i < pages.length; i++) {
    const h = pages[i]!;
    if (
      nativeParagraph(h) &&
      h.excerpt.length < retrievalExcerptLength &&
      personalStatement(h.excerpt)
    )
      upgrade(i, 'l1');
    const first = candidates[i]![0];
    if (first?.preferred && shortMatch(first)) offer(i, first);
  }
}

export type Grouping = {
  editions: Map<string, string>;
  focused: Map<string, string> | undefined;
  lines?: Map<string, LinePreview>;
};

/** Used inside the final ranking snapshot. A prospective one-shot is consumed only
 * after reserving enough of this response to carry the complete alert. */
export function packRecall(
  ranked: Ranked,
  store: DisclosureStore,
  input: EvidenceFilter & {
    include_superseded?: boolean;
    pin_sources?: SourcePins;
    include_source_time?: boolean;
    query?: string;
    detail_level?: DetailLevel;
    max_tokens?: number;
    include_compact_scores?: boolean;
  },
  consume?: ConsumeAlerts,
  grouping?: Grouping,
  checks?: DecisionCheck[],
) {
  const compact = input.pin_sources === 'compact';
  // A grouped, single-project clue search can have dozens of observations
  // from the same snapshot. Repeating the same applicability window for
  // every page can consume the budget before a single overview fits.
  const shared =
    grouping?.focused &&
    input.decision_context &&
    input.scope !== undefined &&
    !input.as_of_iso &&
    !input.include_history &&
    !input.include_superseded
      ? new Map<string, { index: number; page: string }>()
      : undefined;
  function decisionKey(hit: Passage) {
    const d = hit.decision;
    // Page summaries can change trust tier when upgraded to a full page.
    // Only use block hits, whose disclosure tier is stable at every level.
    return shared && hit.block_id && d && !d.edited_after_as_of && !d.historical_only
      ? JSON.stringify([hit.trust_tier, d])
      : undefined;
  }
  function packed(hit: Passage) {
    const view = compactHit(hit);
    const key = decisionKey(hit);
    const origin = key ? shared?.get(key) : undefined;
    if (origin && hit.page_id !== origin.page) {
      delete view.decision;
      view.same_decision_as = origin.index;
    }
    return view;
  }
  const hitBytes = (hit: Passage) => bytes(compact ? packed(hit) : hit);
  const level = input.detail_level ?? 'l1';
  const compactBudget = compact && level === 'auto_budget';
  if (!['l0', 'l1', 'l2', 'auto_budget'].includes(level))
    throw new Error('Invalid recall detail level');
  const budget = input.max_tokens ?? (level === 'auto_budget' ? 2000 : undefined);
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 1 || budget > 32768))
    throw new Error('max_tokens must be from 1 to 32768');
  const ids = ranked.hits.flatMap((h) => [
    h.chunk_id,
    ...(ranked.support.get(h.page_id) ?? []).map((s) => s.hit.chunk_id),
    ...(compact || budget !== undefined || level === 'l0'
      ? []
      : h.additional_citations.slice(0, 8).map((c) => c.chunk_id)),
  ]);
  const rows = store.rows([...new Set(ids)]);
  const locate =
    input.query && ranked.hits.length
      ? createFocusLocator(recallQuery(input.query).terms)
      : undefined;
  if (locate) {
    for (const hit of ranked.hits) {
      const row = rows.get(hit.chunk_id);
      if (!row || !hit.retrieval?.lexical_rank) continue;
      const preview = focusSummaries(store, hit, row, locate, level, grouping);
      if (preview) grouping?.focused?.set(hit.chunk_id, preview);
    }
  }
  const result = {
    hits: [] as Passage[],
    ...(checks?.length
      ? {
          decision_checks: checks.slice(0, 4),
          decision_checks_omitted: Math.max(0, checks.length - 4),
        }
      : {}),
    lineage: [] as Lineage[],
    lineage_truncated: ranked.lineage_truncated,
    triggered_prospective_memories: [] as TriggeredAlert[],
    omitted_hits: ranked.hits.length,
    tokens_used: 0,
    token_accounting: 'utf8_bytes_upper_bound' as const,
  };
  // Keep a warning even if no excerpt fits. Drop complete notices only.
  if (budget && result.decision_checks) {
    while (result.decision_checks.length > 1 && wireSize(bytes(result) - 1) > budget) {
      result.decision_checks.pop();
      result.decision_checks_omitted!++;
    }
  }
  const minimum = wireSize(bytes(result) - 1);
  if (budget !== undefined && minimum > budget)
    throw new MemoryInputError(
      `max_tokens is too small for the empty recall response. Provide at least ${minimum}.`,
    );
  // Alerts take priority over excerpts. Counts/false flags reserve their longest
  // possible encoding, so a one-shot will still fit after adding or omitting hits.
  if (consume) {
    const allowance =
      budget === undefined
        ? undefined
        : Math.max(0, budget - bytes({ ...result, tokens_used: budget }) + 2);
    result.triggered_prospective_memories = consume(allowance);
  }
  // Track exact JSON byte deltas while trying candidates. Serializing the
  // entire response per tentative upgrade is quadratic in the hit limit.
  let payload = budget === undefined ? 0 : bytes(result) - 1;
  function admit(delta: number) {
    if (budget === undefined) return true;
    if (wireSize(payload + delta) > budget) return false;
    payload += delta;
    return true;
  }
  let remainingFull = budget ?? explicitFullLimit;
  const occurrences = new Map<string, string | undefined>();
  function occurrence(id: string) {
    if (!input.include_source_time) return;
    if (!occurrences.has(id)) occurrences.set(id, store.sourceOccurrence(id));
    return occurrences.get(id);
  }
  const expand = expansionFor(store, input, grouping?.editions, occurrences);
  function viewOf(h: MemoryHit, detail: Level, needsExpansion = false, fullLimit = remainingFull) {
    if (detail !== 'l2') {
      // A header or overview must not build the full page to choose a
      // representation. Resolve the versioned view only when it is opened.
      const pin =
        needsExpansion || input.pin_sources
          ? expand(h, h.block_id === null && input.pin_sources ? 'auto' : undefined)
          : undefined;
      const time = occurrence(h.page_id);
      const row = rows.get(h.chunk_id);
      if (
        detail === 'l0' &&
        compactBudget &&
        (time ||
          ranked.readingPlan?.participants.has(h.chunk_id) ||
          ranked.transcriptHeaders?.has(h.chunk_id)) &&
        row &&
        locate &&
        h.retrieval?.lexical_rank &&
        nativeParagraph(h)
      ) {
        focusedHeader(h, row, locate, grouping?.lines?.get(h.chunk_id));
        if (ranked.transcriptHeaders?.has(h.chunk_id)) grouping?.lines?.delete(h.chunk_id);
      }
      return display(
        h,
        detail,
        rows,
        compact || budget !== undefined,
        undefined,
        needsExpansion,
        input.include_compact_scores,
        pin,
        time,
      );
    }
    if (!rows.has(h.chunk_id)) return null;
    let original: ReturnType<typeof literalPage>;
    const body = store.full(h, Math.min(fullLimit, remainingFull), (blocks) => {
      const markdown = renderMemoryMarkdown(blocks);
      const page = literalPage(blocks, markdown);
      if (page?.text && page.text !== markdown) {
        original = page;
        return page.text;
      }
      return markdown;
    });
    return body === null ? null : fullView(h, body, original);
  }
  function fullView(h: MemoryHit, body: string, original?: ReturnType<typeof literalPage>) {
    return display(
      h,
      'l2',
      rows,
      compact || budget !== undefined,
      {
        body,
        external: h.block_id === null && store.untrustedBootstrap(h.page_id),
        ...(original?.format === 'annotated'
          ? { paragraphChars: [...body.slice(0, original.paragraphEnd)].length }
          : {}),
      },
      false,
      input.include_compact_scores,
      input.pin_sources ? expand(h, original?.format) : undefined,
      occurrence(h.page_id),
    );
  }
  const personal = personalLookup(input.query ?? '');
  const included: MemoryHit[] = [];
  // Wait until both the three leading previews and the selected page
  // have been admitted. A later match must leave room for short earlier
  // statements. Price the complete exchange before changing any view.
  const allowance = Math.floor(((budget ?? 0) * 7) / 10);
  const priority =
    compactBudget &&
    ranked.hits.length > leadingPages &&
    !personal &&
    !ranked.dialogue &&
    !input.as_of_iso &&
    !input.include_history &&
    !input.include_superseded
      ? longParagraph(
          store,
          ranked.hits,
          ranked.support,
          input.query ?? '',
          allowance,
          !!ranked.readingPlan,
        )
      : undefined;
  function reserveParagraph({ index, body }: NonNullable<typeof priority>) {
    const main = included[index];
    if (!main || main !== ranked.hits[index] || result.hits[index]!.warnings.length) return;
    const view = fullView(main, body);
    if (!view || hitBytes(view) > allowance) return;
    const changes = new Map([[index, view]]);
    for (let i = 0; i < Math.min(index, leadingPages); i++) {
      const h = included[i]!;
      if (
        ranked.support.get(h.page_id)?.some((s) => s.paired || s.preferred || s.via === 'adjacent')
      )
        return;
      if (!eligibleParagraph(h) || h.excerpt.length >= retrievalExcerptLength) continue;
      if (store.full(h, 1200, renderMemoryMarkdown) !== h.excerpt) return;
      const short = fullView(h, h.excerpt);
      if (!short || short.warnings.length || result.hits[i]!.warnings.length) return;
      changes.set(i, short);
    }
    let delta = 0;
    for (const [i, v] of changes) delta += hitBytes(v) - hitBytes(result.hits[i]!);
    if (!admit(delta)) return;
    for (const [i, v] of changes) {
      result.hits[i] = v;
      remainingFull -= Buffer.byteLength(v.excerpt);
    }
  }
  for (const h of ranked.hits) {
    const choices: Level[] =
      level === 'auto_budget' ? ['l0'] : level === 'l2' ? ['l2', 'l1', 'l0'] : [level];
    // A short complete paragraph can be smaller than its abstract with
    // a badge and locator. Try it only if the preview failed admission.
    if (
      level === 'auto_budget' &&
      budget &&
      eligibleParagraph(h) &&
      h.excerpt.length < retrievalExcerptLength &&
      !priority
    )
      choices.push('l2');
    for (const detail of choices) {
      const view = viewOf(h, detail, level === 'l2' && detail !== 'l2');
      if (!view) continue;
      if (budget !== undefined) {
        const count = result.omitted_hits;
        const delta =
          hitBytes(view) +
          Number(result.hits.length > 0) +
          String(count - 1).length -
          String(count).length;
        if (!admit(delta)) continue;
      }
      // Only a delivered hit can serve as the reference. Upgrades retain
      // its position. Never share the actual source pin, text or warnings.
      const key = decisionKey(view);
      if (shared && key && !shared.has(key))
        shared.set(key, { index: result.hits.length, page: view.page_id });
      included.push(h);
      result.hits.push(view);
      result.omitted_hits--;
      if (detail === 'l2') remainingFull -= Buffer.byteLength(view.excerpt);
      if (
        priority &&
        !ranked.readingPlan &&
        included.length === Math.max(leadingPages, priority.index + 1)
      )
        reserveParagraph(priority);
      break;
    }
  }
  // Unbudgeted recall still caps the total growth from supplementary passages.
  let supportBytes = 0;
  const supplements = included.map((h) => {
    const candidates = ranked.support.get(h.page_id) ?? [];
    if (h.block_id || !candidates.length) return candidates;
    const page = rows.get(h.chunk_id)?.l1_overview;
    return candidates
      .filter(({ hit }) => {
        const text = hit.excerpt.replace(/[\r\n\t]/g, ' ').trim();
        return (
          text.length >= retrievalExcerptLength ||
          !page?.includes('\n- ' + text + ' #' + hit.block_id)
        );
      })
      .slice(0, 2);
  });
  function hasSupport(index: number, candidate: Support) {
    return result.hits[index]!.supporting_passages?.some(
      (s) => s.chunk_id === candidate.hit.chunk_id,
    );
  }
  function addSupport(index: number, candidate: Support, complete = false) {
    const main = result.hits[index]!;
    if (
      hasSupport(index, candidate) ||
      (main.detail_level === 'l0' &&
        !complete &&
        !(compactBudget && index < leadingPages && shortMatch(candidate)) &&
        (level !== 'auto_budget' || !candidate.preferred)) ||
      (main.detail_level === 'l2' && !included[index]!.block_id)
    )
      return;
    const row = rows.get(candidate.hit.chunk_id);
    if (!row) return;
    if (locate) focusSummaries(store, candidate.hit, row, locate, 'l1');
    // An exact short paragraph can be cheaper than its overview, which
    // repeats the block anchor already present in the pinned selector.
    let full: string | undefined;
    if (complete) {
      const text = store.full(candidate.hit, Math.min(1800, remainingFull), renderMemoryMarkdown);
      if (!text) return;
      full = text;
    }
    if (
      !complete &&
      compactBudget &&
      main.source_occurred_at &&
      shortMatch(candidate) &&
      nativeParagraph(candidate.hit) &&
      !candidate.hit.heading_path.length
    ) {
      const body = store.full(candidate.hit, remainingFull, renderMemoryMarkdown);
      if (body && row.l1_overview === row.badge + body + '\n#' + candidate.hit.block_id)
        full = body;
    }
    const view = supportingView(
      candidate,
      row,
      input.pin_sources ? expand(candidate.hit) : undefined,
      full,
    );
    if (!view) return;
    const cost =
      bytes(compact ? compactPassage(view) : view) +
      (main.supporting_passages ? 1 : ',"supporting_passages":[]'.length);
    if (budget === undefined && supportBytes + cost > 8192) return;
    if (!admit(cost)) return;
    (main.supporting_passages ??= []).push(view);
    if (full) remainingFull -= Buffer.byteLength(view.excerpt);
    supportBytes += cost;
  }
  // A first-person lookup may match both a short personal statement and
  // a much longer reply. In this case, give the pair a chance to fit before
  // expanding the reply. Never infer authorship or change a page score.
  const deferred: number[] = [];
  function upgrade(i: number, detail: Level, fullLimit?: number) {
    const original = result.hits[i]!;
    if (original.detail_level === 'l2') return true;
    const view = viewOf(included[i]!, detail, false, fullLimit);
    if (!view) return false;
    const updated = original.supporting_passages
      ? { ...view, supporting_passages: original.supporting_passages }
      : view;
    if (!admit(hitBytes(updated) - hitBytes(original))) return false;
    result.hits[i] = updated;
    if (detail === 'l2') remainingFull -= Buffer.byteLength(view.excerpt);
    return true;
  }
  if (compactBudget && ranked.readingPlan) {
    for (const [i, hit] of included.entries()) {
      if (ranked.readingPlan.leaders.has(hit.chunk_id)) upgrade(i, 'l2', leaderFullBytes);
    }
    // Multi-part requests keep every admitted page and the existing
    // leader upgrades before a long first paragraph can use the balance.
    if (priority) reserveParagraph(priority);
    for (const id of ranked.readingPlan.order) {
      const i = included.findIndex((h) => h.chunk_id === id);
      if (i >= 0) {
        if (result.hits[i]!.detail_level === 'l0' && !upgrade(i, 'l2', 1800) && shared)
          // A focused overview can anchor the follow-up even if the
          // participant's complete paragraph is too large for this reply.
          upgrade(i, 'l1');
        continue;
      }
      const page = supplements.findIndex((items) => items.some((s) => s.hit.chunk_id === id));
      if (page < 0) continue;
      // A fixed reply or preferred statement precedes a competing offer.
      // Give it the first chance at the budget even if it shares no terms.
      for (const candidate of supplements[page]!) {
        addSupport(page, candidate, true);
        if (candidate.hit.chunk_id === id) break;
        if (!hasSupport(page, candidate)) addSupport(page, candidate);
      }
    }
  }
  // A fact requested directly can occur at the end of the strongest
  // lexical hit. Recommendation questions often need other context.
  const longer: [number, Support][] = [];
  const prioritize = level === 'auto_budget' && supplements.some(([s]) => s?.preferred);
  const lead = included[0];
  const directLead = lead && directLexicalLead(lead);
  if (
    compactBudget &&
    directLead &&
    result.hits[0]!.detail_level === 'l0' &&
    !personal &&
    !input.as_of_iso &&
    !input.include_history &&
    !input.include_superseded &&
    /[?？]$/u.test(input.query?.trim() ?? '') &&
    !recommendation(input.query ?? '')
  )
    upgrade(0, 'l2');
  // Retain each primary while offering short statements on the leading pages.
  if (prioritize || compactBudget) {
    for (const [i, h] of included.slice(0, leadingPages).entries()) {
      const primary = result.hits[i]!;
      const first = supplements[i]![0];
      if (
        first &&
        (first.preferred || (compactBudget && shortMatch(first))) &&
        h.excerpt.length >= retrievalExcerptLength
      )
        addSupport(i, first);
      if (
        nativeParagraph(h) &&
        h.excerpt.length < retrievalExcerptLength &&
        primary.detail_level === 'l0'
      )
        upgrade(i, 'l2');
    }
  }
  if (compactBudget && personal) {
    // When ranking and lexical search agree on a long lead, complete
    // it before spending on later pages. Keep competing short statements
    // on the same page eligible for the personal evidence pass.
    const second = supplements[0]?.[1];
    if (
      directLead &&
      !(second && shortMatch(second) && personalStatement(second.hit.excerpt)) &&
      !supplements.slice(leadingPages).some(([s]) => s?.preferred && shortMatch(s)) &&
      result.hits[0]!.detail_level === 'l0'
    )
      upgrade(0, 'l2');
    prioritizePersonalEvidence(included, supplements, addSupport, (i, detail, limit) => {
      if (result.hits[i]!.detail_level === 'l0') upgrade(i, detail, limit);
    });
  }
  for (const [i, h] of included.entries()) {
    const first = supplements[i]![0];
    if (level === 'auto_budget' && result.hits[i]!.detail_level === 'l0') {
      const pair =
        i < leadingPages &&
        personal &&
        first &&
        h.block_id &&
        h.excerpt.length >= retrievalExcerptLength;
      if (pair) deferred.push(i);
      // For short native paragraphs the complete source can cost less
      // than an L1 overview repeating a block ID already in the selector.
      const short = shared && eligibleParagraph(h) && h.excerpt.length < retrievalExcerptLength;
      if (
        i >= leadingPages
          ? !short || !upgrade(i, 'l2', Buffer.byteLength(h.excerpt))
          : pair || !upgrade(i, 'l2')
      )
        upgrade(i, 'l1');
    }
    if (!first || hasSupport(i, first)) continue;
    if (level === 'auto_budget' && first.hit.excerpt.length >= retrievalExcerptLength)
      longer.push([i, first]);
    else addSupport(i, first);
  }
  for (const i of deferred) upgrade(i, 'l2');
  for (const [i, item] of longer) addSupport(i, item);
  for (const [i, candidates] of supplements.entries()) {
    if (candidates[1]) addSupport(i, candidates[1]);
  }
  const shown = new Set(result.hits.map((h) => h.page_id));
  for (const edge of ranked.lineage) {
    if (budget !== undefined && (!shown.has(edge.from_page_id) || !shown.has(edge.to_page_id))) {
      result.lineage_truncated = true;
      continue;
    }
    if (budget !== undefined && !admit(bytes(edge) + Number(result.lineage.length > 0))) {
      result.lineage_truncated = true;
      break;
    }
    result.lineage.push(edge);
  }
  // Wait until the ordinary allocation is final. Reclaimed space must
  // buy additional evidence, never replace an existing source or consume
  // a reminder again. These views are private to this one response.
  if (compactBudget && !input.as_of_iso && !input.include_history && !input.include_superseded) {
    const plan = planRecovery(store, rows);
    const pending: { index: number; source: Support }[] = [];
    for (const [index, main] of result.hits.entries()) {
      plan.consider(main, included[index]!);
      for (const source of supplements[index]!) {
        const delivered = main.supporting_passages?.find((p) => p.chunk_id === source.hit.chunk_id);
        if (delivered) plan.consider(delivered, source.hit);
        else if (eligibleParagraph(source.hit)) pending.push({ index, source });
      }
    }
    if (plan.savings) {
      const before = payload;
      const priorSupport = supportBytes;
      payload -= plan.savings;
      for (const { index, source } of prioritizeMissing(pending, input.query ?? ''))
        addSupport(index, source, true);
      if (!plan.commit(admit, supportBytes > priorSupport)) payload = before;
    }
  }
  if (compactBudget && ranked.dialogue) {
    const { offers, replaceable } = ranked.dialogue;
    const extra = store.rows(offers.map((s) => s.hit.chunk_id).filter((id) => !rows.has(id)));
    for (const source of offers) {
      const h = source.hit;
      const index = included.findIndex((page) => page.page_id === h.page_id);
      if (index < 0 || hasSupport(index, source)) continue;
      const row = rows.get(h.chunk_id) ?? extra.get(h.chunk_id);
      if (!row) continue;
      const body = store.full(h, 1800, renderMemoryMarkdown);
      if (!body || body !== h.excerpt) continue;
      const view = supportingView(source, row, expand(h), body);
      if (!view || view.warnings.length) continue;
      const main = result.hits[index]!;
      if (main.trust_tier !== view.trust_tier) continue;
      const prior = main.supporting_passages ?? [];
      const cost =
        bytes(compactPassage(view)) + (prior.length ? 1 : ',"supporting_passages":[]'.length);
      if (prior.length >= 2 || !admit(cost)) {
        // Replace at most one movable supplement. Keep all primary text,
        // already paired replies, warning labels and citation locators.
        const candidates = result.hits
          .flatMap((page, position) => {
            const origin = included[position]!;
            if (
              page !== main &&
              (position < index ||
                prior.length >= 2 ||
                h.scope !== origin.scope ||
                h.data_source_id !== origin.data_source_id ||
                view.trust_tier !== page.trust_tier)
            )
              return [];
            return (page.supporting_passages ?? []).flatMap((part) => {
              const priority = replaceable.get(part.chunk_id);
              if (priority === undefined || part.warnings.length) return [];
              const saving =
                bytes(compactPassage(part)) +
                (page !== main && page.supporting_passages?.length === 1
                  ? ',"supporting_passages":[]'.length
                  : 1);
              return [{ page, part, priority, saving }];
            });
          })
          .sort((a, b) => b.priority - a.priority);
        const swap = candidates.find((c) => admit(cost - c.saving));
        if (!swap) continue;
        const list = swap.page.supporting_passages!;
        list.splice(list.indexOf(swap.part), 1);
        if (!list.length) delete swap.page.supporting_passages;
      }
      (main.supporting_passages ??= []).push(view);
      if (!ranked.support.get(h.page_id)?.includes(source))
        ranked.support.set(h.page_id, [...(ranked.support.get(h.page_id) ?? []), source]);
    }
  }
  // Independently verify the final serialization, including any shortened
  // lineage_truncated flag. The placeholder tokens_used is still zero.
  const output = compact ? { ...result, hits: result.hits.map(packed) } : result;
  // An empty lexical result may just reflect a language mismatch. Offer
  // generic guidance only, never text from another page or a broader scope.
  // Preserve the exact minimum envelope, priority of alerts and all warnings.
  if (
    input.decision_context &&
    input.scope !== undefined &&
    !ranked.hits.length &&
    !checks?.length &&
    !result.triggered_prospective_memories.length
  ) {
    const retry_hint =
      /\p{Script=Han}/u.test(input.query ?? '') && !/[a-z]/i.test(input.query ?? '')
        ? '未找到匹配证据。请先暂停受影响的操作，询问该项目在指定日期适用哪项规则或取值。不要沿用未经核实的草稿。仅在有新线索时用简短主题词和英文译词合查一次，保留原项目和业务日期。'
        : 'No matching evidence. Pause the affected change and ask which rule or value applies to this project at that time. Do not assume a draft is valid. Retry only for a new lead, combining short terms and translations in one query with the same scope and date.';
    const hinted = { ...output, retry_hint };
    hinted.tokens_used = wireSize(bytes(hinted) - 1);
    if (hinted.tokens_used <= (budget ?? Infinity)) return hinted;
  }
  output.tokens_used = wireSize(bytes(output) - 1);
  if (output.tokens_used > (budget ?? Infinity))
    throw new Error('Recall response exceeds max_tokens');
  return output;
}
