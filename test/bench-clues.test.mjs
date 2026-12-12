import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { checkAdditions, compareClues } from '../scripts/bench-clues.mjs';
import { MemoryRanking } from '../dist/search/memory-ranking.js';

const secret = randomUUID();
const turn = (text, i) => ({ dia_id: secret + i, text, speaker: 'Keeper' });
const question = 'Which courier handles the contract, and where should the artwork be delivered?';
const world = {
  conversation: {
    session_1: [turn('The contract courier works with Birch River Logistics.', 0)],
    session_2: [turn('The artwork goes to the Ivory Lantern workshop.', 1)],
    session_3: [turn('Birch River Logistics drops off at Ivory Lantern, Dock 17.', 2)],
  },
  qa: [{ question, answer: secret, category: 1, evidence: [secret + 0, secret + 2] }],
};

test('clue comparison runs two fresh stores with the same source and closed request fields', async (t) => {
  const recall = t.mock.method(MemoryRanking.prototype, 'recall');
  const result = await compareClues('locomo', [world]);
  const calls = recall.mock.calls;
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].this, calls[1].this);
  const input = {
    query: question,
    limit: 10,
    max_tokens: 8192,
    detail_level: 'auto_budget',
    reinforce: false,
    pin_sources: 'compact',
  };
  assert.deepEqual(
    calls.map((c) => c.arguments),
    [[input], [{ ...input, follow_clues: true }]],
  );
  assert.ok(!JSON.stringify(result).includes(secret));
  const { before, after, delta } = result;
  assert.equal(before.summary.fullAll, 0);
  assert.equal(after.summary.fullAll, 1);
  assert.equal(after.results[0].pins, 3);
  assert.deepEqual(after.results[0].added, [{ session: 2, turn: 0, via: 'related', main: true }]);
  assert.deepEqual(delta.locomo, {
    questions: 1,
    changed: 1,
    kept: 2,
    addedPages: 1,
    addedPassages: 1,
    addedMarkedTurns: 1,
    addedFullAll: 1,
  });
});

test('clue comparison keeps effective-time and full-history observations separate', async () => {
  const message = (n, content) => ({
    id: secret + n,
    timestamp: '2025-01-01 12:00:0' + n,
    role: 'user',
    name: 'Keeper',
    content,
  });
  const a = message(1, 'Ink'),
    b = message(2, 'Paper'),
    c = { ...message(3, 'Later'), name: 'Archivist' };
  const item = {
    question: 'Ink paper',
    effective_timestamp: b.timestamp,
    source_evidences: [a, b],
  };
  const data = [
    {
      sessions: [{ messages: [a] }, { messages: [b, c] }],
      question_type_toolbook: { question_types: [{ qa_pairs: [item] }] },
    },
  ];
  const { before, after, delta } = await compareClues('mobilemem', data);
  assert.equal(delta.temporal.addedEarlierFullAll, 0);
  assert.equal(delta.retrospective.addedPassages, 0);
  assert.equal(before.temporal.results[0].turns, 2);
  assert.equal(after.retrospective.results[0].turns, 3);
  assert.notEqual(
    after.temporal.results[0].sourceSha256,
    after.retrospective.results[0].sourceSha256,
  );
});

test('changed citations, warnings or existing evidence cannot count as additions', () => {
  const prior = { excerpt: 'prior', warnings: ['test'], expand: { expected_version: 'a' } };
  const before = {
    tokens_used: 800,
    hits: [{ excerpt: 'first', supporting_passages: [prior] }, { excerpt: 'second' }],
  };
  const measured = [{ supporting: [{}, { session: 0, turn: 2, full: true }] }, {}];
  const after = structuredClone(before);
  after.tokens_used = 1240;
  const appended = { detail_level: 'l2', matched_via: 'nearby' };
  after.hits[0].supporting_passages.push(appended);
  const check = () => checkAdditions(before, after, measured);
  assert.deepEqual(check(), [{ session: 0, turn: 2, via: 'nearby', main: false }]);
  for (const change of [
    { excerpt: 'partial' },
    { warnings: [] },
    { expand: { expected_version: 'b' } },
  ]) {
    after.hits[0].supporting_passages[0] = { ...prior, ...change };
    assert.throws(check, /Prior evidence/);
  }
  after.hits[0].supporting_passages[0] = prior;
  measured[0].supporting[1].full = false;
  assert.throws(check, /Incomplete addition/);
  measured[0].supporting[1].full = true;
  appended.matched_via = 'unknown';
  assert.throws(check, /Unexpected origin/);
  after.hits[0].supporting_passages.push(appended);
  assert.throws(check, /Too many supplements/);
  assert.throws(
    () => checkAdditions(before, { ...before, hits: before.hits.toReversed() }, [{}, {}]),
    /Prior evidence/,
  );
});

test('a fabricated version on a new citation fails the run', async (t) => {
  const recall = MemoryRanking.prototype.recall;
  t.mock.method(MemoryRanking.prototype, 'recall', async function (input) {
    const result = await recall.call(this, input);
    if (input.follow_clues) result.hits.at(-1).expand.expected_version = 'x'.repeat(43);
    return result;
  });
  await assert.rejects(compareClues('locomo', [world]), /changed since citation/);
});
