import type { RetrievalInput, RetrievalStore, SearchHit } from '../storage/retrieval.js';
import type { MemoryHit } from './memory-ranking.js';

export type Support = {
  hit: SearchHit;
  via: 'retrieval' | 'adjacent' | 'nearby';
  preferred: boolean;
  paired?: true;
};
export type PageSupport = Map<string, Support[]>;

function nativeText(h: SearchHit) {
  return h.block_id && !h.asset_id && !h.modality && !h.external_media && h.excerpt.trim();
}

// Reuse the verified ranking, never text from the pre-rerank snapshot. Keep support
// separate from public hits so a spread of a primary hit cannot leak a raw passage.
export function supportingPassages(
  ranked: readonly MemoryHit[],
  verified: readonly SearchHit[],
  retrieval: RetrievalStore,
  search: RetrievalInput,
  alternatives?: ReadonlyMap<string, SearchHit>,
): PageSupport {
  const result: PageSupport = new Map();
  if (search.modality) return result;
  const pages = new Map(
    ranked
      .filter((h) => h.retrieval && !h.modality && !h.external_media)
      .map((h) => [h.page_id, h]),
  );
  function add(h: SearchHit, via: Support['via']) {
    const main = pages.get(h.page_id);
    if (
      !main ||
      !nativeText(h) ||
      h.content_hash !== main.content_hash ||
      h.chunk_content_hash === main.chunk_content_hash ||
      h.block_id === main.block_id
    )
      return;
    const others = result.get(h.page_id) ?? [];
    // Page overviews may already contain three samples. Keep enough
    // alternatives for disclosure to filter those before selecting two.
    const limit = main.block_id ? 2 : 5;
    if (
      others.length >= limit ||
      others.some((s) => s.hit.chunk_content_hash === h.chunk_content_hash)
    )
      return;
    others.push({
      hit: h,
      via,
      ...(paired.has(h.chunk_id) ? { paired: true as const } : {}),
      preferred: alternatives?.get(h.page_id)?.chunk_id === h.chunk_id && !main.page_match,
    });
    result.set(h.page_id, others);
  }
  // A question and its reply can share no words. Only bridge an immediate pair
  // of sibling paragraphs, never a heading, media boundary, or different parent.
  const pairs = [...pages.values()].flatMap((h) =>
    h.block_type === 'paragraph' && h.block_id && (h.context_before || h.context_after)
      ? [h.block_id]
      : [],
  );
  const neighbors = retrieval.pairedParagraphs(pairs, search);
  const paired = new Set(neighbors.map((h) => h.chunk_id));
  const direct = new Set(verified.map((h) => h.chunk_id));
  if (alternatives) for (const h of alternatives.values()) add(h, 'retrieval');
  for (const h of neighbors) add(h, direct.has(h.chunk_id) ? 'retrieval' : 'adjacent');
  for (const h of verified) add(h, 'retrieval');
  return result;
}
