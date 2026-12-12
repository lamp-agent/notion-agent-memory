import type { SearchHit } from '../storage/retrieval.js';
import { recallQuery } from '../storage/recall-query.js';
import { literalIdentifier, retrievalExcerptLength, tokenize } from '../storage/segmenter.js';
import type { MemoryHit } from './memory-ranking.js';
import { personalLookup } from './passage-selection.js';
import type { PageSupport, Support } from './supporting-passages.js';

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
const question = /[?？][”’"']?\s*$/u;
const firstPerson = /\b(?:i|my|mine|we|our)\b|我/iu;
const quantity = /\p{N}|[零一二两三四五六七八九十百千万]+[年月日天周次个件只张本台点小时分秒]/u;
const time =
  /\b(?:yesterday|today|tomorrow|ago|since|last|recently)\b|昨天|今天|明天|上周|上月|去年|最近|之前/iu;

function paragraph(h: SearchHit) {
  return (
    h.block_type === 'paragraph' &&
    !!h.block_id &&
    h.chunk_kind === 'text_block' &&
    !h.asset_id &&
    !h.modality &&
    !h.external_media
  );
}

// A number in an unrelated sentence, a repeated question or the page title
// alone cannot turn a lexical match into an observation about the subject.
function evidence(hit: SearchHit, topics: Set<string>, personal: boolean) {
  const text = hit.excerpt;
  if (text.length >= retrievalExcerptLength || (personal && !firstPerson.test(text))) return 0;
  let best = 0;
  for (const { segment } of sentences.segment(text)) {
    if (question.test(segment) || (personal && !firstPerson.test(segment))) continue;
    const terms = new Set(tokenize(segment).filter((t) => topics.has(t)));
    const concrete = quantity.test(segment) || time.test(segment);
    if (!terms.size || (!personal && !concrete) || (terms.size < 2 && !concrete)) continue;
    best = Math.max(best, Math.min(3, terms.size) + (concrete ? 2 : 0));
  }
  return best && best + Number(hit.context_before === null);
}

// An immediate reply can itself be a direct match. Preserve the pair even
// when its retrieval label does not identify it as an adjacent paragraph.
export function paired(main: SearchHit, h: SearchHit) {
  if (question.test(main.excerpt))
    return !!main.context_after && h.excerpt.startsWith(main.context_after);
  return (
    question.test(h.excerpt) && !!main.context_before && h.excerpt.endsWith(main.context_before)
  );
}

/** Redistribute only existing support slots. The verified input contains
 * hydrated primary matches in retrieval order, never additional citations. */
export function orderSupport(
  query: string,
  pages: readonly MemoryHit[],
  verified: readonly SearchHit[],
  original: PageSupport,
): PageSupport {
  const personal = personalLookup(query);
  if (
    !original.size ||
    literalIdentifier(query.trim()) ||
    (!personal && (!question.test(query) || /\b(?:you|your|yours)\b|[你您]/iu.test(query)))
  )
    return original;
  const topics = new Set(recallQuery(query).terms);
  if (!topics.size || topics.size > 128) return original;
  const groups = new Map<string, SearchHit[]>();
  for (const h of verified) {
    if (!original.has(h.page_id) || !paragraph(h)) continue;
    const group = groups.get(h.page_id) ?? [];
    group.push(h);
    groups.set(h.page_id, group);
  }

  let result = original;
  for (const main of pages) {
    const old = original.get(main.page_id);
    const group = groups.get(main.page_id);
    if (
      !old?.length ||
      old.length > 2 ||
      !group ||
      !paragraph(main) ||
      main.page_match ||
      main.matched_via !== 'retrieval' ||
      main.retrieval?.mode !== 'lexical' ||
      main.retrieval.rerank_score !== null ||
      !main.retrieval.lexical_rank
    )
      continue;
    const direct = group.filter(
      (h) =>
        h.content_hash === main.content_hash &&
        h.scope === main.scope &&
        h.data_source_id === main.data_source_id &&
        h.block_id !== main.block_id &&
        h.chunk_content_hash !== main.chunk_content_hash,
    );
    const fixed = new Set(
      old.filter(
        (s) =>
          s.paired ||
          s.via === 'adjacent' ||
          paired(main, s.hit) ||
          !direct.some((h) => h.chunk_id === s.hit.chunk_id) ||
          s.hit.excerpt.trim() === query.trim(),
      ),
    );
    const slots = old.length - fixed.size;
    const preferred = old.find((s) => s.preferred && !fixed.has(s));
    if (!slots || (slots === 1 && preferred)) continue;
    const movable = old.filter((s) => !fixed.has(s));
    const seen = new Set(old.map((s) => s.hit.chunk_content_hash));
    const candidates = movable.map((s) => ({
      support: s,
      score: evidence(s.hit, topics, personal) + Number(s.preferred),
    }));
    for (const hit of direct) {
      if (seen.has(hit.chunk_content_hash)) continue;
      seen.add(hit.chunk_content_hash);
      const score = evidence(hit, topics, personal);
      if (score) candidates.push({ support: { hit, via: 'retrieval', preferred: false }, score });
    }
    // Retain original ordering on ties. Never evict an existing preferred
    // observation, even if several new candidates have stronger local evidence.
    candidates.sort((a, b) => b.score - a.score);
    const chosen = candidates.slice(0, slots).map((c) => c.support);
    if (preferred && !chosen.includes(preferred)) chosen[slots - 1] = preferred;
    if (chosen.every((s, i) => s === movable[i])) continue;
    if (personal && !fixed.has(old[0]!)) chosen[0] = { ...chosen[0]!, preferred: true };
    if (result === original) result = new Map(original);
    result.set(
      main.page_id,
      old.map((s) => (fixed.has(s) ? s : chosen.shift()!)),
    );
  }
  return result;
}
