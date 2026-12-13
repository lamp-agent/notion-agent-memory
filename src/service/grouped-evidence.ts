import type { MemoryHit, RecallInput } from '../search/memory-ranking.js';
import type { PageSupport } from '../search/supporting-passages.js';
import type { RetrievalInput } from '../storage/retrieval.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import { completeClue } from './clue-disclosure.js';
import { eligibleParagraph } from './compact-recovery.js';
import { sourceVersion, type SourcePins } from './evidence.js';
import {
  type CompactHit,
  type CompactPassage,
  type GroupMember,
  type Grouping,
  wireSize,
} from './memory-disclosure.js';
import { contextCandidates } from '../search/context-candidates.js';

type Output = { hits: CompactHit[]; tokens_used: number };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function block(part: CompactPassage) {
  const pin = part.expand;
  return 'chunk_ids' in pin && pin.chunk_ids.length === 1 && pin.chunk_ids[0]?.startsWith('block:')
    ? pin.chunk_ids[0]
    : undefined;
}

function member(part: CompactPassage): GroupMember {
  return {
    detail_level: part.detail_level,
    excerpt: part.excerpt,
    ...(part.matched_via ? { matched_via: part.matched_via } : {}),
    ...(part.warnings?.length ? { warnings: part.warnings } : {}),
  };
}

function quote(hit: MemoryHit, raw: string) {
  const checked = untrustedEnvelope(raw, hit.url);
  if (!checked.warnings.length)
    return hit.memory.trust_tier === 'external_untrusted' ? checked.text : raw;
}

function matchesPreview(page: CompactHit, hit: MemoryHit, raw: string) {
  if (
    !eligibleParagraph(hit) ||
    hit.page_match ||
    hit.page_id !== page.page_id ||
    hit.memory.trust_tier !== page.trust_tier
  )
    return;
  // A date or participant header may have clipped the preview again.
  return page.excerpt === quote(hit, raw);
}

// Complete the lines already in view. Never cross into a neighboring
// record when an existing edge is itself a newline.
function* extendedLines(text: string, start: number, end: number) {
  const left = !start || text[start] === '\n' ? start : text.lastIndexOf('\n', start - 1) + 1;
  const next = text.indexOf('\n', end);
  const right = text[end - 1] === '\n' ? end : next < 0 ? text.length : next;
  const render = (a: number, b: number) =>
    '[text] ' + (a ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : '');
  const before = text.slice(left, start).trim();
  const after = text.slice(end, right).trim();
  if (before || after) yield render(left, right);
  // Spending the last bytes on half of one long line may prevent a
  // shorter record on another page from fitting.
  if (before && after && text.slice(start, end).includes('\n')) {
    yield render(start, right);
    yield render(left, end);
  }
}

