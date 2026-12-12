import type { SearchHit, RetrievalInput, RetrievalStore } from '../storage/retrieval.js';
import { alternate, isSubject, recallQuery } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';
import { eligibleParagraph } from '../service/compact-recovery.js';

const capitalized = /(?<![\p{L}\p{M}])\p{Lu}[\p{L}\p{M}]{2,}(?![\p{L}\p{M}])/gu;
const noise = new Set(
  `like just also one some any other there here more much very all each out off into only get got over
  not her him his she than back still will them then but our been after before last now about both through
  too well going want know really great good think looks would should could
  这个 那个 可以 因为 所以 我们 他们 你们 已经 还是 还有 现在 如果 今天 昨天 明天 不要 一个 一下 需要`.split(
    /\s+/u,
  ),
);

function withoutLabel(text: string) {
  // Repeated transcript labels are not topical links between statements.
  return text.replace(/^[\p{L}\p{M}\d_. -]{1,48}[:：]\s*/u, '');
}
function terms(text: string, excluded: Set<string>) {
  return new Set(
    tokenize(withoutLabel(text)).filter(
      (t) =>
        isSubject(t) &&
        !noise.has(t) &&
        !excluded.has(t) &&
        /^(?:[\p{Script=Han}]{2,12}|[\p{L}\p{M}]{3,30})$/u.test(t),
    ),
  );
}

// Demand two genuinely different sets of evidence. One repeated heading,
// or the same two words copied onto many pages, gives only one clue.
function distinct(a: string[], b: string[]) {
  return a.some((t) => !b.includes(t)) && b.some((t) => !a.includes(t));
}

type Candidate = { hit: SearchHit; via: 'nearby' | 'related'; score: number; requires?: string };

