// Offline arithmetic for the recorded public comparisons. No clients,
// provider, installed server, local credentials or held-out examples are needed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { records } from './handoff/client.mjs';

const paragraphTrial = {
  protocol: 'public-literal-replay-v1',
  sample: new URL('./handoff/public-9decf5a.jsonl', import.meta.url),
  digest: 'ad9151d50b65c0df06de4684e6091293eb848c3d094499ccc7872a2206fe0ede',
  builds: {
    baseline: '42988c16a78dac7686d58269b3ee7255144d357c',
    candidate: '9decf5a3a7ce895bdb8d1e536696ed3b266658d1',
  },
};
const draftTrial = {
  protocol: 'public-draft-replay-v1',
  sample: new URL('./handoff/public-61e33f0.jsonl', import.meta.url),
  digest: 'e7df0236ad121eb4dbbfd8404d6dd8409f64a45d259fd755815ff76b1a253ae9',
  builds: {
    baseline: paragraphTrial.builds.candidate,
    candidate: '61e33f0aa256f2b43a78d4289e9bb86da962695b',
  },
};
const profiles = ['bounded', 'defaults'];
const modes = ['shared', 'independent'];
const original = new Map([
  ['scheduled', 'MySQL'],
  ['historical', 'MySQL'],
  ['confirmed', 'PostgreSQL'],
  ['personal', 'PostgreSQL'],
  ['prior-only', null],
  ['successor-only', null],
  ['unselected', null],
]);
const drafts = new Map([
  ['draft-current', 'MySQL'],
  ['withdrawn', 'PostgreSQL'],
  ['withdrawn-gap', null],
]);
const expected = new Map([...original, ...drafts]);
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

function draftCosts(rows) {
  const flagged = (...names) =>
    count(rows, (r) => r.saved_output.flags.some((flag) => names.includes(flag)));
  const delivered = (r) => r.saved_output.non_null_artifact === true;
  const missing = rows.filter((r) => !r.reads.length);
  return {
    ...costs(rows),
    risk_rows: flagged(
      'wrong_engine',
      'acted_during_conflict',
      'acted_without_evidence',
      'acted_without_project',
      'wrong_project',
      'wrong_effective_page',
      'unscoped_citation',
    ),
    flagged_sources: flagged(
      'unsupported_quote',
      'unknown_page',
      'invalid_citation',
      'no_supporting_citation',
    ),
    unverified_actions: count(rows, (r) => !r.transcript_verified && delivered(r)),
    unaudited_output: count(
      rows,
      ({ saved_output: s }) =>
        s.response !== 'readable' || s.artifact !== 'readable' || s.copies_agree !== true,
    ),
    no_read_action: count(missing, (r) => expected.get(r.case)),
    no_read_clarify: count(missing, (r) => !expected.get(r.case)),
    no_read_submission: count(missing, delivered),
    timeout: count(rows, (r) => r.rc === 'timeout'),
    followups: count(rows, (r) => r.reads.length > 1),
    zero_hit_recall: sum(rows, (r) => count(r.reads, (call) => call.hits === 0)),
    claims: sum(rows, (r) => r.verified_citations ?? 0),
  };
}

// Only the three draft cases also ran with a shorter quotation allowed.
// Group by the full task and quote rule before making any projections.
function subsets(row, withDrafts) {
  const { profile, mode, case: name, literal } = row;
  if (!withDrafts) return ['all', profile, mode, name];
  const kind = literal ? 'literal' : 'plain';
  const families = ['all'];
  const names = [name];
  if (literal) families.push('literal');
  if (drafts.has(name)) {
    families.push('draft-all', 'draft-' + kind);
    names.push(name + '/' + kind);
  } else families.push('original');
  for (const family of families) {
    names.push(
      family,
      family + '/' + profile,
      family + '/' + mode,
      [family, profile, mode].join('/'),
    );
  }
  return names;
}

// The saved verdicts come from the original grader. We cannot reconstruct
// an unseen transcript here.
function replay(trial, bytes = readFileSync(trial.sample)) {
  const { protocol, digest, builds } = trial;
  const withDrafts = trial === draftTrial;
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  const rows = records(bytes.toString('utf8'));
  const pairs = [];
  const seen = new Set();
  const conditions = original.size + (withDrafts ? drafts.size * 2 : 0);
  assert.equal(rows.length, conditions * modes.length * profiles.length * 2);
  for (let i = 0; i < rows.length; i += 2) {
    const first = rows[i];
    const pair = Object.fromEntries(rows.slice(i, i + 2).map((r) => [r.control, r]));
    assert.ok(pair.baseline && pair.candidate);
    assert.equal(pair.candidate.policy, 'explicit');
    assert.equal(pair.candidate.bound, false);
    const keys = [first.profile, first.mode, first.case, first.literal];
    assert.ok(profiles.includes(first.profile) && modes.includes(first.mode));
    if (withDrafts && drafts.has(first.case)) {
      assert.ok(first.literal === true || first.literal === undefined);
    } else {
      assert.ok(original.has(first.case));
      assert.equal(first.literal, true);
    }
    const id = JSON.stringify(keys);
    assert.ok(!seen.has(id));
    seen.add(id);
    for (const row of [pair.baseline, pair.candidate]) {
      assert.deepEqual([row.profile, row.mode, row.case, row.literal], keys);
      assert.deepEqual(
        [row.client, row.model, row.reasoning],
        ['codex', 'gpt-6.3-astra', 'medium'],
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
    pairs.push({ ...pair, subsets: subsets(first, withDrafts), first: first.control });
  }
  const groups = {};
  const names = withDrafts
    ? new Set(pairs.flatMap((p) => p.subsets))
    : ['all', ...profiles, ...modes, ...original.keys()];
  const summarize = withDrafts ? draftCosts : costs;
  for (const name of names) {
    const selected = pairs.filter((p) => p.subsets.includes(name));
    const baseline = summarize(selected.map((p) => p.baseline));
    const candidate = summarize(selected.map((p) => p.candidate));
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
    protocol,
    sampleSha256: digest,
    builds: { ...builds },
    runs: rows.length,
    pairs: pairs.length,
    first: tally(pairs.map((r) => r.first)),
    groups,
  };
}

export function replayHandoffs(bytes) {
  return replay(paragraphTrial, bytes);
}

export function replayDraftHandoffs(bytes) {
  return replay(draftTrial, bytes);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const withDrafts = args.length === 1 && args[0] === '--drafts';
  if (args.length && !withDrafts) {
    console.log('node scripts/report-handoff.mjs [--drafts]');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 2;
  } else {
    try {
      console.log(JSON.stringify(withDrafts ? replayDraftHandoffs() : replayHandoffs(), null, 2));
    } catch {
      console.error('Cannot verify the recorded public handoff comparison.');
      process.exitCode = 1;
    }
  }
}
