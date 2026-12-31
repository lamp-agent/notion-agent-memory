import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { evaluateScene } from '../scripts/bench-overviews.mjs';
import { compareAuto } from '../scripts/bench-auto.mjs';
import { benchmarkProfile, direct } from '../scripts/benchmark-profile.mjs';

const question = 'Cobalt paper';
const session_1 = [
  question,
  ...Array.from({ length: 10 }, (_, i) => question + ' ' + i + ' long'.repeat(63)),
  'Delivery 🛶',
].map((text, i) => ({ dia_id: 'line-' + i, speaker: 'Keeper', text }));
const world = {
  conversation: { session_1 },
  qa: [{ question, category: 1, evidence: session_1.map((t) => t.dia_id) }],
};

test('a larger linked budget changes only the linked allowance, with no credit from other reads', async (t) => {
  const { mock } = t.mock.method(MemoryExpansion.prototype, 'expand');
  for (const flag of [undefined, '--personal-legacy', '--personal']) {
    const profile = await benchmarkProfile(flag);
    const run = (limit) => compareAuto('locomo', [world], true, profile, limit);
    const a = await run();
    const b = await run(8192);
    const [x] = a.locomo.results;
    const [y] = b.locomo.results;
    assert.deepEqual([a.maxReadBytes, b.maxReadBytes], [3072, 3072]);
    assert.equal(a.maxLinkedBytes, undefined);
    assert.equal(b.maxLinkedBytes, 8192);
    for (const key of ['first', 'primary', 'auto', 'secondary']) assert.deepEqual(x[key], y[key]);
    const plans = mock.calls
      .filter((c) => c.arguments[0].read_links)
      .map((c) => c.arguments[0].read_links);
    assert.equal(plans.length, 2);
    const [before, after] = plans;
    assert.equal(before.max_bytes, 3072);
    assert.deepEqual(after, { ...before, max_bytes: 8192 });
    assert.ok(x.linked.responseBytes <= 3072);
    assert.ok(y.linked.responseBytes > 3072 && y.linked.responseBytes <= 8192);
    assert.notEqual(x.linked.requestSha256, y.linked.requestSha256);
    assert.ok(y.linked.fullTurns > x.linked.fullTurns);
    assert.equal(y.linked.fullTurns, session_1.length);
    assert.equal(y.positions.full.length + y.positions.linked.length, session_1.length);
    mock.resetCalls();
  }
});

test('linked budget cannot silently raise the limit for primary, auto or unsupported profiles', async () => {
  for (const [linked, limit] of [
    [true, 8193],
    [true, 0],
    [true, '8192'],
    [false, 8192],
  ]) {
    await assert.rejects(
      compareAuto('locomo', [world], linked, direct, limit),
      /Invalid linked budget/,
    );
  }
});

test('a long note can restore a final sentence without borrowing the audit text', async () => {
  const query = 'Cobalt tour map of Highlands';
  const tail = 'Last box is green.';
  const pages = [
    [query + '. ' + 'Each box in transit. '.repeat(282) + tail],
    ...Array.from({ length: 10 }, (_, i) => ['The map of Highlands is at the port ' + i + '.']),
  ];
  const questions = [query, tail].map((text) => ({ query, kind: 'long', gold: [[0, 0, text]] }));
  for (const flag of ['--personal-legacy', '--personal']) {
    const profile = await benchmarkProfile(flag);
    const scene = { pages, questions };
    const [, base] = await evaluateScene(scene, profile);
    const [start, end] = await evaluateScene(scene, profile, 8192);
    assert.equal(end.receipts.response, base.receipts.response);
    assert.deepEqual(end.receipts, start.receipts);
    assert.deepEqual(end.first, base.first);
    assert.ok(!base.linked.quoteShown && !base.linked.full);
    assert.equal(end.linked.quoteShown, true);
    assert.equal(end.linked.full, true);
    assert.ok(
      base.receipts.extraBytes <= 3072 &&
        end.receipts.extraBytes > 3072 &&
        end.receipts.extraBytes <= 8192,
    );
    await assert.rejects(evaluateScene(scene, profile, 8193), /Invalid linked budget/);
  }
});
