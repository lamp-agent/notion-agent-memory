import assert from 'node:assert/strict';
import test from 'node:test';
import { orderSupport } from '../dist/search/support-order.js';

const query = 'How many labels did I print?';
function block(id, excerpt, patch = {}) {
  return Object.freeze({
    page_id: 'p',
    block_id: id,
    chunk_id: 'block:' + id,
    chunk_content_hash: id,
    content_hash: 'edition',
    data_source_id: 'source',
    scope: 'project',
    chunk_kind: 'text_block',
    block_type: 'paragraph',
    excerpt,
    ...patch,
  });
}

function fixture(overrides = {}) {
  const main = block('a', 'Printing labels takes practice.', {
    matched_via: 'retrieval',
    retrieval: { mode: 'lexical', rerank_score: null, lexical_rank: 1 },
    ...overrides,
  });
  const one = block('b', 'I filed the labels. How many labels can a printer handle?');
  const two = block('c', 'I took 48 photos. Labels are useful.');
  const extra = block('d', 'I printed 36 labels.');
  const verified = Object.freeze([main, one, two, extra]);
  const old = Object.freeze(
    [one, two].map((hit, i) =>
      Object.freeze({
        hit,
        via: 'retrieval',
        preferred: !i,
      }),
    ),
  );
  const original = new Map([['p', old]]);
  return { main, one, two, extra, verified, old, original };
}

test('a topical fact can displace a question but keeps the earlier personal observation', () => {
  const { main, one, two, extra, verified, old, original } = fixture();
  const result = orderSupport(query, [main], verified, original);
  assert.deepEqual(
    result.get('p').map((s) => s.hit),
    [extra, one],
  );
  assert.equal(result.get('p')[0].via, 'retrieval');
  assert.equal(result.get('p')[0].preferred, true);
  assert.equal(result.get('p')[1], old[0]);
  assert.equal(original.get('p'), old);
  assert.deepEqual(
    old.map((s) => s.hit),
    [one, two],
  );
});

test('the factual statement must contain its own topic in Chinese and English', () => {
  const { main, one, two, original } = fixture();
  for (const [q, distractor, evidence] of [
    [query, 'I saw 90 birds. Did I print 10 labels?', 'I printed 11 labels.'],
    ['我买了几张邮票？', '我整理了五本画册。邮票怎么收藏？', '我买了四张邮票。'],
  ]) {
    const indirect = block('e', distractor);
    const direct = block('f', evidence);
    assert.equal(orderSupport(q, [main], [one, two, indirect], original), original);
    const result = orderSupport(q, [main], [one, two, indirect, direct], original);
    assert.equal(result.get('p')[0].hit, direct);
  }
});

test('an adjacent reply retains its slot even if also retrieved as a direct match', () => {
  for (const via of ['adjacent', 'retrieval']) {
    const pair = block('e', 'You can print labels on card.');
    const { main, two, extra } = fixture({
      excerpt: 'What can I print labels on?',
      context_after: pair.excerpt,
    });
    const paired = { hit: pair, via, preferred: false };
    const original = new Map([['p', [paired, { hit: two, via: 'retrieval', preferred: false }]]]);
    const result = orderSupport(query, [main], [main, pair, two, extra], original);
    assert.equal(result.get('p')[0], paired);
    assert.equal(result.get('p')[1].hit, extra);
    assert.equal(result.get('p')[1].preferred, false);
  }
});

test('editions, scope, source, duplicate blocks, media and nonparagraphs limit the candidate pool', () => {
  const { main, one, two, extra, original } = fixture();
  for (const patch of [
    { page_id: 'other' },
    { scope: 'other' },
    { data_source_id: 'other' },
    { content_hash: 'stale' },
    { block_id: main.block_id },
    { chunk_content_hash: main.chunk_content_hash },
    { chunk_content_hash: one.chunk_content_hash },
    { block_type: 'heading_1' },
    { modality: 'image' },
    { external_media: true },
    { asset_id: 'asset' },
    { chunk_kind: 'audio_segment' },
  ]) {
    const candidate = block('e', extra.excerpt, patch);
    assert.equal(orderSupport(query, [main], [main, one, two, candidate], original), original);
  }
});

test('literal, reply, echo, graph, hybrid and reranked lookups retain their original support', () => {
  const { main, verified, original } = fixture();
  for (const q of ['labels-123', 'What labels did you print for me?'])
    assert.equal(orderSupport(q, [main], verified, original), original);
  for (const patch of [
    { page_match: { chunk_id: 'block:x', lexical_score: 1 } },
    { matched_via: 'ppr' },
    { matched_via: 'supersedes' },
    { modality: 'video' },
    { retrieval: { ...main.retrieval, mode: 'hybrid' } },
    { retrieval: { ...main.retrieval, rerank_score: 0 } },
  ])
    assert.equal(orderSupport(query, [{ ...main, ...patch }], verified, original), original);
});
