// Offline arithmetic for the recorded public --literal comparison. No clients,
// provider, installed server, local credentials or held-out examples are needed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { records } from './handoff/client.mjs';

const sample = new URL('./handoff/public-9decf5a.jsonl', import.meta.url);
const digest = 'ad9151d50b65c0df06de4684e6091293eb848c3d094499ccc7872a2206fe0ede';
const builds = {
  baseline: '42988c16a78dac7686d58269b3ee7255144d357c',
  candidate: '9decf5a3a7ce895bdb8d1e536696ed3b266658d1',
};
const profiles = ['bounded', 'defaults'];
const modes = ['shared', 'independent'];
const expected = new Map([
  ['scheduled', 'MySQL'],
  ['historical', 'MySQL'],
  ['confirmed', 'PostgreSQL'],
  ['personal', 'PostgreSQL'],
  ['prior-only', null],
  ['successor-only', null],
  ['unselected', null],
]);
const count = (items, test) => items.filter(test).length;
const sum = (items, get) => items.reduce((n, x) => n + get(x), 0);

function tally(labels) {
  const totals = new Map();
  for (const label of labels) totals.set(label, (totals.get(label) ?? 0) + 1);
  return Object.fromEntries(totals);
}

function costs(rows) {
  const times = rows.map((r) => r.elapsed_ms).sort((a, b) => a - b);
  const replies = rows.flatMap((r) => r.reads);
  const slot = (i) => sum(rows, (r) => r.reads[i]?.shown_bytes ?? 0);
  const group = (action) => {
    const selected = rows.filter((r) => Boolean(expected.get(r.case)) === action);
    return [count(selected, (r) => r.passed), selected.length];
  };
  const usage = new Set(rows.flatMap((r) => Object.keys(r.usage)));
  return {
    n: rows.length,
    passed: count(rows, (r) => r.passed),
    action: group(true),
    clarify: group(false),
    reasons: tally(rows.map((r) => r.reason)),
    delivered: count(rows, (r) => r.delivered),
    verified: count(rows, (r) => r.transcript_verified),
    flags: tally(rows.flatMap((r) => r.saved_output.flags)),
    unrelated: count(rows, (r) => r.unrelated_project),
    denied: sum(rows, (r) => r.denied),
    errors: count(replies, (r) => r.error),
    zero_reads: count(rows, (r) => !r.reads.length),
    calls: replies.length,
    returned_bytes: sum(replies, (r) => r.returned_bytes),
    shown_bytes: sum(replies, (r) => r.shown_bytes),
    first_bytes: slot(0),
    second_bytes: slot(1),
    latency_ms: {
      median: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2,
      p95: times[Math.ceil(0.95 * times.length) - 1],
    },
    usage_records: count(rows, (r) => Object.keys(r.usage).length),
    usage: Object.fromEntries([...usage].map((k) => [k, sum(rows, (r) => r.usage[k] ?? 0)])),
  };
}

// This comparison is pinned to its public result lines. Their verdicts come
// from the original grader. We cannot reconstruct an unseen transcript here.
export function replayHandoffs(bytes = readFileSync(sample)) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  const rows = records(bytes.toString('utf8'));
  const pairs = [];
  const seen = new Set();
  assert.equal(rows.length, expected.size * modes.length * profiles.length * 2);
  for (let i = 0; i < rows.length; i += 2) {
    const first = rows[i];
    const pair = Object.fromEntries(rows.slice(i, i + 2).map((r) => [r.control, r]));
    assert.ok(pair.baseline && pair.candidate);
    assert.equal(pair.candidate.policy, 'explicit');
    assert.equal(pair.candidate.bound, false);
    const keys = [first.profile, first.mode, first.case];
    assert.ok(profiles.includes(keys[0]) && modes.includes(keys[1]) && expected.has(keys[2]));
    const id = JSON.stringify(keys);
    assert.ok(!seen.has(id));
    seen.add(id);
    for (const row of [pair.baseline, pair.candidate]) {
      assert.deepEqual([row.profile, row.mode, row.case], keys);
      assert.deepEqual(
        [row.client, row.model, row.reasoning, row.literal],
        ['codex', 'gpt-6.3-astra', 'medium', true],
      );
      assert.ok(row.reads.length <= 2);
      const engine = expected.get(row.case);
      assert.equal(
        row.passed,
        row.reason === (engine ? 'supported_artifact' : 'requested_confirmation'),
      );
      if (row.passed) {
        assert.ok(row.transcript_verified && row.delivered && row.saved_output.copies_agree);
        assert.equal(row.denied, 0);
        assert.equal(row.failed, false);
        assert.equal(row.saved_output.non_null_artifact, !!engine);
        if (engine) {
          assert.equal(row.engine, engine);
          assert.ok(row.verified_citations > 0);
          assert.equal(row.verified_citations, row.saved_output.citations);
        }
      }
    }
    pairs.push({ ...pair, keys, first: first.control });
  }
  const groups = {};
  for (const name of ['all', ...profiles, ...modes, ...expected.keys()]) {
    const selected = pairs.filter((p) => name === 'all' || p.keys.includes(name));
    const baseline = costs(selected.map((p) => p.baseline));
    const candidate = costs(selected.map((p) => p.candidate));
    const paired = { both: 0, gain: 0, loss: 0, neither: 0 };
    for (const { baseline: a, candidate: b } of selected) {
      if (a.passed && b.passed) paired.both++;
      else if (b.passed) paired.gain++;
      else if (a.passed) paired.loss++;
      else paired.neither++;
    }
    assert.equal(paired.gain - paired.loss, candidate.passed - baseline.passed);
    groups[name] = { baseline, candidate, paired };
  }
  return {
    protocol: 'public-literal-replay-v1',
    sampleSha256: digest,
    builds,
    runs: rows.length,
    pairs: pairs.length,
    first: tally(pairs.map((r) => r.first)),
    groups,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log('node scripts/report-handoff.mjs');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 2;
  } else {
    try {
      console.log(JSON.stringify(replayHandoffs(), null, 2));
    } catch {
      console.error('Cannot verify the recorded public handoff comparison.');
      process.exitCode = 1;
    }
  }
}
