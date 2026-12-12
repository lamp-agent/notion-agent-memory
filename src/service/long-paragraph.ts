import type { MemoryHit } from '../search/memory-ranking.js';
import type { PageSupport } from '../search/supporting-passages.js';
import { questionTopics } from '../search/mention-rank.js';
import { paragraphPattern } from '../search/paragraph-match.js';
import { paired } from '../search/support-order.js';
import type { DisclosureStore } from '../storage/disclosure-store.js';
import { retrievalExcerptLength } from '../storage/segmenter.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import { eligibleParagraph } from './compact-recovery.js';

export const leaderFullBytes = 2400;

export function recommendation(query: string) {
  return /\b(?:suggest|recommend|recommendations?|suggestions?)\b|推荐|建议/iu.test(query);
}

function candidate(h: MemoryHit, support: PageSupport) {
  return (
    eligibleParagraph(h) &&
    h.excerpt.length >= retrievalExcerptLength &&
    h.matched_via === 'retrieval' &&
    h.retrieval?.mode === 'lexical' &&
    h.retrieval.rerank_score === null &&
    h.retrieval.lexical_rank &&
    h.score > 0 &&
    !h.page_match &&
    !support
      .get(h.page_id)
      ?.some((s) => s.preferred || s.paired || s.via === 'adjacent' || paired(h, s.hit))
  );
}

// A high score can justify completing the first hit. A different page
// needs corroboration in a short opening span: matching a long list of
// words anywhere in a document would systematically favor longer notes.
// No new search or change to page rank. Use only snapshot-authorized hits.
export function longParagraph(
  store: DisclosureStore,
  hits: readonly MemoryHit[],
  support: PageSupport,
  query: string,
  limit: number,
  compound: boolean,
) {
  if (limit <= leaderFullBytes || query.length > 1024 || recommendation(query)) return;
  const lead = hits[0];
  if (!lead) return;
  const strong =
    lead.retrieval?.lexical_rank === 1 &&
    hits.every((h) => h === lead || lead.score >= 1.35 * (h.page_match?.lexical_score ?? h.score));
  // A multi-part question may require several independent pages. Keep
  // its reading plan unless the lexical lead itself is unambiguous.
  if (compound && !strong) return;
  const pool = hits.slice(0, compound ? 1 : 10).filter((h) => candidate(h, support));
  if (!pool.length) return;
  const patterns = questionTopics(query).map(paragraphPattern);
  if (patterns.length < 3) return;
  const count = (value: string) => {
    const normalized = value.normalize('NFKC');
    return patterns.filter((p) => p.test(normalized)).length;
  };
  const coverage = hits.map((h) => count(h.excerpt));
  for (const hit of pool) {
    const index = hits.indexOf(hit);
    const body = store.full(hit, limit, renderMemoryMarkdown);
    if (!body || Buffer.byteLength(body) <= leaderFullBytes) continue;
    const matches = count(body);
    if (hit === lead && strong) {
      if (
        matches < 3 ||
        hits.some(
          (h, i) =>
            h !== hit && h.excerpt.length < retrievalExcerptLength && coverage[i]! >= matches,
        )
      )
        continue;
    } else {
      const other = Math.max(...coverage.filter((_, i) => i !== index));
      // Match against the complete normalized paragraph. Cutting first
      // could turn a longer code at the boundary into a false exact match.
      const normalized = body.normalize('NFKC');
      const opening = patterns.filter((p) => {
        const result = p.exec(normalized);
        return result && result.index + result[0].length <= 160;
      }).length;
      if (opening < 4 || opening <= other || matches < other + 2) continue;
    }
    if (
      body === store.passage(hit.chunk_id) &&
      !body.includes('\0') &&
      !untrustedEnvelope(body, hit.url).warnings.length
    )
      return { index, body };
  }
}
