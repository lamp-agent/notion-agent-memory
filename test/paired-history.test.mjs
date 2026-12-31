import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { compareHistory } from '../scripts/bench-history.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sample = {
  question_id: 'case-01',
  question_type: 'test',
  question: 'Where did the flugelhorn go?',
  haystack_session_ids: ['a', 'b'],
  haystack_sessions: [
    [{ content: 'Search the suitcase.' }],
    [{ content: 'The flugelhorn went to the workshop.' }],
  ],
  answer_session_ids: ['b'],
};

test('history timings pair three modes on one database per question without recording text', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'history-check-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const options = { baseline: root, candidate: root, temporary };
  const actual = [];
  const recall = MemoryRanking.prototype.recall;
  t.mock.method(MemoryRanking.prototype, 'recall', function (request) {
    actual.push(
      request.decision_context ? 'candidate' : request.pin_sources ? 'baselinePinned' : 'baseline',
    );
    return recall.call(this, request);
  });
  const data = Array.from({ length: 6 }, (_, i) => ({ ...sample, question_id: 'test-' + i }));
  const stats = await compareHistory([...data, { question_id: 'case_abs' }], options);
  assert.equal(stats.n, 6);
  assert.equal(stats.protocol, 'paired-history-v2');
  assert.equal(actual.length, 36);
  const seen = new Set();
  for (let i = 0; i < 36; i += 6) {
    const first = actual.slice(i, i + 3);
    assert.deepEqual(first.toSorted(), ['baseline', 'baselinePinned', 'candidate']);
    assert.deepEqual(actual.slice(i + 3, i + 6), first.toReversed());
    seen.add(first.join(','));
  }
  assert.equal(seen.size, 6);
  assert.equal(stats.excluded, 1);
  assert.deepEqual(stats.coverage, { hit1: 6, all5: 6, all10: 6 });
  assert.equal(stats.engines.length, 2);
  assert.deepEqual(stats.engines[0], stats.engines[1]);
  assert.match(stats.engines[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(stats.results.length, 6);
  for (const row of stats.results) {
    assert.ok(row.hit1 && row.all5 && row.all10);
    assert.equal(row.samples.length, 2);
  }
  assert.equal(stats.summary.length, 2);
  for (const [pass, values] of stats.summary.entries()) {
    for (const name of ['baseline', 'baselinePinned', 'candidate']) {
      const rows = stats.results.map((r) => r.samples[pass][name]);
      for (const field of ['ms', 'bytes']) {
        const sorted = rows.map((r) => r[field]).sort((a, b) => a - b);
        assert.ok(sorted[0] >= 0);
        assert.deepEqual(values[name][field], { p50: sorted[2], p95: sorted[5], p99: sorted[5] });
      }
    }
  }
  assert.doesNotMatch(JSON.stringify(stats), /flugelhorn|suitcase|workshop|history-check-/);
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(
    compareHistory([{ ...sample, answer_session_ids: ['missing'] }], options),
    /Missing or ambiguous/,
  );
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(compareHistory([{ question_id: 'test_abs' }], options), /No eligible/);
  await assert.rejects(compareHistory([sample, sample], options), /duplicate question ID/);
  assert.deepEqual(readdirSync(temporary), []);
});

test('history timings reject a changed result set and close all three connections', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'history-mismatch-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const recall = MemoryRanking.prototype.recall;
  let calls = 0;
  t.mock.method(MemoryRanking.prototype, 'recall', async function (request) {
    const result = await recall.call(this, request);
    if (request.decision_context && ++calls === 2) result.hits.pop();
    return result;
  });
  await assert.rejects(
    compareHistory([sample], { baseline: root, candidate: root, temporary }),
    /Different page order/,
  );
  assert.equal(calls, 2);
  assert.deepEqual(readdirSync(temporary), []);
});

test('matching pages with invalid block selectors or versions cannot qualify for paired times', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'history-version-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const recall = MemoryRanking.prototype.recall;
  let mutate, candidate;
  t.mock.method(MemoryRanking.prototype, 'recall', async function (request) {
    const result = await recall.call(this, request);
    if (candidate ? request.decision_context : request.pin_sources && !request.decision_context)
      mutate(result.hits[0].expand);
    return result;
  });
  const shared = [
    (pin) => delete pin.chunk_ids,
    (pin) => (pin.chunk_ids = ['block:00000000-0000-4000-8000-000000000099']),
    (pin) => (pin.scope = 'project'),
    (pin) => (pin.expected_version = 'x'.repeat(43)),
  ];
  for (const isCandidate of [false, true]) {
    candidate = isCandidate;
    const changePolicy = isCandidate
      ? (pin) => delete pin.decision_context
      : (pin) => (pin.decision_context = true);
    for (const mutation of [...shared, changePolicy]) {
      mutate = mutation;
      await assert.rejects(
        compareHistory([sample], { baseline: root, candidate: root, temporary }),
        /Invalid personal block selector or version/,
      );
      assert.deepEqual(readdirSync(temporary), []);
    }
  }
});
