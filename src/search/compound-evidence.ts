import type { RetrievalInput, RetrievalStore, SearchHit } from '../storage/retrieval.js';
import { recallQuery } from '../storage/recall-query.js';
import { literalIdentifier, tokenize, retrievalExcerptLength } from '../storage/segmenter.js';
import type { MemoryHit } from './memory-ranking.js';
import { personalLookup } from './passage-selection.js';
import { paired } from './support-order.js';
import type { PageSupport, Support } from './supporting-passages.js';

// Look for distinct, independently searchable parts. Repetition of a single
// question and literal identifiers should retain the usual reading order.
function topics(query: string) {
  // First-person questions already have a dedicated allocation pass. A
  // long reply must not claim the space reserved for short personal notes.
  if (query.length > 1024 || literalIdentifier(query.trim()) || personalLookup(query)) return;
  const parts = query.split(/[?？!！;；，,。\n：:、]|\b(?:and|then|also|while)\b/iu);
  if (parts.length < 2) return;
  const wanted = new Set(recallQuery(query).terms.filter((t) => t.length > 1 || /\d/u.test(t)));
  const distinct = new Set(tokenize(query).filter((t) => wanted.has(t)));
  if (distinct.size < 6 || distinct.size > 96) return;
  const groups = new Map<string, Set<string>>();
  for (const part of parts) {
    if (new Set(tokenize(part).filter((t) => wanted.has(t))).size < 2) continue;
    // Use the same inflections as retrieval when checking for repeated clauses.
    const words = new Set(recallQuery(part).terms.filter((t) => distinct.has(t)));
    groups.set([...words].sort().join(' '), words);
  }
  if (groups.size < 2) return;
  const counts = new Map<string, number>();
  for (const group of groups.values())
    for (const word of group) counts.set(word, (counts.get(word) ?? 0) + 1);
  const unique = [...groups.values()]
    .map((group) => [...group].filter((word) => counts.get(word) === 1))
    .filter((group) => group.length > 0);
  if (unique.length >= 2) return { terms: distinct, unique };
}

type Option = {
  index: number;
  hit: SearchHit;
  support?: Support;
  matches: string[];
  nearby: boolean;
};

export interface ReadingPlan {
  support: PageSupport;
  participants: Set<string>;
  leaders: Set<string>;
  order: string[];
}

function native(hit: SearchHit) {
  return (
    hit.block_id &&
    hit.chunk_id === 'block:' + hit.block_id &&
    hit.block_type === 'paragraph' &&
    hit.chunk_kind === 'text_block' &&
    !hit.asset_id &&
    !hit.external_media &&
    !hit.modality
  );
}

function keep(page: MemoryHit, source: Support, query: string) {
  return (
    source.preferred ||
    source.paired ||
    source.via === 'adjacent' ||
    paired(page, source.hit) ||
    source.hit.excerpt.trim() === query.trim()
  );
}

// Prefer distinctive terms over words shared by many paragraphs. Estimate
// the incremental cost of a new citation versus filling an existing primary.
// packRecall independently checks the exact cost of every possible upgrade.
function priority(o: Option, freq: Map<string, number>, seen: Set<string>, used: Set<number>) {
  const gain = o.matches.reduce(
    (n, t) => n + (seen.has(t) ? 0.35 : 1) / Math.sqrt(freq.get(t)!),
    0,
  );
  const size = Buffer.byteLength(o.hit.excerpt);
  const cost = Math.sqrt(
    (o.support ? 450 : 150) + size + (o.hit.excerpt.length >= retrievalExcerptLength ? 700 : 0),
  );
  const fact = /[\p{N}:：]/u.test(o.hit.excerpt) && !/[?？]$/u.test(o.hit.excerpt.trim());
  return (
    (gain * (o.nearby ? 1.5 : 1) * (fact ? 1.25 : 1) * (used.has(o.index) ? 0.68 : 1)) /
    Math.sqrt(1 + o.index / 3) /
    cost
  );
}

