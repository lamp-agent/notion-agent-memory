import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore } from '../scripts/evidence-utils.mjs';
import { personalLookup } from '../dist/search/passage-selection.js';

function notebook(t) {
  const store = buildStore([
    [
      'I made two Lumen visits on Saturday.',
      'The records were archived.',
      'Lumen visits are visits to Lumen. '.repeat(17),
    ],
    [
      '我在南京开会三天。',
      '另一个项目还在等。',
      '南京开会，南京开会几天，南京开会计划，'.repeat(27),
    ],
  ]);
  t.after(store.close);
  return {
    read: async (query, extra = {}) =>
      (await store.engine.recall({ query, reinforce: false, ...extra })).hits[0],
    at: (h) => store.positions.get(h.block_id)?.turn,
  };
}

test('native evidence selection preserves ranking provenance, explicit anchors and trust', async (t) => {
  const { read, at } = notebook(t);
  for (const [query, text] of [
    ['How many Lumen visits did I make?', 'two Lumen visits'],
    ['我在南京开会几天？', '三天'],
  ]) {
    const hit = await read(query);
    const base = await read(query, { include_history: true });
    assert.equal(at(base), 2);
    assert.equal(at(hit), 2);
    assert.equal(hit.page_id, base.page_id);
    assert.equal(hit.memory_score, base.memory_score);
    assert.equal(hit.relevance, base.relevance);
    assert.equal(hit.chunk_id, base.chunk_id);
    assert.equal(hit.score, hit.retrieval.lexical_score);
    const [detail] = hit.supporting_passages;
    assert.equal(at(detail), 0);
    assert.ok(detail.excerpt.includes(text));
    assert.equal(detail.trust_tier, 'external_untrusted');
    assert.ok(detail.excerpt.includes('#' + detail.block_id.replaceAll('-', '') + '">'));
    assert.match(detail.excerpt, /<\/untrusted_external_memory>$/);
    for (const detail_level of ['l0', 'l1', 'l2', 'auto_budget']) {
      const compact = await read(query, { detail_level, max_tokens: 2500 });
      assert.equal(compact.chunk_id, hit.chunk_id);
      if (detail_level === 'l1' || detail_level === 'auto_budget')
        assert.ok(compact.supporting_passages[0].excerpt.includes(text));
    }
  }
});

test('retrieving a response or a literal keeps the original lexical representative', async (t) => {
  const { read, at } = notebook(t);
  for (const query of [
    'Lumen visits',
    'What did you tell me about Lumen visits?',
    '你建议我在南京开会几天？',
  ]) {
    const hit = await read(query);
    assert.equal(at(hit), 2);
    assert.equal(hit.chunk_id, (await read(query, { include_history: true })).chunk_id);
  }
  for (const query of ['my-lumen-42', '我-42', 'I.B.M', 'Lumen'])
    assert.equal(personalLookup(query), false);
});

test('a non-adjacent personal detail fits ahead of a long reply without replacing a short match', async (t) => {
  const m = buildStore([
    [
      'I packed 4 orchids on Monday.',
      'There were delays.',
      'I packed orchids. How do I move orchids?',
      'A long answer '.repeat(60),
    ],
    [
      '我上周买了五件雨衣。',
      '今天的会议。',
      '我周末买了雨衣，雨衣怎么清洗？',
      '长回复'.repeat(155),
    ],
  ]);
  t.after(m.close);
  for (const [query, snippet] of [
    ['How many orchids did I pack?', '4 orchids'],
    ['我买了多少雨衣？', '五件雨衣'],
  ]) {
    const result = await m.engine.recall({
      query,
      reinforce: false,
      max_tokens: 1600,
      detail_level: 'auto_budget',
    });
    const [main] = result.hits;
    const [detail] = main.supporting_passages;
    assert.equal(m.positions.get(main.block_id).turn, 2);
    assert.equal(m.positions.get(detail.block_id).turn, 0);
    assert.equal(main.page_id, detail.page_id);
    assert.equal(detail.matched_via, 'retrieval');
    assert.ok(detail.excerpt.includes(snippet));
    assert.equal(Buffer.byteLength(JSON.stringify(result)), result.tokens_used);
    assert.ok(result.tokens_used <= 1600);
  }
});

test('a bare question cannot displace the only answer in a tight budget', async (t) => {
  const m = buildStore([
    [
      'Did I miss my Lumen visits?',
      'Internal housekeeping.',
      'Your Lumen visits were two. ' + 'Lumen visits are visits to Lumen. '.repeat(17),
    ],
    ['我的南京会议是哪天？', '另一个项目。', '南京会议是周六。' + '南京会议安排，'.repeat(85)],
  ]);
  t.after(m.close);
  for (const [query, answer] of [
    ['How many Lumen visits did I make?', 'two'],
    ['我的南京会议是哪天？', '周六'],
  ]) {
    const r = await m.engine.recall({
      query,
      reinforce: false,
      detail_level: 'auto_budget',
      max_tokens: 900,
    });
    assert.equal(m.positions.get(r.hits[0].block_id).turn, 2);
    assert.ok(r.hits[0].excerpt.includes(answer));
  }
});

