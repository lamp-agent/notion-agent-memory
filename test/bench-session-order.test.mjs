import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { compareOrder, promote, replay } from '../scripts/bench-session-order.mjs';

test('fusion breaks exact ties in reader order and gives missing ranks zero extra credit', () => {
  const reader = Object.freeze([3, 2, 6, 4]);
  const swapped = [2, 3];
  assert.deepEqual(promote(reader, swapped, [], 'rrf_unicode61'), reader);
  assert.deepEqual(promote(reader, [], swapped, 'rrf_porter'), reader);
  assert.deepEqual(promote(reader, [2], [], 'rrf_porter'), reader);
  assert.deepEqual(promote(reader, [2], [], 'rrf_unicode61'), [2, 3, 6, 4]);
  assert.deepEqual(promote(reader, [], [4, 3], 'rrf_porter'), reader);
  assert.deepEqual(promote(reader, [], [4], 'rrf_porter'), [4, 3, 2, 6]);
  assert.deepEqual(promote([], [1], [1], 'agreement'), []);
});

test('only one reader hit may move to first, even when both controls pick the same outsider', () => {
  const reader = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (const method of ['rrf_unicode61', 'rrf_porter', 'agreement']) {
    for (const first of [5, 11]) {
      assert.deepEqual(promote(reader, [first], [first], method), reader);
    }
    const controls = [4, 3, 2, 1];
    assert.deepEqual(promote(reader, controls, controls, method), [4, 0, 1, 2, 3, 5, 6, 7, 8, 9]);
  }
  assert.deepEqual(promote(reader, [2, 4], [4, 2], 'agreement'), reader);
});

test('paired counts include shared misses and opposing All@3 changes', () => {
  const ranks = { sessions: 6, project: [0, 1, 2, 3, 4], unicode61: [4], porter: [4] };
  const groups = compareOrder([
    { ...ranks, expected: [4] },
    { ...ranks, expected: [0, 2] },
    { ...ranks, expected: [1, 5] },
    { ...ranks, expected: [0], project: [] },
  ]);
  const { project, rrf_porter: candidate } = groups.overall;
  assert.deepEqual(candidate.hit1, { correct: 1, wins: 1, ties: 2, losses: 1 });
  assert.deepEqual(candidate.all3, { correct: 1, wins: 1, ties: 2, losses: 1 });
  assert.deepEqual(candidate.all5, project.all5);
  assert.deepEqual(candidate.all10, project.all10);
  assert.equal(candidate.changed, 3);
  assert.equal(groups.single.agreement.n, 2);
  assert.equal(groups.multiple.agreement.all3.losses, 1);
  assert.equal(groups.single.agreement.all3.wins, 1);
});

const sha = (data) => createHash('sha256').update(data).digest('hex');
function syntheticReport() {
  const control = { correct: 470, wins: 0, losses: 470, ties: 0 };
  const summary = { project: 0, unicode61: control, porter: control };
  const none = { retrieved: [], hit1: false, all5: false, all10: false };
  const found = { retrieved: [2], hit1: true, all5: true, all10: true };
  return {
    protocol: 'paired-session-fts5-v1',
    options: { limit: 10, reinforce: false, detail_level: 'l1', scope: '', decision_context: true },
    datasetSha256: 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442',
    engineSha256: sha('engine'),
    runnerSha256: sha('runner'),
    profileSha256: sha('profile'),
    importerSha256: sha('importer'),
    utilsSha256: sha('utils'),
    node: 'v24.22.1',
    sqlite: '3.53.4',
    icu: '78.3',
    n: 470,
    excluded: 30,
    summary: { hit1: summary, all5: summary, all10: summary },
    results: Array.from({ length: 470 }, (_, i) => ({
      id: `private-question-${i}`,
      inputSha256: sha(String(i)),
      sessions: i < 329 ? 48 : 47,
      expected: [2],
      project: none,
      unicode61: found,
      porter: found,
    })),
  };
}

test('report keys the replay to the exact input without repeating question IDs or rows', () => {
  const bytes = Buffer.from(JSON.stringify(syntheticReport()));
  const result = replay(bytes);
  assert.equal(result.inputSha256, sha(bytes));
  assert.equal(result.sessions, 22419);
  assert.equal(result.groups.overall.rrf_unicode61.hit1.ties, 470);
  assert.equal(result.groups.overall.agreement.hit1.correct, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-question|retrieved/);
});

test('reject incomplete, inconsistent, or mixed runs before reporting scores', () => {
  const valid = JSON.stringify(syntheticReport());
  for (const change of [
    (r) => r.results.pop(),
    (r) => (r.datasetSha256 = sha('other')),
    (r) => (r.options.scope = 'project'),
    (r) => (r.excluded = 29),
    (r) => (r.results[0].id = r.results[1].id),
    (r) => (r.results[0].id += '_abs'),
    (r) => (r.results[0].inputSha256 = 'missing'),
    (r) => r.results[0].sessions++,
    (r) => (r.results[0].project.retrieved = [0, 0]),
    (r) => (r.results[0].project.retrieved = [false]),
    (r) => (r.results[0].project.retrieved = [48]),
    (r) => (r.results[0].expected = []),
    (r) => (r.results[0].porter.hit1 = 1),
    (r) => (r.results[0].unicode61.all10 = false),
    (r) => r.summary.all5.porter.losses--,
  ]) {
    const r = JSON.parse(valid);
    change(r);
    assert.throws(() => replay(JSON.stringify(r)), assert.AssertionError);
  }
});
