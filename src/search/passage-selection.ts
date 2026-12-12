import { citation, type RankedSearchHit } from './hybrid-search.js';
import type { MemoryHit } from './memory-ranking.js';
import type { SearchHit } from '../storage/retrieval.js';
import { recallQuery } from '../storage/recall-query.js';
import {
  createFocusLocator,
  literalIdentifier,
  tokenize,
  retrievalExcerptLength,
} from '../storage/segmenter.js';

export function personalLookup(query: string) {
  return (
    /\b(?:i|me|my|mine)\b|我/iu.test(query) &&
    !/\b(?:you|your|yours)\b|[你您]/iu.test(query) &&
    !literalIdentifier(query.trim())
  );
}

type Match = { h: SearchHit; prior: RankedSearchHit };

function paragraph(h: SearchHit) {
  return (
    h.block_type === 'paragraph' && !!h.block_id && !h.modality && !h.asset_id && !h.external_media
  );
}

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
export function personalStatement(text: string) {
  for (const { segment } of sentences.segment(text)) {
    if (/[?？][”’"']?\s*$/u.test(segment)) continue;
    if (/\b(?:i|my|mine|we|our)\b|我/iu.test(segment)) return true;
  }
  return false;
}

// If the best match is literally the question being asked, a direct
// statement covering all its specific terms can be more useful. Require
// two independent terms and keep the original question as a citation.
function answersEcho(query: string, main: SearchHit) {
  if (
    main.excerpt.length >= retrievalExcerptLength ||
    !/[?？]$/u.test(main.excerpt.trim()) ||
    query.trim().normalize('NFKC').toLowerCase() !==
      main.excerpt.trim().normalize('NFKC').toLowerCase()
  )
    return;
  if ([...sentences.segment(main.excerpt)].length !== 1) return;
  const { terms } = recallQuery(query);
  const wanted = new Set(
    tokenize(query).filter((t) => terms.includes(t) && (t.length > 1 || /[a-z0-9]/iu.test(t))),
  );
  if (wanted.size < 2) return;
  return (hit: SearchHit) => {
    for (const { segment } of sentences.segment(hit.excerpt)) {
      if (/[?？][”’"']?\s*$/u.test(segment)) continue;
      const words = new Set(tokenize(segment));
      if ([...wanted].every((term) => words.has(term)) && words.size > wanted.size) return true;
    }
    return false;
  };
}

function preferStatement(main: MemoryHit, { h, prior }: Match): MemoryHit {
  return {
    ...main,
    ...h,
    score: prior.score,
    retrieval: prior.retrieval,
    page_match: { chunk_id: main.chunk_id, lexical_score: main.retrieval!.lexical_score! },
    additional_citations: [
      citation(main),
      ...main.additional_citations.filter((c) => c.chunk_id !== h.chunk_id),
    ],
  };
}

// A reply may repeat query terms far more often than the original statement.
// Keep the lexical winner and seek a second, independently cited observation.
// This is a presentation preference, never evidence of authorship.
export function selectPassages(query: string, pages: MemoryHit[], verified: readonly Match[]) {
  const alternatives = new Map<string, SearchHit>();
  const personal = personalLookup(query);
  if (!personal && !/[?？]$/u.test(query.trim())) return alternatives;
  const eligible = new Map(
    pages
      .filter(
        (h) =>
          paragraph(h) &&
          h.matched_via === 'retrieval' &&
          h.retrieval?.mode === 'lexical' &&
          h.retrieval.rerank_score === null &&
          h.score > 0,
      )
      .map((h) => [h.page_id, h]),
  );
  if (!eligible.size) return alternatives;
  const locate = createFocusLocator(recallQuery(query).terms);
  const groups = new Map<string, Match[]>();
  for (const match of verified) {
    const { h, prior } = match;
    const main = eligible.get(h.page_id);
    if (
      !main ||
      h.chunk_id === main.chunk_id ||
      !paragraph(h) ||
      h.content_hash !== main.content_hash ||
      prior.retrieval.mode !== 'lexical' ||
      prior.retrieval.rerank_score !== null ||
      !prior.retrieval.lexical_score
    )
      continue;
    const group = groups.get(h.page_id) ?? [];
    group.push(match);
    groups.set(h.page_id, group);
  }
  for (const [i, main] of pages.entries()) {
    const group = groups.get(main.page_id);
    if (!group) continue;
    const matches = answersEcho(query, main);
    const answer = matches && group.find(({ h }) => matches(h));
    if (answer) {
      pages[i] = preferStatement(main, answer);
      alternatives.set(main.page_id, main);
      continue;
    }
    if (!personal) continue;
    let best = 0;
    for (const { h, prior } of group) {
      if (
        h.excerpt.length >= retrievalExcerptLength ||
        !personalStatement(h.excerpt) ||
        locate(h.excerpt, retrievalExcerptLength) < 0
      )
        continue;
      // Favor a topical introduction or concrete quantity among close matches.
      const weight =
        prior.score / main.score +
        Number(/\p{N}/u.test(h.excerpt)) * 0.2 +
        Number(h.context_before === null) * 0.2;
      if (weight <= best) continue;
      best = weight;
      alternatives.set(h.page_id, h);
    }
  }
  return alternatives;
}
