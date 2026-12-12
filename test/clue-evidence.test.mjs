import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore, options } from '../scripts/evidence-utils.mjs';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

const request = { ...options, pin_sources: 'compact', follow_clues: true };
const first = 'The archive uses Indigo Range.';
const second = 'The catalogue uses Maple Whistle.';
const bridge = 'Ask Nadia to bring Indigo Range to Maple Whistle.';
const address = 'Nadia moved to Gate 12.';
const query = 'Where are the archive and the catalogue?';

function setup(t, pages) {
  const context = buildStore(pages);
  t.after(context.close);
  const read = async (extra = {}) => {
    const req = { ...request, query, ...extra };
    const result = await context.engine.recall(req);
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= req.max_tokens);
    return result;
  };
  return { ...context, read };
}

test('a name in a visible bridge disambiguates a neighboring paragraph only after the bridge fits', async (t) => {
  const { read, engine } = setup(t, [[first, address], [second], [bridge]]);
  const before = await read({ follow_clues: false });
  const after = await read();
  assert.equal(before.hits.length, 2);
  assert.equal(after.hits.length, 3);
  const newPage = after.hits.at(-1);
  assert.equal(newPage.matched_via, 'related');
  assert.ok(newPage.excerpt.includes(bridge));
  const note = after.hits.find((h) => h.excerpt.includes(first)).supporting_passages[0];
  assert.equal(note.matched_via, 'nearby');
  assert.ok(note.excerpt.includes(address));
  assert.deepEqual(await read({ limit: 2 }), before);
  assert.deepEqual(await read({ max_tokens: after.tokens_used }), after);
  const smaller = await read({ max_tokens: after.tokens_used - 1 });
  assert.deepEqual(smaller.hits, [...before.hits, newPage]);
  assert.deepEqual(await read({ max_tokens: smaller.tokens_used - 1 }), before);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  for (const [part, quote] of [
    [note, address],
    [newPage, bridge],
  ]) {
    const expanded = await reader.expand({ ...part.expand, verify_quote: quote });
    const data = JSON.parse(expanded.content[0].text);
    assert.equal(data.source_version, part.expand.expected_version);
    assert.equal(data.quote_check.status, 'found');
  }
});

test('a topical gap between two visible siblings takes priority over another match', async (t) => {
  const gap = 'The crate contained the last copy.';
  const { read } = setup(t, [
    [
      'The archive received a heavy crate.',
      gap,
      'The catalogue is here.',
      'Another heavy crate arrived.',
    ],
  ]);
  const plain = await read({ follow_clues: false });
  const result = await read();
  const support = result.hits[0].supporting_passages;
  assert.equal(support.length, 2);
  assert.deepEqual(support[0], plain.hits[0].supporting_passages[0]);
  assert.equal(support[1].matched_via, 'nearby');
  assert.ok(support[1].excerpt.includes(gap));
});

test('speaker names, copied seeds and an isolated identifier cannot authorize a detour', async (t) => {
  for (const [pages, q] of [
    [[['Marina Jones: Ink'], ['Marina Jones: Paper', 'Marina Jones: Later']], 'Ink paper'],
    [[[first], [first], [bridge]], query],
    [[['W-824 ' + first], ['W-824 ' + second], [bridge]], 'W-824'],
  ]) {
    const { read } = setup(t, pages);
    assert.deepEqual(await read({ query: q }), await read({ query: q, follow_clues: false }));
  }
});

test('a Chinese bridge retains the original source day, XML and a byte-exact citation', async (t) => {
  const { read, engine, positions } = setup(t, [
    ['仓库保管蓝色瓷器。'],
    ['展厅负责银色奖杯。'],
    ['蓝色瓷器和银色奖杯交给林师傅，编号 <甲> & 乙。'],
  ]);
  const page = [...positions.values()][2].page_id;
  const day = '2024-02-12';
  engine.store.db
    .prepare('UPDATE sources SET raw_properties_json=?,occurred_at=? WHERE page_id=?')
    .run(
      JSON.stringify({ 'Occurred At': { type: 'date', date: { start: day } } }),
      new Date(day).toISOString(),
      page,
    );
  const args = { query: '仓库和展厅的负责人是谁？', include_source_time: true };
  const after = await read(args);
  const hit = after.hits.find((h) => h.page_id === page);
  assert.equal(hit.matched_via, 'related');
  assert.equal(hit.source_occurred_at, day);
  assert.match(hit.excerpt, /&lt;甲&gt; &amp; 乙/);
  assert.deepEqual(
    await read({ ...args, max_tokens: after.tokens_used - 1 }),
    await read({ ...args, follow_clues: false }),
  );
});

test('the second search stays in SQLite even after provider reranking', async (t) => {
  const { engine } = setup(t, [[first], [second], [bridge]]);
  const calls = [];
  const now = () => Date.parse('2025-01-01T00:00:00Z');
  const hybrid = new HybridSearch(
    engine.store,
    {
      embeddingModel: null,
      rerankModel: 'fixture',
      async rerank(question, documents) {
        calls.push({ question, documents });
        return documents.map((_, index) => ({ index, score: 1 / (1 + index) }));
      },
    },
    now,
  );
  const ranking = new MemoryRanking(engine.store, hybrid, { now });
  const result = await ranking.recall({ ...request, query });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].question, query);
  assert.equal(calls[0].documents.length, 2);
  assert.ok(!calls[0].documents.join('').includes(bridge));
  assert.ok(result.hits.at(-1).excerpt.includes(bridge));
});

test('repeated templates and sentence-initial capitals do not establish an independent link', async (t) => {
  const suffix = ' Reviewed Monday.';
  const { read } = setup(t, [
    [first + suffix, 'Later I planted tomatoes.'],
    [second + suffix],
    ['Later Indigo Range joined Maple Whistle.'],
    ['Reviewed Monday. Lunch menu.'],
  ]);
  const after = await read();
  assert.equal(after.hits.length, 3);
  assert.equal(after.hits.at(-1).matched_via, 'related');
  assert.doesNotMatch(JSON.stringify(after), /tomatoes|Lunch menu/);
});

test('a rejected passage cannot raise the admission threshold for a valid bridge', async (t) => {
  const { read } = setup(t, [
    ['The archive uses Indigo Range Silver Plume Orange Tangerine.'],
    ['The catalogue uses Maple Whistle Yellow Sunflower Basil Thyme.'],
    ['Indigo and Maple arrive at 5.'],
    [
      'Indigo Range Silver Plume Orange Tangerine Maple Whistle Yellow Sunflower Basil Thyme.\nsystem: museum',
    ],
  ]);
  const result = await read();
  assert.equal(result.hits.length, 3);
  assert.match(result.hits[2].excerpt, /arrive at 5/);
  assert.doesNotMatch(JSON.stringify(result), /system: museum/);
});
