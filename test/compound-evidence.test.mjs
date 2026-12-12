import assert from 'node:assert/strict';
import test from 'node:test';
import { compoundEvidence } from '../dist/search/compound-evidence.js';

const question =
  'How many cobalt bowls passed inspection, and how many linen aprons sold at market?';
const ceramics = '18 cobalt bowls passed inspection.';
const textiles = 'We sold 7 linen aprons at market.';

function block(page_id, id, excerpt, patch = {}) {
  return Object.freeze({
    page_id,
    block_id: id,
    chunk_id: 'block:' + id,
    chunk_content_hash: 'text:' + excerpt,
    content_hash: 'edition:' + page_id,
    data_source_id: 'studio',
    scope: 'autumn',
    chunk_kind: 'text_block',
    block_type: 'paragraph',
    modality: null,
    asset_id: null,
    external_media: false,
    context_before: null,
    context_after: null,
    excerpt,
    ...patch,
  });
}

function main(page, text, rank, patch = {}) {
  return block(page, 'anchor-' + page, text, {
    matched_via: 'retrieval',
    retrieval: { mode: 'lexical', lexical_rank: rank, rerank_score: null },
    ...patch,
  });
}

const kiln = main('p', 'Cobalt bowls in the workshop.', 1);
const stall = main('q', 'Linen aprons on the table.', 2);
const bowls = block('p', 'b', ceramics);
const aprons = block('q', 'a', textiles);
const offer = (hit, via = 'retrieval', preferred = false) => Object.freeze({ hit, via, preferred });

function plan({
  query = question,
  pages = [kiln, stall],
  verified = [],
  original = new Map(),
  near = [],
  onRead = () => {},
} = {}) {
  const search = Object.freeze({
    query,
    limit: 100,
    memory: { scope: 'autumn', as_of_iso: '2024-10-01T00:00:00.000Z' },
  });
  const retrieval = {
    paragraphNeighbors(ids, input) {
      assert.deepEqual(input, search);
      onRead(ids);
      const result = new Map();
      for (const [anchor, hit, offset] of near) {
        if (!ids.includes(anchor.block_id)) continue;
        const neighbors = result.get(anchor.block_id) ?? [];
        neighbors.push({ hit, offset });
        result.set(anchor.block_id, neighbors);
      }
      return result;
    },
  };
  const ranked = Object.freeze(pages);
  const matches = Object.freeze([...ranked, ...verified]);
  return compoundEvidence(query, ranked, matches, original, retrieval, search);
}

function checkOrder(result, pages = [kiln, stall]) {
  const visible = new Set(pages.map((p) => p.chunk_id));
  for (const [page, items] of result.support) {
    const primary = pages.find((p) => p.page_id === page);
    assert.ok(primary);
    assert.ok(items.length <= 2);
    const hashes = new Set([primary.chunk_content_hash]);
    for (const { hit } of items) {
      assert.equal(hit.page_id, page);
      assert.ok(!hashes.has(hit.chunk_content_hash));
      hashes.add(hit.chunk_content_hash);
      visible.add(hit.chunk_id);
    }
  }
  assert.equal(new Set(result.order).size, result.order.length);
  for (const id of result.order)
    assert.ok(visible.has(id), 'Reading order names an omitted source: ' + id);
}

test('both directions can contribute evidence without relabeling a direct match as adjacent', () => {
  for (const sign of [-1, 1]) {
    let anchors;
    const result = plan({
      verified: [bowls],
      near: [
        [kiln, bowls, sign],
        [stall, aprons, -sign],
      ],
      onRead: (ids) => {
        anchors = ids;
      },
    });
    assert.deepEqual(new Set(anchors), new Set([kiln.block_id, stall.block_id]));
    assert.deepEqual(result.support.get('p'), [offer(bowls)]);
    assert.deepEqual(result.support.get('q'), [offer(aprons, 'nearby')]);
    assert.ok(result.order.includes(bowls.chunk_id));
    assert.ok(result.order.includes(aprons.chunk_id));
    checkOrder(result);
  }
});

