import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildDigest } from '../scripts/evidence-utils.mjs';
import { measureQuotes, pairQuotes } from '../scripts/bench-quotes.mjs';

test('a quoted paragraph survives each trust and lookup condition, including literal slashes', async () => {
  const run = await measureQuotes();
  assert.equal(run.engineSha256, buildDigest());
  assert.equal(run.records.length, 80);
  assert.deepEqual(new Set(run.records.map((r) => r.lookup)), new Set(['title', 'block']));
  assert.equal(new Set(run.records.map((r) => r.sample)).size, 20);
  const keys = new Set(run.records.map((r) => r.key));
  assert.equal(keys.size, 80);
  for (const rec of run.records) {
    assert.equal(rec.exact, true, rec.key);
    assert.equal(rec.originalVerified, true, rec.key);
    assert.equal(rec.copyVerified, true, rec.key);
    assert.ok(rec.firstBytes > 0 && rec.firstBytes <= 8192);
  }
  assert.deepEqual(run.summary, {
    reads: 80,
    exact: 80,
    originalVerified: 80,
    copyVerified: 80,
    supported: 80,
    firstBytes: run.records.reduce((sum, r) => sum + r.firstBytes, 0),
  });
  const old = structuredClone(run);
  old.records.reverse();
  old.records[0].copyVerified = false;
  old.records[1].exact = false;
  run.records[0].exact = false;
  old.records[2].exact = false;
  run.records.at(-3).copyVerified = false;
  assert.deepEqual(pairQuotes(old, run), { gained: 2, lost: 1, both: 76, neither: 1 });
  assert.throws(() => pairQuotes(old, { records: run.records.slice(1) }), /Missing/);
  assert.throws(
    () => pairQuotes(old, { records: run.records.toReversed().fill(run.records[0], 0, 2) }),
    /Unpaired/,
  );
  old.records[0] = old.records[1];
  assert.throws(() => pairQuotes(old, run));
});

// Mutate one record in an otherwise real in-memory read. Stop at the
// mutation instead of letting an unrelated later check satisfy this test.
const mutations = [
  ['foreign text', 'recall', 1, (h) => (h.title = 'Unrelated project sentinel')],
  ['decision date', 'recall', 1, (h) => (h.decision.as_of_iso = '2000-01-01T00:00:00.000Z')],
  ['decision scope', 'recall', 1, (h) => (h.decision.scope = 'other')],
  [
    'unwrapped excerpt',
    'recall',
    3,
    (h) => (h.excerpt = h.excerpt.replace(/^<[^>]*>|<\/untrusted_external_memory>$/gu, '')),
  ],
  [
    'project ID',
    'expand',
    1,
    (o) => (o.title = 'https://www.notion.so/00000000000040008000000000000002'),
  ],
  ['source scope', 'expand', 1, (o) => (o.source_scope = 'other')],
  ['page trust', 'expand', 1, (o) => (o.content_trust_tier = 'external_untrusted')],
  ['URL', 'expand', 1, (o) => (o.url += '#incorrect')],
  ['edition', 'expand', 1, (o) => (o.source_version = 'stale')],
  ['location', 'expand', 1, (o) => (o.quote_check.url += '-wrong')],
  ['offset beyond end', 'expand', 1, (o) => o.quote_check.end++],
  ['negative offset', 'expand', 1, (o) => (o.quote_check.start = -1)],
  ['conflicting view', 'expand', 1, (o) => (o.body_text = 'text from another representation')],
  ['paragraph text', 'expand', 1, (o) => (o.chunks.at(-1).text = 'wrong paragraph')],
  ['project title', 'expand', 3, (o) => (o.chunks[0].title = 'wrong title')],
  ['wrong block', 'expand', 3, (o) => (o.chunks[0].block_id = o.chunks[0].page_id)],
  ['wrong window', 'expand', 5, (o) => (o.text_offset = 777)],
  ['block trust', 'expand', 7, (o) => (o.chunks[0].trust_tier = 'human_authored')],
  [
    'external trust on a secondary chunk',
    'expand',
    5,
    (o) => (o.chunks.at(-1).content_trust_tier = 'human_authored'),
  ],
  ['cutoff', 'expand', 1, (o) => (o.decisions[0].valid_until = '2028-01-01T00:00:00.000Z')],
  ['expanded decision', 'expand', 1, (o) => (o.decisions[0].scope = 'other')],
  ['start of validity', 'expand', 3, (o) => (o.chunks[0].valid_from = '2029-01-01T00:00:00.000Z')],
  [
    'inconsistent result',
    'expand',
    1,
    (o) =>
      (o.quote_check = {
        status: 'not_found_in_window',
        url: o.quote_check.url,
        next_text_offset: null,
      }),
  ],
];

for (const [rule, method, target, mutate] of mutations) {
  test('quote checks reject an inconsistent record (' + rule + ')', async (t) => {
    const recall = method === 'recall';
    const proto = recall ? MemoryRanking.prototype : MemoryExpansion.prototype;
    const original = proto[method];
    let calls = 0,
      changed = false;
    t.mock.method(proto, method, async function (input) {
      calls++;
      if (calls > target + (rule === 'inconsistent result' ? 1 : 0))
        throw new Error('Mutation went undetected');
      const result = await original.call(this, input);
      if (calls === target) {
        if (recall) {
          mutate(result.hits[0]);
          for (let i = 0; i < 3; i++)
            result.tokens_used = Buffer.byteLength(JSON.stringify(result));
        } else {
          const data = JSON.parse(result.content[0].text);
          mutate(data);
          result.content[0].text = JSON.stringify(data);
        }
        changed = true;
      }
      return result;
    });
    await assert.rejects(measureQuotes(), { name: 'AssertionError' });
    assert.ok(changed);
  });
}
