import type { RetrievalInput, SearchHit } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import type { MemoryHit, RecallInput } from '../search/memory-ranking.js';
import type { PageSupport } from '../search/supporting-passages.js';
import { literalIdentifier, retrievalExcerptLength } from '../storage/segmenter.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { searchClues } from '../search/clue-search.js';
import { expansionFor, type SourcePins } from './evidence.js';
import { eligibleParagraph } from './compact-recovery.js';
import { type CompactPassage, wireSize } from './memory-disclosure.js';

type Page = CompactPassage & { supporting_passages?: CompactPassage[] };
type Output = { hits: Page[]; tokens_used: number };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// A preview cannot provide links from words or warnings that the caller
// could not see. Also check the raw text before a badge obscures its prefix.
export function completeClue(part: CompactPassage, hit: SearchHit) {
  if (part.warnings?.length || hit.excerpt.length >= retrievalExcerptLength || !hit.excerpt.trim())
    return false;
  const raw =
    part.detail_level === 'l1'
      ? '[text] ' + hit.excerpt + '\n#' + hit.block_id
      : part.detail_level === 'l0'
        ? '[text] ' + hit.excerpt
        : hit.excerpt;
  const checked = untrustedEnvelope(raw, hit.url);
  if (
    checked.warnings.length ||
    (raw !== hit.excerpt && untrustedEnvelope(hit.excerpt, hit.url).warnings.length) ||
    part.excerpt !== (part.trust_tier === 'external_untrusted' ? checked.text : raw)
  )
    return false;
  return true;
}

// Run once after the original response has been fully packed. The input to
// query expansion is a subset of the text already visible to this caller.
export function appendClues(
  output: Output,
  ranked: { hits: MemoryHit[]; support: PageSupport },
  store: Pick<SqliteStore, 'retrieval' | 'disclosure'>,
  search: RetrievalInput,
  input: RecallInput<SourcePins>,
  limit: number,
) {
  const budget = input.max_tokens ?? 2000;
  // A pinned native block with page and chunk UUIDs alone costs over
  // 200 bytes. External evidence also includes the escaped URL envelope.
  const floor = output.hits.every((h) => h.trust_tier === 'external_untrusted') ? 400 : 200;
  if (
    budget - output.tokens_used < floor ||
    search.query.length > 1024 ||
    literalIdentifier(search.query)
  )
    return;
  const pages = new Map(output.hits.map((h) => [h.page_id, h]));
  const known = new Map<string, SearchHit>();
  const shown = new Set<string>();
  const hashes = new Set<string>();
  for (const h of ranked.hits) {
    known.set(h.chunk_id, h);
    for (const s of ranked.support.get(h.page_id) ?? []) known.set(s.hit.chunk_id, s.hit);
  }
  const seeds: SearchHit[] = [];
  let tier: CompactPassage['trust_tier'] | undefined;
  for (const page of output.hits) {
    for (const part of [page, ...(page.supporting_passages ?? [])]) {
      const id = 'chunk_ids' in part.expand && part.expand.chunk_ids[0];
      const hit = id && known.get(id);
      if (!hit) continue;
      shown.add(hit.chunk_id);
      hashes.add(hit.chunk_content_hash);
      if (
        seeds.length >= 12 ||
        seeds.some((s) => s.chunk_content_hash === hit.chunk_content_hash) ||
        page.matched_via ||
        !eligibleParagraph(hit)
      )
        continue;
      const first = seeds[0];
      if (
        first &&
        (first.data_source_id !== hit.data_source_id ||
          first.scope !== hit.scope ||
          tier !== part.trust_tier)
      )
        continue;
      if (!completeClue(part, hit)) continue;
      tier = part.trust_tier;
      seeds.push(hit);
    }
  }
  if (seeds.length < 2 || !tier) return;
  const matches = searchClues(
    seeds,
    shown,
    store.retrieval,
    { ...search, clueTier: tier },
    pages.size < limit,
    (h) =>
      !hashes.has(h.chunk_content_hash) &&
      !untrustedEnvelope(h.excerpt, h.url).warnings.length &&
      (pages.get(h.page_id)?.supporting_passages?.length ?? 0) < 2 &&
      (!pages.has(h.page_id) || seeds.some((s) => s.page_id === h.page_id)),
  );
  if (!matches.length) return;
  const at = search.memory?.as_of_iso;
  const withheld =
    input.decision_context && at
      ? store.disclosure.decisionWindow.review(
          search.memory ?? {},
          at,
          matches.map((m) => m.hit.page_id),
        )
      : undefined;
  const rows = store.disclosure.rows(matches.map((m) => m.hit.chunk_id));
  const occurrences = new Map<string, string | undefined>();
  const expand = expansionFor(store.disclosure, input, undefined, occurrences);
  let added = 0;
  let bestAdmitted = 0;
  for (const { hit, via, requires, score } of matches) {
    // A highly scored but unusable passage must never set the threshold.
    if (score < bestAdmitted / 3 || withheld?.has(hit.page_id)) continue;
    if (requires && !shown.has(requires)) continue;
    const page = pages.get(hit.page_id);
    if (
      (page ? (page.supporting_passages?.length ?? 0) >= 2 : pages.size >= limit) ||
      hashes.has(hit.chunk_content_hash)
    )
      continue;
    const row = rows.get(hit.chunk_id);
    if (!row || row.external_media || row.trust_tier !== tier) continue;
    const text = store.disclosure.full(
      hit,
      Math.min(1800, budget - output.tokens_used),
      renderMemoryMarkdown,
    );
    if (!text?.trim()) continue;
    const protectedText = untrustedEnvelope(text, hit.url);
    if (protectedText.warnings.length) continue;
    const pin = expand(hit);
    if (!('expected_version' in pin)) throw new Error('Missing related source version');
    const date = !page && input.include_source_time && occurrences.get(hit.page_id);
    const view: Page = {
      page_id: hit.page_id,
      detail_level: 'l2',
      trust_tier: row.trust_tier,
      excerpt: tier === 'external_untrusted' ? protectedText.text : text,
      expand: pin,
      matched_via: via,
      ...(input.decision_context && at && !page
        ? { decision: store.disclosure.decisionWindow.describe(hit.page_id, at) }
        : {}),
      ...(date ? { source_occurred_at: date } : {}),
    };
    const cost =
      bytes(view) + (page && !page.supporting_passages ? ',"supporting_passages":[]'.length : 1);
    const total = wireSize(output.tokens_used - String(output.tokens_used).length + cost);
    if (total > budget) continue;
    if (page) (page.supporting_passages ??= []).push(view);
    else {
      output.hits.push(view);
      pages.set(view.page_id, view);
    }
    hashes.add(hit.chunk_content_hash);
    shown.add(hit.chunk_id);
    bestAdmitted = Math.max(score, bestAdmitted);
    output.tokens_used = total;
    if (++added === 4 || budget - total < floor) break;
  }
  if (bytes(output) !== output.tokens_used || output.tokens_used > budget)
    throw new Error('Invalid related evidence budget');
}
