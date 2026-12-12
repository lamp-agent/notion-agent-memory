import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import {
  checkAdditions,
  compareGroups,
  scoringCopy,
  verifyPins,
} from '../scripts/bench-groups.mjs';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const secret = randomUUID();
const texts = ['Cobalt paper arrives today.', 'Cobalt paper ships tomorrow.'];
const question = 'Cobalt paper';
const evidence = texts.map((_, i) => secret + i);
const world = {
  conversation: {
    session_1: texts.map((text, i) => ({ dia_id: evidence[i], speaker: 'Keeper', text })),
  },
  qa: [{ question, evidence, category: 1, answer: secret }],
};

test('fresh stores compare the two real first responses with a single change to the request', async (t) => {
  const recall = t.mock.method(MemoryRanking.prototype, 'recall');
  const expand = t.mock.method(MemoryExpansion.prototype, 'expand');
  const report = await compareGroups('locomo', [world]);
  const calls = recall.mock.calls;
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].this.store, calls[1].this.store);
  assert.ok(!JSON.stringify(report).includes(secret));
  const before = {
    query: question,
    limit: 10,
    max_tokens: 8192,
    detail_level: 'auto_budget',
    reinforce: false,
    pin_sources: 'compact',
  };
  assert.deepEqual(
    calls.map((c) => c.arguments),
    [[before], [{ ...before, pin_sources: 'grouped' }]],
  );
  const rows = [report.before.results[0], report.after.results[0]];
  for (const [i, row] of rows.entries()) {
    const wire = JSON.stringify(await calls[i].result);
    assert.equal(row.bytes, Buffer.byteLength(wire));
    assert.equal(row.responseSha256, sha(wire));
    assert.equal(row.requestSha256, sha(JSON.stringify(calls[i].arguments[0])));
    assert.equal(row.actualRequestSha256, row.requestSha256);
    assert.equal(row.fullTurns, 2);
  }
  assert.deepEqual(rows[0].hits, rows[1].hits);
  assert.ok(rows[1].bytes < rows[0].bytes);
  assert.equal(rows[1].pins, 2);
  assert.deepEqual(rows[1].added, []);
  assert.equal(report.delta.locomo.kept, 2);
  assert.equal(expand.mock.callCount(), 1);
  assert.deepEqual(expand.mock.calls[0].arguments, [(await calls[1].result).hits[0].expand]);
});

test('only newly delivered marked turns contribute to the paired gain', async () => {
  const turns = [
    'Please leave the cobalt paper downstairs.',
    'The courier arrives for the paper at noon.',
    'Where does the cobalt paper go?',
    'Did you ask the cobalt paper warehouse?',
    'Their paper department closes at five.',
  ].map((text, i) => ({ dia_id: secret + i, speaker: 'Keeper', text }));
  const qa = [{ question, category: 1, evidence: turns.map((turn) => turn.dia_id) }];
  const { before, after, delta } = await compareGroups('locomo', [
    { conversation: { session_1: turns }, qa },
  ]);
  const [row] = after.results;
  assert.ok(row.added.length > 0);
  assert.equal(row.fullTurns - before.results[0].fullTurns, row.added.length);
  assert.equal(delta.locomo.addedMarkedTurns, row.added.length);
  assert.equal(row.pins, delta.locomo.kept + row.added.length);
  for (const item of row.added) {
    assert.equal(item.session, 0);
    assert.ok(
      row.hits[0].supporting.some((s) => s.turn === item.turn && s.full && s.level === 'l2'),
    );
  }
});

test('MobileMem effective time and full history remain independently paired', async () => {
  const message = (n, content) => ({
    id: secret + n,
    timestamp: '2025-01-01 12:00:0' + n,
    role: 'user',
    name: 'Keeper',
    content,
  });
  const a = message(1, texts[0]),
    b = message(2, texts[1]),
    c = message(3, 'Cobalt paper returned.');
  const item = { question, effective_timestamp: b.timestamp, source_evidences: [a, b] };
  const data = [
    {
      sessions: [{ messages: [a] }, { messages: [b, c] }],
      question_type_toolbook: { question_types: [{ qa_pairs: [item] }] },
    },
  ];
  const { before, after, delta } = await compareGroups('mobilemem', data);
  for (const arm of [before, after]) {
    const [prefix] = arm.temporal.results;
    const [complete] = arm.retrospective.results;
    assert.equal(prefix.turns, 2);
    assert.equal(complete.turns, 3);
    assert.notEqual(prefix.sourceSha256, complete.sourceSha256);
    assert.deepEqual(prefix.earlier.expected, [[0, 0]]);
  }
  assert.equal(delta.temporal.addedEarlierFullAll, 0);
  assert.equal(delta.retrospective.addedPages, 0);
});

