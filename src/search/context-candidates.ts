import type { MemoryHit } from './memory-ranking.js';
import type { PageSupport } from './supporting-passages.js';
import type { RetrievalInput, RetrievalStore, SearchHit } from '../storage/retrieval.js';
import { recallQuery } from '../storage/recall-query.js';
import { literalIdentifier, retrievalExcerptLength, tokenize } from '../storage/segmenter.js';
import { eligibleParagraph } from '../service/compact-recovery.js';

import { label as speaker, named as mentions, prefix } from './speaker-label.js';
const question = /[?？]/u;
type Offer = { hit: SearchHit; via: 'retrieval' | 'nearby'; score: number };

// A nearby continuation may have no words in common with the question.
// Weigh proximity, topical overlap, replies and bridges between two hits.
// Speaker labels only affect ordering, including in multi-party exchanges.
export function contextCandidates(
  leads: MemoryHit[],
  support: PageSupport,
  shown: ReadonlySet<string>,
  retrieval: RetrievalStore,
  search: RetrievalInput,
): Offer[] {
  const query = search.query.normalize('NFKC').toLowerCase();
  if (query.length > 1024 || literalIdentifier(search.query)) return [];
  const terms = new Set(recallQuery(query).terms);
  if (!terms.size) return [];
  const matches = (h: SearchHit) =>
    new Set(tokenize(h.excerpt.replace(prefix, '')).filter((t) => terms.has(t))).size;
  const anchors = leads.filter((h) => h.excerpt.length < retrievalExcerptLength);
  if (!anchors.length) return [];
  const near = retrieval.paragraphNeighbors(
    anchors.map((h) => h.block_id!),
    search,
  );
  const offers: Offer[] = [];
  const known = new Set<string>(leads.map((h) => h.chunk_content_hash));
  for (const lead of anchors) {
    const window = near.get(lead.block_id!) ?? [];
    const prior = support.get(lead.page_id) ?? [];
    const byOffset = new Map(window.map((item) => [item.offset, item.hit]));
    byOffset.set(0, lead);
    for (const h of [...byOffset.values(), ...prior.map((s) => s.hit)])
      if (shown.has(h.chunk_id)) known.add(h.chunk_content_hash);
    const direct = new Set(prior.filter((s) => s.via === 'retrieval').map((s) => s.hit.chunk_id));
    const options = new Map(window.map(({ offset, hit }) => [hit.chunk_id, { hit, offset }]));
    for (const item of prior)
      if (direct.has(item.hit.chunk_id) && !options.has(item.hit.chunk_id))
        options.set(item.hit.chunk_id, { hit: item.hit, offset: 0 });
    const label = speaker(lead);
    const topical = matches(lead);
    for (const { offset, hit } of options.values()) {
      if (
        shown.has(hit.chunk_id) ||
        !eligibleParagraph(hit) ||
        hit.excerpt.length >= retrievalExcerptLength ||
        hit.page_id !== lead.page_id ||
        hit.content_hash !== lead.content_hash ||
        hit.scope !== lead.scope ||
        hit.data_source_id !== lead.data_source_id
      )
        continue;
      const fromIndex = direct.has(hit.chunk_id);
      const previous = byOffset.get(offset - 1);
      const after = byOffset.get(offset + 1);
      const bridge = !!(
        offset &&
        previous &&
        after &&
        shown.has(previous.chunk_id) &&
        shown.has(after.chunk_id)
      );
      const reply = !!(
        offset &&
        previous &&
        question.test(previous.excerpt) &&
        !question.test(hit.excerpt.trim().slice(-2))
      );
      const name = speaker(hit);
      const named = !!(name && mentions(query, name));
      const coverage = matches(hit);
      // Avoid adding an unrelated aside or a distant speaker-only hit.
      // A reply or intervening paragraph can still supply an omitted noun.
      const leading = lead === leads[0];
      const prompt = !!previous && matches(previous) > 0;
      const pairedReply = reply && (prompt || named || previous === lead);
      const continuation = !!(
        offset &&
        topical &&
        (named || (leading && Math.abs(offset) === 1 && !label))
      );
      if (!coverage && !bridge && !pairedReply && !continuation && !(fromIndex && named && leading))
        continue;
      if (!leading && !fromIndex && !named && !bridge && !pairedReply && coverage < 2) continue;
      const score =
        (1 +
          Math.min(coverage, 4) * 1.4 +
          Number(bridge) * 3 +
          Number(pairedReply) * 3 +
          Number(fromIndex) * 1.5 +
          Number(named) * 2 +
          Number(offset > 0) +
          Number(!!offset && Math.abs(offset) === 1) +
          Number(!!label && name === label)) /
        (1 + leads.indexOf(lead) * 0.65) /
        Math.sqrt(320 + Buffer.byteLength(hit.excerpt));
      offers.push({ hit, via: fromIndex ? 'retrieval' : 'nearby', score });
    }
  }
  return offers
    .filter((o) => !known.has(o.hit.chunk_content_hash))
    .sort((a, b) => b.score - a.score);
}
