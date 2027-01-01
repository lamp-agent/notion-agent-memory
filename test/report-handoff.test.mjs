import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { replayDraftHandoffs, replayHandoffs } from '../scripts/report-handoff.mjs';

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

test('draft replay keeps shorter quotations separate and accounts for losses in both profiles', () => {
  const { protocol, runs, pairs, first, groups } = replayDraftHandoffs();
  assert.equal(protocol, 'public-draft-replay-v1');
  assert.deepEqual([runs, pairs, first], [104, 52, { baseline: 26, candidate: 26 }]);
  assert.equal(Object.keys(groups).length, 70);
  for (const [name, { baseline: a, candidate: b, paired }] of Object.entries(groups)) {
    const { both, gain, loss, neither } = paired;
    assert.equal(a.n, both + gain + loss + neither, name);
    assert.equal(b.n, a.n, name);
    assert.equal(b.passed, both + gain, name);
    assert.equal(a.passed, both + loss, name);
    for (const row of [a, b]) {
      assert.equal(row.passed, row.action[0] + row.clarify[0], name);
      assert.equal(row.n, row.action[1] + row.clarify[1], name);
      assert.equal(row.shown_bytes, row.first_bytes + row.second_bytes, name);
      assert.equal(row.calls, row.n - row.zero_reads + row.followups, name);
    }
  }
  assert.deepEqual(groups.all.paired, { both: 28, gain: 8, loss: 4, neither: 12 });
  assert.deepEqual(groups['all/defaults'].paired, { both: 12, gain: 3, loss: 3, neither: 8 });
  for (const [name, a, b, n] of [
    ['literal', 27, 30, 40],
    ['original', 23, 24, 28],
    ['draft-literal', 4, 6, 12],
    ['draft-plain', 5, 6, 12],
    ['draft-current', 2, 2, 8],
    ['withdrawn', 4, 8, 8],
    ['withdrawn-gap', 3, 2, 8],
    ['all/bounded', 17, 21, 26],
    ['all/defaults', 15, 15, 26],
  ]) {
    const row = groups[name];
    assert.deepEqual([row.baseline.passed, row.candidate.passed, row.candidate.n], [a, b, n], name);
  }
});

test('draft replay distinguishes suspicious quotations from primary reasons and denied runs from calls', () => {
  const { baseline: a, candidate: b } = replayDraftHandoffs().groups.all;
  assert.deepEqual(
    [a.action, a.clarify, b.action, b.clarify],
    [
      [17, 32],
      [15, 20],
      [22, 32],
      [14, 20],
    ],
  );
  assert.deepEqual(
    [a.verified, b.verified, a.unverified_actions, b.unverified_actions],
    [38, 38, 5, 6],
  );
  assert.deepEqual([a.flags.unsupported_quote, b.flags.unsupported_quote], [6, 3]);
  assert.equal(b.reasons.unsupported_quote, undefined);
  assert.deepEqual(
    [a.reasons.denied_read, b.reasons.denied_read, a.denied, b.denied],
    [11, 11, 22, 17],
  );
  assert.deepEqual([a.reasons.tool_error, b.reasons.tool_error, a.errors, b.errors], [3, 3, 5, 6]);
  assert.deepEqual([a.calls, b.calls, a.shown_bytes, b.shown_bytes], [94, 84, 131305, 141586]);
  assert.deepEqual([a.latency_ms.p95, b.latency_ms.p95], [61156, 46559]);
});

test('offline report selects exactly one pinned sample and rejects edits, omissions and extra options', () => {
  const script = fileURLToPath(new URL('../scripts/report-handoff.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const trial = run('--drafts');
  assert.equal(trial.status, 0, trial.stderr);
  assert.deepEqual(JSON.parse(trial.stdout), replayDraftHandoffs());
  assert.deepEqual(JSON.parse(run().stdout), replayHandoffs());
  assert.equal(run('--drafts', '--drafts').status, 2);
  assert.equal(run('--literal').status, 2);
  const data = readFileSync(new URL('../scripts/handoff/public-61e33f0.jsonl', import.meta.url));
  assert.throws(() => replayHandoffs(data), assert.AssertionError);
  assert.throws(
    () => replayDraftHandoffs(data.subarray(data.indexOf(10) + 1)),
    assert.AssertionError,
  );
  const changed = Buffer.from(data.toString().replace('"passed":false', '"passed":true'));
  assert.throws(() => replayDraftHandoffs(changed), assert.AssertionError);
});