// Up to one local query, never a provider call. Round-robin keeps a verbose
// lead from taking every term slot. Only complete displayed text is a seed.
export function searchClues(
  seeds: SearchHit[],
  shown: Set<string>,
  retrieval: RetrievalStore,
  input: RetrievalInput,
  allowNewPages: boolean,
  eligible: (hit: SearchHit) => boolean,
): Candidate[] {
  const first = seeds[0];
  if (!first || seeds.length < 2 || !input.clueTier) return [];
  const excluded = new Set(recallQuery(input.query).terms);
  // Retrieval inflections of the same concept do not establish two topics.
  const concepts = new Map<string, string>();
  for (const t of tokenize(input.query)) {
    if (!isSubject(t) || noise.has(t)) continue;
    const variation = alternate(t);
    const key = concepts.get(t) ?? (variation && concepts.get(variation)) ?? t;
    concepts.set(t, key);
    if (variation && excluded.has(variation)) concepts.set(variation, key);
  }
  const topics = seeds.map((h) =>
    tokenize(withoutLabel(h.excerpt)).flatMap((t) => (concepts.has(t) ? [concepts.get(t)!] : [])),
  );
  const anchors = seeds.map((h) => [...terms(h.excerpt, excluded)]);
  const query = new Set<string>();
  for (let i = 0; query.size < 48; i++) {
    let done = true;
    for (const anchor of anchors) {
      if (anchor[i]) {
        query.add(anchor[i]!);
        done = false;
        if (query.size === 48) break;
      }
    }
    if (done) break;
  }
  const local = { ...input, scope: first.scope, data_source_id: first.data_source_id };
  const nearby = retrieval.paragraphNeighbors(
    seeds.map((h) => h.block_id!),
    local,
  );
  const neighbors = new Map<string, Set<number>>();
  const pool = new Map<string, SearchHit>();
  function consider(hit: SearchHit) {
    if (
      !eligibleParagraph(hit) ||
      hit.scope !== local.scope ||
      hit.data_source_id !== local.data_source_id ||
      shown.has(hit.chunk_id) ||
      !eligible(hit)
    )
      return false;
    pool.set(hit.chunk_id, hit);
    return true;
  }
  for (const seed of seeds) {
    for (const { hit, offset } of nearby.get(seed.block_id!) ?? []) {
      if (hit.page_id !== seed.page_id || hit.content_hash !== seed.content_hash || !consider(hit))
        continue;
      const steps = neighbors.get(hit.chunk_id) ?? new Set<number>();
      steps.add(offset);
      neighbors.set(hit.chunk_id, steps);
    }
  }
  if (
    allowNewPages &&
    query.size >= 2 &&
    topics.some((a, i) => topics.slice(i + 1).some((b) => distinct(a, b)))
  ) {
    for (const h of retrieval.lexical({ ...local, query: [...query].join(' ') }, 40))
      if (!pool.has(h.chunk_id) && !seeds.some((s) => s.page_id === h.page_id)) consider(h);
  }
  // Estimate distinctiveness within the filtered shortlist. The same
  // word repeated by many anchors still counts as just one clue.
  const counts = new Map<string, number>();
  const options = Array.from(pool.values(), (hit) => {
    const words = terms(hit.excerpt, excluded);
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { hit, words };
  });
  const gaps: Candidate[] = [];
  const ranked: Candidate[] = [];
  for (const { hit, words } of options) {
    const steps = neighbors.get(hit.chunk_id);
    const bracketed = steps?.has(-1) && steps.has(1);
    const shared = new Set<string>();
    let score = 0;
    const links: { words: string[]; topic: string[] }[] = [];
    for (const [i, anchor] of anchors.entries()) {
      const common = anchor.filter((t) => words.has(t));
      if (!common.length) continue;
      // A common word may help order results, but cannot be the only
      // reason to add a passage. Require a distinctive clue on each side.
      const rare = common.filter((t) => counts.get(t)! <= 2);
      if (rare.length && topics[i]!.length) links.push({ words: rare, topic: topics[i]! });
      let weight = 0;
      for (const term of common) {
        shared.add(term);
        weight += Math.min(1, Buffer.byteLength(term) / 5) / Math.sqrt(counts.get(term)!);
      }
      score += (Math.sqrt(common.length) * weight) / (1 + i / 2);
    }
    // A missing sentence between two cited paragraphs has two structural
    // anchors. Complete it before considering an inferred lexical link.
    if (bracketed && shared.size) {
      gaps.push({ hit, via: 'nearby', score });
      continue;
    }
    // Require the *same* two passages to supply complementary query
    // topics as well as complementary clues in the candidate.
    if (
      !links.some((a, i) =>
        links.slice(i + 1).some((b) => distinct(a.topic, b.topic) && distinct(a.words, b.words)),
      )
    )
      continue;
    ranked.push({
      hit,
      via: steps ? 'nearby' : 'related',
      score: Math.sqrt(links.length) * score,
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  // A bridge may identify a previously ambiguous nearby name.
  // Use only neighbors already in this shortlist, never another query.
  const result = gaps.sort((a, b) => b.score - a.score);
  for (const candidate of ranked) {
    result.push(candidate);
    if (candidate.via !== 'related') continue;
    // Sentence-initial capitalization alone does not identify a person.
    const names = new Set(
      [...withoutLabel(candidate.hit.excerpt).matchAll(capitalized)]
        .filter((m) => /[\p{L}\p{M}]\s+$/u.test(m.input.slice(0, m.index)))
        .map((m) => m[0]),
    );
    const novel = new Set(
      [...names].filter((name) => {
        const token = name.toLowerCase();
        return counts.get(token) === 2 && !anchors.some((a) => a.includes(token));
      }),
    );
    if (!novel.size) continue;
    for (const { hit } of options) {
      if (!neighbors.has(hit.chunk_id)) continue;
      if (
        withoutLabel(hit.excerpt)
          .match(capitalized)
          ?.some((name) => novel.has(name))
      )
        result.push({
          hit,
          via: 'nearby',
          requires: candidate.hit.chunk_id,
          score: candidate.score,
        });
    }
  }
  return result;
}