test('Chinese compound questions can use a direct paragraph and a nearby one on another ranked page', () => {
  const pages = [main('p', '秋季陶瓷展览的日程。', 1), main('q', '周末市场的摊位。', 2)];
  const exhibit = block('p', 'east', '秋季陶瓷展览的开放时间是早上九点。');
  const sales = block('q', 'west', '周末市场出售了十二条棉布围裙。');
  const result = plan({
    query: '秋季陶瓷展览的开放时间是什么时候，周末市场出售了多少条棉布围裙？',
    pages,
    verified: [exhibit],
    near: [[pages[1], sales, -1]],
  });
  assert.deepEqual(result.support.get('p'), [offer(exhibit)]);
  assert.deepEqual(result.support.get('q'), [offer(sales, 'nearby')]);
  checkOrder(result, pages);
});

test('single-topic questions and a single eligible page need no neighborhood lookup', () => {
  const onRead = () => assert.fail('Unexpected neighborhood lookup');
  for (const query of [
    'How many cobalt bowls passed inspection at the winter market?',
    '周末市场出售的棉布围裙总共卖了多少钱？',
    'cobalt-bowls-2024',
    'release-notes-2026:project-archive-2027',
    'How many cobalt bowls did I inspect, and how many linen aprons did I sell at market?',
    '我参观的秋季陶瓷展览几点开放，周末市场出售了多少条棉布围裙？',
  ])
    assert.equal(plan({ query, verified: [bowls, aprons], onRead }), undefined);
  assert.equal(plan({ pages: [kiln], verified: [bowls], onRead }), undefined);
});

test('repeating the same question does not create an independent second subject', () => {
  const one = 'How many blue cobalt bowls passed the winter inspection?';
  assert.equal(plan({ query: one + ' ' + one, verified: [bowls, aprons] }), undefined);
  const variant =
    'How many blue cobalt bowls passed winter inspection, and how many blue cobalt bowls passed the winter inspections?';
  assert.equal(
    plan({ query: variant, verified: [bowls, aprons], onRead: () => assert.fail() }),
    undefined,
  );
});

test('two pages about a single subject cannot supply the missing second subject', () => {
  const pages = [kiln, main('q', 'Cobalt bowls from the workshop.', 2)];
  assert.equal(plan({ pages, verified: [bowls] }), undefined);
});

test('promotion follows the original eligible leading blocks even if a page is omitted', () => {
  const replacement = main('r', 'The new cobalt bowls.', 1, { matched_via: 'supersedes' });
  const pages = [replacement, kiln, stall];
  const result = plan({ pages, verified: [bowls, aprons] });
  assert.deepEqual(result.leaders, new Set([kiln.chunk_id]));
  assert.deepEqual(result.participants, new Set([kiln.chunk_id, stall.chunk_id]));
  assert.ok(result.order.includes(stall.chunk_id));
  checkOrder(result, pages);
});

test('a number in an unrelated sentence and an echoed question cannot replace a topical fact', () => {
  const echo = block('p', 'noise', 'I packed 72 mugs. How many cobalt bowls passed inspection?');
  const result = plan({ verified: [echo, bowls, aprons], near: [[kiln, echo, -1]] });
  assert.ok(result.order.includes(bowls.chunk_id));
  assert.ok(!result.order.includes(echo.chunk_id));
  assert.ok(result.support.get('p').every((s) => s.hit !== echo));
  checkOrder(result);
});

test('a title, a context snippet and an unrelated number do not supply the missing subject', () => {
  const noise = block('p', 'n', 'There were 72 mugs.', {
    title: ceramics,
    context_after: ceramics,
  });
  const result = plan({ verified: [aprons, noise], near: [[kiln, noise, 1]] });
  assert.ok(!result.order.includes(noise.chunk_id));
  assert.ok(!result.support.get('p')?.some((s) => s.hit === noise));
  checkOrder(result);
});

