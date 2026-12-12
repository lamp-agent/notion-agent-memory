import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore, options } from '../scripts/evidence-utils.mjs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

const query = 'How many cobalt bowls passed inspection, and how many linen aprons sold at market?';
const question = 'How many cobalt bowls passed inspection?';
const answer = '18.';
const competing = '8 cobalt bowls chipped before inspection.';
const sale = '7 linen aprons sold at market.';

function notebook(t) {
  const { engine, close, positions } = buildStore([[question, answer, competing], [sale]]);
  t.after(close);
  const lookup = t.mock.method(engine.store.retrieval, 'paragraphNeighbors');
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  async function read(extra = {}) {
    const request = { ...options, query, pin_sources: 'compact', scope: '', ...extra };
    const result = await engine.recall(request);
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= request.max_tokens);
    return result;
  }
  async function verify(part, text) {
    assert.equal(part.expand.scope, '');
    assert.equal(part.expand.chunk_ids.length, 1);
    const [id] = part.expand.chunk_ids;
    assert.ok(id.startsWith('block:'));
    const original = positions.get(id.slice(6));
    assert.equal(original.page_id, part.page_id);
    assert.equal(original.text, text);
    assert.equal(part.trust_tier, 'external_untrusted');
    assert.ok(part.excerpt.includes(text));
    const expanded = await reader.expand({ ...part.expand, verify_quote: text });
    const value = JSON.parse(expanded.content[0].text);
    assert.equal(value.source_version, part.expand.expected_version);
    assert.equal(value.quote_check.status, 'found');
    assert.equal(value.chunks.length, 1);
    const [chunk] = value.chunks;
    assert.equal(chunk.chunk_id, id);
    assert.equal(chunk.page_id, part.page_id);
    assert.equal(chunk.content_trust_tier, part.trust_tier);
    assert.equal(chunk.url, value.quote_check.url);
    assert.ok(part.excerpt.startsWith('<untrusted_external_memory source="' + chunk.url + '">'));
    assert.ok(part.excerpt.endsWith('</untrusted_external_memory>'));
  }
  return { read, verify, lookup };
}

test('a short adjacent answer survives before a competing match when only one supplement fits', async (t) => {
  const { read, verify, lookup } = notebook(t);
  const narrow = await read({ max_tokens: 1700 });
  assert.ok(lookup.mock.callCount() > 0);
  assert.equal(narrow.hits.length, 2);
  const first = narrow.hits.find((h) => h.excerpt.includes(question));
  const second = narrow.hits.find((h) => h.excerpt.includes(sale));
  assert.ok(first && second);
  assert.equal(first.supporting_passages?.length, 1);
  const [reply] = first.supporting_passages;
  assert.ok(
    reply.excerpt.includes(answer),
    'The short reply lost its slot to a different quantity',
  );
  assert.equal(reply.matched_via, 'adjacent');
  assert.equal(reply.page_id, first.page_id);
  await verify(first, question);
  await verify(reply, answer);
  await verify(second, sale);

  // The measured wire cost includes the separate selector and trust wrapper.
  assert.deepEqual(await read({ max_tokens: narrow.tokens_used }), narrow);
  const short = await read({ max_tokens: narrow.tokens_used - 1 });
  assert.deepEqual(
    short.hits.map((h) => h.expand),
    narrow.hits.map((h) => h.expand),
  );
  assert.ok(short.hits.every((h) => !h.supporting_passages?.length));

  const wide = await read();
  const page = wide.hits.find((h) => h.page_id === first.page_id);
  assert.equal(page.supporting_passages.length, 2);
  const [again, other] = page.supporting_passages;
  assert.deepEqual(again.expand, reply.expand);
  await verify(other, competing);
});

test('historical, explicit L1 and noncompact recalls skip compound neighborhood lookup', async (t) => {
  const { read, lookup } = notebook(t);
  for (const extra of [
    { include_history: true },
    { include_superseded: true },
    { as_of_iso: '2025-02-01T00:00:00.000Z' },
    { detail_level: 'l1' },
    { pin_sources: true },
    { pin_sources: false },
  ]) {
    const result = await read(extra);
    assert.equal(result.hits.length, 2);
    assert.equal(lookup.mock.callCount(), 0, JSON.stringify(extra));
  }
  await read();
  assert.ok(lookup.mock.callCount() > 0);
});

test('English and Chinese first-person compound questions keep personal evidence without a neighborhood search', async (t) => {
  for (const [personal, records] of [
    [
      'How many cobalt bowls did I glaze, and how many linen aprons did I sell at market?',
      [
        ['I glazed 18 cobalt bowls.', 'Cobalt bowls and cobalt glaze techniques. '],
        ['I sold 7 linen aprons at market.', 'Linen aprons at the market and linen apron prices. '],
      ],
    ],
    [
      '我在南京陶瓷展览制作了多少个花瓶，我在周末市场出售了多少条棉布围裙？',
      [
        ['我在南京陶瓷展览制作了十八个花瓶。', '南京陶瓷展览的花瓶制作方法。'],
        ['我在周末市场出售了七条棉布围裙。', '周末市场出售棉布围裙的流程。'],
      ],
    ],
  ]) {
    const { engine, close } = buildStore(records.map(([fact, guide]) => [fact, guide.repeat(80)]));
    t.after(close);
    const lookup = t.mock.method(engine.store.retrieval, 'paragraphNeighbors');
    const read = (query) =>
      engine.recall({ ...options, query, pin_sources: 'compact', max_tokens: 2500 });
    const result = await read(personal);
    assert.equal(lookup.mock.callCount(), 0, personal);
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= 2500);
    const reader = new MemoryExpansion(engine.store, {}, 1024);
    const passages = result.hits.flatMap((h) => [h, ...(h.supporting_passages ?? [])]);
    const pages = new Set();
    for (const [fact] of records) {
      const source = passages.find((p) => p.excerpt.includes(fact));
      assert.ok(source, fact);
      pages.add(source.page_id);
      const expansion = await reader.expand({ ...source.expand, verify_quote: fact });
      const checked = JSON.parse(expansion.content[0].text);
      assert.equal(checked.source_version, source.expand.expected_version);
      assert.equal(checked.chunks[0].page_id, source.page_id);
      assert.equal(checked.quote_check.status, 'found');
    }
    assert.equal(pages.size, 2);

    // Changing only the subject confirms the query otherwise qualifies for the compound path.
    await read(personal.replaceAll(' I ', ' they ').replaceAll('我', '小林'));
    assert.ok(lookup.mock.callCount() > 0);
  }
});