// Membership, order, filters and the page edition all participate in the
// version. The expansion service returns narrower pins for individual quotes.
export function groupEvidence(
  output: Output,
  ranked: { hits: MemoryHit[]; support: PageSupport },
  store: Pick<SqliteStore, 'disclosure' | 'retrieval'>,
  search: RetrievalInput,
  input: RecallInput<SourcePins>,
  { editions, focused, lines }: Grouping,
) {
  const budget = input.max_tokens ?? 2000;
  let payload = output.tokens_used - String(output.tokens_used).length;
  function combine(page: CompactHit, ids: string[], parts: GroupMember[]): CompactHit {
    const { supporting_passages, expand, ...main } = page;
    const edition = editions.get(page.page_id) ?? store.disclosure.sourceEdition(page.page_id);
    editions.set(page.page_id, edition);
    const selection = { ...expand, chunk_ids: ids };
    return {
      ...main,
      expand: { ...selection, expected_version: sourceVersion(selection, [edition]) },
      grouped_passages: parts,
    };
  }

  // Only the support payload shares metadata. Preserve all ordinary page
  // locators, warnings, media fields, dates and any pending reminders.
  const anchors = new Map<string, MemoryHit>();
  const shown = new Set<string>();
  const visible = input.follow_clues ? new Map<string, CompactPassage>() : undefined;
  const originals = new Map(ranked.hits.map((h) => [h.chunk_id, h]));
  for (const [index, page] of output.hits.entries()) {
    const id = block(page);
    if (!id || page.asset_id || page.block_id) continue;
    const prior = page.supporting_passages ?? [];
    const ids = [id];
    for (const part of prior) {
      const key = block(part);
      if (
        !key ||
        part.page_id !== page.page_id ||
        part.trust_tier !== page.trust_tier ||
        part.asset_id ||
        part.block_id ||
        ids.includes(key)
      )
        break;
      ids.push(key);
    }
    if (ids.length !== prior.length + 1) continue;
    if (prior.length) {
      const next = combine(page, ids, prior.map(member));
      const delta = bytes(next) - bytes(page);
      if (delta >= 0) continue;
      output.hits[index] = next;
      payload += delta;
    }
    for (const [i, key] of ids.entries()) {
      shown.add(key);
      visible?.set(key, i === 0 ? page : prior[i - 1]!);
    }
    const hit = originals.get(id);
    if (
      index < 3 &&
      hit &&
      eligibleParagraph(hit) &&
      hit.matched_via === 'retrieval' &&
      !page.warnings?.length &&
      !hit.page_match
    )
      anchors.set(page.page_id, hit);
  }
  const finish = () => {
    // Spend only the final remainder. A completed preview must neither seed
    // another lookup nor displace a reply, clue, date or versioned selector.
    // Complete short paragraphs first. Only then grow the remaining
    // multiline previews, keeping their L0 badges and selectors.
    for (const previews of [focused, lines]) {
      if (!previews?.size) continue;
      for (const page of output.hits) {
        if (page.detail_level !== 'l0' || page.matched_via || page.warnings?.length) continue;
        const id = 'chunk_ids' in page.expand && page.expand.chunk_ids[0];
        if (!id) continue;
        const preview = previews.get(id);
        const hit = originals.get(id);
        if (!hit || !preview) continue;
        const whole = typeof preview === 'string';
        if (!matchesPreview(page, hit, whole ? preview : preview.raw)) continue;
        const text = whole ? hit.excerpt : preview.text;
        if (
          !whole &&
          (hit.matched_via !== 'retrieval' ||
            hit.retrieval?.mode !== 'lexical' ||
            hit.retrieval.rerank_score !== null)
        )
          continue;
        const limit = whole ? 1800 : Buffer.byteLength(text);
        const offers = whole ? [text] : extendedLines(text, preview.start, preview.end);
        for (const raw of offers) {
          const excerpt = quote(hit, raw);
          if (!excerpt) continue;
          const delta = bytes(excerpt) - bytes(page.excerpt);
          if (wireSize(payload + delta) > budget) continue;
          // Check the entire record for warnings only once an extension fits.
          if (!whole && !quote(hit, text)) break;
          if (store.disclosure.full(hit, limit, renderMemoryMarkdown) !== text) break;
          page.excerpt = excerpt;
          if (whole) page.detail_level = 'l2';
          payload += delta;
          break;
        }
      }
    }
    output.tokens_used = wireSize(payload);
    if (output.tokens_used > budget || output.tokens_used !== bytes(output))
      throw new Error('Invalid grouped evidence budget');
  };
  if (
    !anchors.size ||
    budget - wireSize(payload) < 90 ||
    search.modality ||
    input.include_history ||
    input.include_superseded ||
    input.as_of_iso !== undefined
  )
    return finish();
  const choices = contextCandidates(
    [...anchors.values()],
    ranked.support,
    shown,
    store.retrieval,
    search,
    visible &&
      ((hit) => {
        const part = visible.get(hit.chunk_id);
        return !part || completeClue(part, hit);
      }),
  );
  if (!choices.length) return finish();
  const rows = store.disclosure.rows(choices.map((c) => c.hit.chunk_id));
  let added = 0,
    linkedCount = 0;
  const hashes = new Set<string>();
  for (const { hit, via, linked, requires } of choices) {
    if (linked && (linkedCount >= 2 || (requires && !shown.has(requires)))) continue;
    if (shown.has(hit.chunk_id) || hashes.has(hit.chunk_content_hash)) continue;
    const i = output.hits.findIndex((p) => p.page_id === hit.page_id);
    const page = output.hits[i];
    if (!page || !('chunk_ids' in page.expand) || page.expand.chunk_ids.length >= 7) continue;
    const row = rows.get(hit.chunk_id);
    if (!row || row.external_media || row.trust_tier !== page.trust_tier) continue;
    const text = store.disclosure.full(
      hit,
      Math.min(1800, budget - wireSize(payload)),
      renderMemoryMarkdown,
    );
    if (!text?.trim() || text !== hit.excerpt) continue;
    const safe = untrustedEnvelope(text, hit.url);
    if (safe.warnings.length) continue;
    const extra: GroupMember = {
      detail_level: 'l2',
      excerpt: page.trust_tier === 'external_untrusted' ? safe.text : text,
      ...(via === 'nearby' ? { matched_via: via } : {}),
    };
    const next = combine(
      page,
      [...page.expand.chunk_ids, hit.chunk_id],
      [...(page.grouped_passages ?? []), extra],
    );
    const delta = bytes(next) - bytes(page);
    if (wireSize(payload + delta) > budget) continue;
    payload += delta;
    output.hits[i] = next;
    hashes.add(hit.chunk_content_hash);
    shown.add(hit.chunk_id);
    if (linked) linkedCount++;
    if (++added === 6 || budget - wireSize(payload) < 90) break;
  }
  finish();
}
