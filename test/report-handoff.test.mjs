import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { replayHandoffs } from '../scripts/report-handoff.mjs';

test('pair by case and settings, with four repeated conditions per public case', () => {
  const { runs, pairs, first, groups } = replayHandoffs();
  assert.equal(runs, 56);
  assert.equal(pairs, 28);
  assert.deepEqual(first, { baseline: 14, candidate: 14 });
  assert.equal(Object.keys(groups).length, 12);
  assert.deepEqual(groups.all.paired, { both: 16, gain: 10, loss: 0, neither: 2 });
  assert.deepEqual(groups.scheduled.paired, { both: 0, gain: 2, loss: 0, neither: 2 });
  for (const key of ['shared', 'independent', 'bounded', 'defaults']) {
    assert.equal(groups[key].candidate.n, 14);
    assert.equal(groups[key].candidate.passed, 13);
  }
  for (const group of Object.values(groups)) {
    const { both, gain, loss, neither } = group.paired;
    assert.equal(group.baseline.n, both + gain + loss + neither);
    assert.equal(group.candidate.n, group.baseline.n);
    assert.equal(group.candidate.passed, both + gain);
    assert.equal(group.baseline.passed, both + loss);
  }
});

test('retained output and verified transport do not imply a passing submission', () => {
  const { baseline: a, candidate: b } = replayHandoffs().groups.all;
  assert.deepEqual(a.action, [4, 16]);
  assert.deepEqual(b.action, [14, 16]);
  assert.deepEqual(a.clarify, [12, 12]);
  assert.deepEqual(b.clarify, [12, 12]);
  assert.deepEqual([a.delivered, a.verified, a.passed], [28, 16, 16]);
  assert.deepEqual([b.delivered, b.verified, b.passed], [28, 27, 26]);
  assert.deepEqual(b.reasons, {
    supported_artifact: 14,
    requested_confirmation: 12,
    denied_read: 1,
    unsupported_quote: 1,
  });
  assert.equal(a.flags.unsupported_quote, 2);
  assert.equal(b.flags.unsupported_quote, 1);
});

test('count errors and denials separately and keep both reads in the byte total', () => {
  const { baseline: a, candidate: b } = replayHandoffs().groups.all;
  for (const row of [a, b]) {
    assert.equal(row.shown_bytes, row.first_bytes + row.second_bytes);
    assert.equal(row.usage_records, 28);
  }
  assert.deepEqual([a.calls, a.errors, a.denied, a.shown_bytes], [48, 11, 6, 42367]);
  assert.deepEqual([b.calls, b.errors, b.denied, b.shown_bytes], [47, 0, 1, 78744]);
  assert.equal(a.usage.input_tokens, 1971991);
  assert.equal(b.usage.input_tokens, 1827971);
  assert.deepEqual(a.latency_ms, { median: 25341.5, p95: 33776 });
  assert.deepEqual(b.latency_ms, { median: 24231, p95: 29611 });
});

test('reject a shortened or changed sample before using its verdicts', () => {
  const bytes = readFileSync(new URL('../scripts/handoff/public-9decf5a.jsonl', import.meta.url));
  assert.throws(() => replayHandoffs(bytes.subarray(1)), assert.AssertionError);
  const changed = Buffer.from(bytes.toString().replace('"passed":false', '"passed":true'));
  assert.throws(() => replayHandoffs(changed), assert.AssertionError);
});