test('a different city with a similar topic cannot replace an exact primary', async (t) => {
  const m = buildStore([
    [
      '我在天津开会两天。',
      'Internal housekeeping.',
      '我在南京开会三天。' +
        'Remaining administrative details will be covered in our next update. '.repeat(8),
    ],
    ['Unrelated text.'],
  ]);
  t.after(m.close);
  const [main] = (
    await m.engine.recall({
      query: '我在南京开会几天？',
      detail_level: 'auto_budget',
      max_tokens: 950,
      reinforce: false,
    })
  ).hits;
  assert.equal(m.positions.get(main.block_id).turn, 2);
  assert.match(main.excerpt, /南京开会三天/);
});

test('personal statements from three independent pages survive before long replies are expanded', async (t) => {
  const sessions = ['north', 'east', 'west'].map((name, i) => [
    'I received ' + (i + 12) + ' orchids from the ' + name + ' site.',
    'Annual planning updates.',
    ('Orchids at the ' + name + ' site include many orchids. ').repeat(41),
  ]);
  const m = buildStore(sessions);
  t.after(m.close);
  const read = (options) =>
    m.engine.recall({ query: 'How many orchids did I receive?', reinforce: false, ...options });
  const brief = await read({ detail_level: 'l0', max_tokens: 3500 });
  const result = await read({ detail_level: 'auto_budget', max_tokens: 3500 });
  assert.equal(result.hits.length, 3);
  assert.deepEqual(
    result.hits.map((h) => h.chunk_id),
    brief.hits.map((h) => h.chunk_id),
  );
  assert.equal(new Set(result.hits.map((h) => h.page_id)).size, 3);
  assert.ok(brief.hits.every((h) => !h.supporting_passages));
  for (const h of result.hits) {
    const [evidence] = h.supporting_passages;
    const { session, turn } = m.positions.get(evidence.block_id);
    assert.equal(turn, 0);
    assert.equal(session, m.positions.get(h.block_id).session);
    assert.ok(evidence.excerpt.includes(sessions[session][0]));
    assert.equal(evidence.trust_tier, 'external_untrusted');
    assert.ok(evidence.excerpt.includes('#' + evidence.block_id.replaceAll('-', '') + '">'));
  }
  assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
  assert.ok(result.tokens_used <= 3500);
});

test('the literal question remains cited when a matching answer is displayed', async (t) => {
  const query = 'When is my acacia workshop?';
  const m = buildStore([
    [query, 'Some intervening material.', 'The acacia workshop begins at noon.'],
  ]);
  t.after(m.close);
  const [main] = (await m.engine.recall({ query, reinforce: false })).hits;
  assert.match(main.excerpt, /noon/);
  assert.equal(m.positions.get(main.block_id).turn, 2);
  const original = main.additional_citations.find((h) => h.chunk_id === main.page_match.chunk_id);
  assert.equal(m.positions.get(original.block_id).turn, 0);
  assert.ok(main.page_match.lexical_score > main.retrieval.lexical_score);
  assert.equal(main.score, main.retrieval.lexical_score);
  assert.ok(!main.additional_citations.some((c) => c.chunk_id === main.chunk_id));
});

test('an echoed question keeps its own citation when other paragraphs name a different subject', async (t) => {
  const query = 'When is my workshop for project X?';
  const m = buildStore([
    [query, 'My workshop for project Y starts on Tuesday.', 'My project X is moving.'],
  ]);
  t.after(m.close);
  const [main] = (await m.engine.recall({ query, reinforce: false })).hits;
  assert.equal(m.positions.get(main.block_id).turn, 0);
  assert.equal(main.page_match, undefined);
});

test('a non-lexical or stale alternate cannot be promoted as the answer to an echoed query', async (t) => {
  const { selectPassages } = await import('../dist/search/passage-selection.js');
  const query = 'When is the green workshop?';
  const store = buildStore([[query, 'The green workshop starts on Tuesday.']]);
  t.after(store.close);
  const [main] = (await store.engine.recall({ query, reinforce: false, include_history: true }))
    .hits;
  assert.equal(store.positions.get(main.block_id).turn, 0);
  const variant = {
    ...main,
    chunk_id: 'block:second',
    block_id: 'second',
    excerpt: 'The green workshop starts on Tuesday.',
  };
  for (const [h, retrieval] of [
    [variant, { ...main.retrieval, mode: 'hybrid' }],
    [variant, { ...main.retrieval, rerank_score: 0.97 }],
    [{ ...variant, content_hash: 'a different edition' }, main.retrieval],
    [{ ...variant, page_id: 'elsewhere' }, main.retrieval],
    [{ ...variant, modality: 'image' }, main.retrieval],
    [{ ...variant, external_media: true }, main.retrieval],
  ]) {
    const pages = [main];
    const extras = selectPassages(query, pages, [{ h, prior: { ...variant, retrieval } }]);
    assert.equal(extras.size, 0);
    assert.equal(pages[0], main);
  }
});