// Each offer refers to one verified paragraph. A title or a context snippet
// is never used as the evidence. Only supplementary slots may change.
export function compoundEvidence(
  query: string,
  pages: readonly MemoryHit[],
  verified: readonly SearchHit[],
  original: PageSupport,
  retrieval: RetrievalStore,
  search: RetrievalInput,
): ReadingPlan | undefined {
  const subjects = topics(query);
  if (!subjects) return;
  const { terms, unique } = subjects;
  const main = pages
    .slice(0, 10)
    .filter(
      (h) =>
        native(h) &&
        h.matched_via === 'retrieval' &&
        h.retrieval?.mode === 'lexical' &&
        h.retrieval.rerank_score === null &&
        h.retrieval.lexical_rank &&
        !h.page_match,
    );
  if (main.length < 2) return;
  const nearby = retrieval.paragraphNeighbors(
    main.map((h) => h.block_id!),
    search,
  );
  const options: Option[] = [];
  const freq = new Map<string, number>();
  for (const page of main) {
    const index = pages.indexOf(page);
    const neighbors = nearby.get(page.block_id!) ?? [];
    const matches = verified.filter((h) => h.page_id === page.page_id);
    const direct = new Set(matches.map((h) => h.chunk_id));
    const old = original.get(page.page_id) ?? [];
    const fixed = old.filter((s) => keep(page, s, query));
    const seen = new Set<string>();
    for (const hit of [page, ...matches, ...neighbors.map((n) => n.hit)]) {
      if (
        !native(hit) ||
        seen.has(hit.chunk_content_hash) ||
        hit.content_hash !== page.content_hash ||
        hit.page_id !== page.page_id ||
        hit.scope !== page.scope ||
        hit.data_source_id !== page.data_source_id ||
        (hit !== page && hit.block_id === page.block_id)
      )
        continue;
      const existing = old.find((s) => s.hit.chunk_content_hash === hit.chunk_content_hash);
      if (existing && existing.hit.chunk_id !== hit.chunk_id) continue;
      seen.add(hit.chunk_content_hash);
      // A repeated question with an unrelated number is not an answer.
      const text = hit === page ? hit.excerpt : hit.excerpt.replace(/[^。.！!？?\n]*[？?]/gu, ' ');
      const evidence = [...new Set(tokenize(text).filter((t) => terms.has(t)))];
      if (evidence.length < 2 || !evidence.some((t) => /\p{L}/u.test(t))) continue;
      const candidate: Option = {
        index,
        hit,
        matches: evidence,
        nearby: neighbors.some((n) => n.hit.chunk_id === hit.chunk_id),
      };
      if (hit !== page) {
        if (fixed.length >= 2 && !fixed.some((s) => s.hit.chunk_id === hit.chunk_id)) continue;
        candidate.support = existing ?? {
          hit,
          via: direct.has(hit.chunk_id) ? 'retrieval' : 'nearby',
          preferred: false,
        };
      }
      options.push(candidate);
      for (const word of evidence) freq.set(word, (freq.get(word) ?? 0) + 1);
    }
  }
  const indexes = new Set(options.map((o) => o.index));
  if (indexes.size < 2 || unique.filter((g) => g.some((w) => freq.has(w))).length < 2) return;
  const participants = new Set([...indexes].map((i) => pages[i]!.chunk_id));
  const leaders = new Set(
    pages
      .slice(0, 2)
      .map((h) => h.chunk_id)
      .filter((id) => participants.has(id)),
  );
  const seenWords = new Set<string>();
  // The first two primary paragraphs get a chance at full text first.
  for (const o of options)
    if (o.index < 2 && !o.support) for (const word of o.matches) seenWords.add(word);
  const support = new Map(original);
  const order: string[] = [];
  const used = new Set<number>();
  const offered = new Set<number>();
  while (options.length && order.length < 12) {
    let best = -1,
      score = 0;
    for (const [i, o] of options.entries()) {
      if (o.support ? offered.has(o.index) : o.index < 2) continue;
      const relevance = priority(o, freq, seenWords, used);
      if (relevance > score) {
        score = relevance;
        best = i;
      }
    }
    if (best < 0) break;
    const o = options.splice(best, 1)[0]!;
    order.push(o.hit.chunk_id);
    for (const w of o.matches) seenWords.add(w);
    used.add(o.index);
    if (o.support) {
      const old = original.get(o.hit.page_id) ?? [];
      const fixed = old.filter((s) => keep(pages[o.index]!, s, query));
      const pool = new Set([...fixed, o.support, ...old]);
      support.set(o.hit.page_id, [...pool].slice(0, 2));
      offered.add(o.index);
    }
  }
  if (offered.size) return { support, participants, leaders, order };
}