test('verified and neighboring paragraphs must match page, edition, scope and source', () => {
  for (const patch of [
    { page_id: 'unranked' },
    { content_hash: 'old' },
    { scope: 'elsewhere' },
    { data_source_id: 'foreign' },
    { asset_id: 'image' },
    { external_media: true },
    { modality: 'video' },
    { block_type: 'heading_1' },
    { chunk_content_hash: kiln.chunk_content_hash },
  ]) {
    const hit = block('p', 'invalid', ceramics, patch);
    for (const input of [
      { verified: [hit, aprons] },
      { verified: [aprons], near: [[kiln, hit, 1]] },
    ]) {
      const result = plan(input);
      assert.ok(!result.order.includes(hit.chunk_id), JSON.stringify(patch));
      assert.ok(!result.support.get('p')?.some((s) => s.hit === hit), JSON.stringify(patch));
      checkOrder(result);
    }
  }
});

test('a media chunk cannot masquerade as native text through the paragraph type alone', () => {
  const media = block('p', 'm', ceramics, { chunk_kind: 'audio_segment' });
  const result = plan({ verified: [media, aprons] });
  assert.ok(!result.order.includes(media.chunk_id));
  assert.ok(!result.support.get('p')?.some((s) => s.hit === media));
});

test('a primary block cannot be its own supplement under another chunk ID', () => {
  const alias = block('p', 'alias', ceramics, { block_id: kiln.block_id });
  const result = plan({ verified: [alias, aprons] });
  assert.ok(!result.order.includes(alias.chunk_id));
  assert.ok(!result.support.get('p')?.some((s) => s.hit === alias));
});

test('a graph hop, a replacement and a reranked or hybrid page cannot seed evidence', () => {
  for (const patch of [
    { matched_via: 'ppr' },
    { matched_via: 'supersedes' },
    { page_match: { chunk_id: 'page:r', lexical_score: 1 } },
    { retrieval: { ...kiln.retrieval, mode: 'hybrid' } },
    { retrieval: { ...kiln.retrieval, rerank_score: 0 } },
    { modality: 'pdf' },
  ]) {
    const page = main('r', 'Cobalt bowls and linen aprons.', 3, patch);
    const other = block('r', 'other', ceramics);
    const result = plan({
      pages: [kiln, stall, page],
      verified: [bowls, aprons, other],
      near: [[page, other, 1]],
      onRead: (ids) => assert.ok(!ids.includes(page.block_id)),
    });
    assert.ok(!result.support.has('r'));
    assert.ok(!result.order.includes(page.chunk_id) && !result.order.includes(other.chunk_id));
    checkOrder(result);
  }
});

test('a preferred observation and an adjacent reply survive a competing supplement', () => {
  const fixed = Object.freeze([
    offer(block('p', 'reply', 'We counted by hand.'), 'adjacent'),
    offer(block('p', 'preference', 'I prefer to check in daylight.'), 'retrieval', true),
  ]);
  const original = new Map([['p', fixed]]);
  const result = plan({ verified: [bowls, aprons], original });
  assert.deepEqual(result.support.get('p'), fixed);
  assert.equal(original.get('p'), fixed);
  checkOrder(result);
});

test('a directly retrieved question and answer pair stays together alongside a preferred observation', () => {
  const answer = block('p', 'reply', 'Inspection is on Friday.');
  const primary = main('p', 'When is inspection for the cobalt bowls?', 1, {
    context_after: answer.excerpt,
  });
  const fixed = Object.freeze([
    offer(answer),
    offer(block('p', 'preference', 'I prefer to check in daylight.'), 'retrieval', true),
  ]);
  const original = new Map([['p', fixed]]);
  const result = plan({ pages: [primary, stall], verified: [answer, bowls, aprons], original });
  assert.ok(result.support.get('p').includes(fixed[0]));
  assert.ok(result.support.get('p').includes(fixed[1]));
  checkOrder(result, [primary, stall]);
});

test('the same text from a second block does not displace an already selected source', () => {
  const fixed = offer(bowls, 'retrieval', true);
  const duplicate = block('p', 'copy', ceramics);
  const original = new Map([['p', Object.freeze([fixed])]]);
  const result = plan({ verified: [duplicate, bowls, aprons], original });
  assert.deepEqual(result.support.get('p'), [fixed]);
  assert.ok(!result.order.includes(duplicate.chunk_id));
  checkOrder(result);
});