test('wire-only locators round-trip unchanged and grouped pins reopen in the original order', async () => {
  const { engine, close } = buildStore([texts]);
  try {
    const get = async (pin_sources) =>
      JSON.stringify(await engine.recall({ query: question, ...options, pin_sources }));
    const prior = scoringCopy(await get('compact'));
    const wire = await get('grouped');
    const copy = scoringCopy(wire);
    const [main] = copy.hits;
    assert.equal(main.supporting_passages, main.grouped_passages);
    const [member] = main.grouped_passages;
    assert.equal(member.page_id, main.page_id);
    assert.equal(member.trust_tier, main.trust_tier);
    assert.equal(member.chunk_id, main.expand.chunk_ids[1]);
    assert.equal(member.chunk_id, 'block:' + member.block_id);
    assert.equal(member.expand, undefined);
    assert.equal(JSON.stringify(copy), wire);
    const pins = await verifyPins(engine, copy);
    assert.deepEqual(pins, await verifyPins(engine, prior));
    assert.equal(JSON.stringify(copy), wire);
    for (const mutate of [
      (h) => {
        h.supporting_passages = [];
      },
      (h) => {
        h.grouped_passages[0].page_id = h.page_id;
      },
      (h) => {
        h.grouped_passages[0].expand = pins[1];
      },
      (h) => {
        h.expand.chunk_ids.pop();
      },
      (h) => {
        h.expand.chunk_ids[1] = h.expand.chunk_ids[0];
      },
      (h) => {
        h.grouped_passages = Array(7).fill(member);
      },
    ]) {
      const broken = JSON.parse(wire);
      mutate(broken.hits[0]);
      assert.throws(() => scoringCopy(JSON.stringify(broken)));
    }
    main.expand.chunk_ids.reverse();
    await assert.rejects(verifyPins(engine, copy), /changed since citation/);
    main.expand.chunk_ids.reverse();
    member.detail_level = 'l2';
    member.excerpt += 'extra';
    await assert.rejects(verifyPins(engine, copy), assert.AssertionError);
  } finally {
    close();
  }
});

test('the prior compact prefix includes all text, warnings, origins and individual versions', () => {
  const pins = ['a', 'b', 'c'].map((id) => ({
    chunk_ids: ['block:' + id],
    expected_version: id.repeat(43),
  }));
  const page = { page_id: 'one', trust_tier: 'external_untrusted' };
  const main = { ...page, detail_level: 'l2', excerpt: 'first' };
  const prior = {
    detail_level: 'l1',
    excerpt: 'second',
    warnings: ['flag'],
    matched_via: 'adjacent',
  };
  const before = {
    hits: [
      { ...main, expand: pins[0], supporting_passages: [{ ...page, ...prior, expand: pins[1] }] },
    ],
    tokens_used: 800,
  };
  const added = { detail_level: 'l2', excerpt: 'last', matched_via: 'nearby' };
  const after = {
    hits: [
      {
        ...main,
        expand: { chunk_ids: pins.flatMap((p) => p.chunk_ids), expected_version: 'd'.repeat(43) },
        grouped_passages: [{ ...prior }, added],
      },
    ],
    tokens_used: 900,
  };
  const extra = { session: 0, turn: 2, full: true };
  const measured = [{ session: 0, supporting: [{}, extra] }];
  const check = () => checkAdditions(before, scoringCopy(JSON.stringify(after)), measured, pins);
  assert.deepEqual(check(), [{ session: 0, turn: 2, via: 'nearby', main: false }]);
  delete added.matched_via;
  assert.equal(check()[0].via, 'retrieval');
  for (const change of [{ excerpt: 'changed' }, { warnings: [] }, { matched_via: 'nearby' }]) {
    after.hits[0].grouped_passages[0] = { ...prior, ...change };
    assert.throws(check, /Prior evidence changed/);
  }
  after.hits[0].grouped_passages[0] = prior;
  const old = pins[1];
  pins[1] = { ...old, expected_version: 'z'.repeat(43) };
  assert.throws(check, /Prior evidence changed/);
  pins[1] = old;
  extra.session = 1;
  assert.throws(check, /Cross-page addition/);
  extra.session = 0;
  extra.full = false;
  assert.throws(check, /Incomplete addition/);
  extra.full = true;
  added.detail_level = 'l1';
  assert.throws(check, /Incomplete addition/);
  added.detail_level = 'l2';
  added.warnings = ['flag'];
  assert.throws(check, /Warning on addition/);
  delete added.warnings;
  added.matched_via = 'adjacent';
  assert.throws(check, /Unexpected origin/);
});

test('the six new passages are a global limit even when each individual page fits', () => {
  const hits = [0, 1].map((page_id) => ({ page_id, expand: { page_id } }));
  const grouped = hits.map((h) => ({
    ...h,
    grouped_passages: Array(4).fill({ detail_level: 'l2' }),
  }));
  const measured = hits.map(({ page_id: session }) => ({
    session,
    supporting: Array(4).fill({ session, full: true }),
  }));
  const pins = hits.flatMap((h) => Array(5).fill(h.expand));
  assert.throws(
    () => checkAdditions({ hits }, { hits: grouped }, measured, pins),
    /Too many additions/,
  );
});

test('a fabricated group version fails the comparison', async (t) => {
  const recall = MemoryRanking.prototype.recall;
  t.mock.method(MemoryRanking.prototype, 'recall', async function (input) {
    const result = await recall.call(this, input);
    if (input.pin_sources === 'grouped') result.hits[0].expand.expected_version = 'x'.repeat(43);
    return result;
  });
  await assert.rejects(compareGroups('locomo', [world]), /changed since citation/);
});
