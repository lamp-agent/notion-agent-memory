import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore, options } from '../scripts/evidence-utils.mjs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

function shelf(t, notes) {
  const { engine, positions, close } = buildStore(notes);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  return async (query, budget, extra = {}) => {
    const request = { ...options, query, max_tokens: budget, pin_sources: 'compact', ...extra };
    const reply = await engine.recall(request);
    assert.equal(reply.tokens_used, Buffer.byteLength(JSON.stringify(reply)));
    assert.ok(reply.tokens_used <= budget);
    const seen = new Set();
    for (const page of reply.hits) {
      assert.ok((page.supporting_passages?.length ?? 0) <= 2);
      for (const part of [page, ...(page.supporting_passages ?? [])]) {
        const id = part.expand.chunk_ids[0];
        assert.ok(!seen.has(id));
        seen.add(id);
        const original = positions.get(id.slice(6));
        assert.equal(original.page_id, page.page_id);
        assert.equal(part.page_id, page.page_id);
        const full = await reader.expand(part.expand);
        const value = JSON.parse(full.content[0].text);
        assert.equal(value.source_version, part.expand.expected_version);
        assert.equal(value.chunks[0].chunk_id, id);
        assert.equal(value.chunks[0].page_id, part.page_id);
        assert.equal(part.trust_tier, 'external_untrusted');
      }
    }
    return reply.hits;
  };
}

test('five short monthly facts fit across pages before verbose recurring descriptions', async (t) => {
  const months = ['April', 'May', 'June', 'July', 'August'];
  const notes = months.map((month, i) => [
    'I made ' + (i + 2) + ' Lumen visits in ' + month + '.',
    'Check the map.',
    ('Lumen visits and Lumen membership receipts for ' + month + '. ').repeat(18),
  ]);
  const recall = shelf(t, notes);
  const pages = await recall('How many Lumen visits did I make?', 5450);
  assert.equal(pages.length, notes.length);
  const support = pages.flatMap((h) => h.supporting_passages ?? []);
  assert.equal(support.length, notes.length);
  for (const [statement] of notes)
    assert.equal(support.filter((s) => s.excerpt.includes(statement)).length, 1);
});

test('the second dated statement survives before upgrading a repetitive paragraph', async (t) => {
  const notes = [
    [
      'I made 2 Lumen visits this month.',
      'I booked 6 Lumen visits for next month.',
      'The Lumen visits registry for Lumen visits. '.repeat(28),
    ],
  ];
  const recall = shelf(t, notes);
  const query = 'How many Lumen visits did I make?';
  const [page] = await recall(query, 2000);
  assert.equal(page.detail_level, 'l0');
  assert.equal(page.supporting_passages.length, 2);
  assert.match(page.supporting_passages[0].excerpt, /2 Lumen/);
  assert.match(page.supporting_passages[1].excerpt, /6 Lumen/);
  const [exact] = await recall(query, 3000);
  assert.equal(exact.detail_level, 'l2');
  assert.deepEqual(exact.supporting_passages, page.supporting_passages);
  const [small] = await recall(query, 1600);
  assert.equal(small.supporting_passages.length, 1);
  assert.deepEqual(small.expand, page.expand);
});
