// LoCoMo10, Maharana et al. (ACL 2024), CC BY-NC 4.0. Supply local files.
// https://github.com/snap-research/locomo/tree/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { buildDigest, sha } from './evidence-utils.mjs';
import { benchmarkProfile, direct } from './benchmark-profile.mjs';
import { observeTranscripts, settings } from './transcript-observer.mjs';
import {
  compareTranscripts,
  coverage,
  longBytes,
  maxPoints,
  readLimit,
  stratum,
  summarize,
  transcriptMode,
} from './transcript-report.mjs';

const dataset = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
const license = '41003d4a74749c0220e33dd415042164b5a1093ed401f36277234f772d22d3d0';
const protocol = 'locomo-session-transcript-v1';
const hash = (value) => sha(JSON.stringify(value));
const script = (name) => sha(readFileSync(new URL(name + '.mjs', import.meta.url)));
const runnerDigest = () =>
  hash(
    [
      'bench-transcripts',
      'benchmark-profile',
      'transcript-observer',
      'transcript-report',
      'evidence-utils',
      'bench-auto',
      'check-linked-excerpt',
      'bench-groups',
      'bench-locomo',
      'bench-mobilemem',
      'bench-pins',
      'compact-observer',
      'bench-evidence',
    ].map(script),
  );

// Pack without looking at questions. All coordinates in a block, including
// separator widths and the speaker prefix, are measured in Unicode code points.
export function packTranscript(conversation) {
  const keys = Object.keys(conversation)
    .filter((k) => /^session_\d+$/u.test(k))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
  assert.ok(keys.length, 'No sessions');
  const index = new Map(),
    pages = [],
    layout = [],
    original = [];
  for (const [page, key] of keys.entries()) {
    assert.equal(key, 'session_' + (page + 1));
    const records = conversation[key];
    assert.ok(Array.isArray(records) && records.length, 'Empty session');
    const blocks = [],
      locations = [],
      turns = [];
    for (const [turn, { dia_id, speaker, text }] of records.entries()) {
      assert.ok(
        typeof dia_id === 'string' && dia_id.trim() && !index.has(dia_id),
        'Invalid or duplicate dialogue ID',
      );
      assert.ok(
        typeof speaker === 'string' && speaker.trim() && typeof text === 'string' && text.trim(),
      );
      const body = speaker + ': ' + text;
      assert.ok(!body.includes('\0') && body.isWellFormed(), 'Invalid dialogue text');
      const length = [...body].length;
      assert.ok(length <= maxPoints, 'One turn exceeds the paragraph limit');
      if (!locations.length || locations.at(-1).points + 1 + length > maxPoints) {
        blocks.push('');
        locations.push({ turns: [], points: 0 });
      }
      const block = blocks.length - 1;
      const pos = locations[block];
      const start = pos.points ? pos.points + 1 : 0,
        end = start + length;
      blocks[block] += (pos.points ? '\n' : '') + body;
      // A logical dialogue turn can contain more than one physical line.
      const breaks = [...body].flatMap((c, i) => (c === '\n' ? [start + i] : []));
      pos.turns.push({ turn, start, end, digest: sha(body), ...(breaks.length && { breaks }) });
      pos.points = end;
      index.set(dia_id, { page, block, turn, start, end });
      turns.push(body);
    }
    for (const [i, value] of blocks.entries()) {
      const chars = [...value];
      const located = locations[i];
      assert.equal(located.points, chars.length);
      for (const t of located.turns)
        assert.equal(chars.slice(t.start, t.end).join(''), turns[t.turn]);
      Object.assign(located, { bytes: Buffer.byteLength(value), digest: sha(value) });
    }
    pages.push(blocks);
    layout.push(locations);
    original.push(turns);
  }
  return { pages, layout, index, original: hash(original) };
}

// Independently bind each line window to its source on the scoring side.
// A search window may cover a complete block, but still needs a quote receipt.
function lineSources(pages, observed) {
  const windows = observed.extra.filter((p) => p.partial).slice(observed.check ? 1 : 0); // A preceding L1 excerpt need not span complete lines.
  const n = observed.turnChecks?.length ?? 0;
  assert.equal(windows.length, n + (observed.matchChecks?.length ?? 0));
  const sources = windows.map(({ page, block, intervals, visible }, i) => {
    const [[start, end]] = intervals;
    const points = [...pages[page][block]];
    assert.ok(!start || points[start - 1] === '\n');
    assert.ok(end === points.length || points[end] === '\n');
    const text = points.slice(start, end).join('');
    const digest = sha(text);
    assert.equal(digest, visible);
    return { page, block, start, end, digest, ...(i >= n && { units: text.length }) };
  });
  return {
    ...(observed.turnChecks && { turnSources: sources.slice(0, n) }),
    ...(observed.matchChecks && { matchSources: sources.slice(n) }),
  };
}

export async function evaluateTranscripts(worlds, observe = observeTranscripts, mode = 'linked') {
  const maxReadBytes = readLimit(mode);
  assert.ok(Array.isArray(worlds) && worlds.length);
  const groups = [],
    skipped = { adversarial: 0, noEvidence: 0, unresolved: 0 };
  let total = 0,
    n = 0,
    marked = 0;
  for (const [group, world] of worlds.entries()) {
    const { pages, layout, index: ids, original } = packTranscript(world.conversation);
    const source = hash(pages),
      table = [],
      omitted = [],
      queries = [];
    assert.ok(Array.isArray(world.qa));
    for (const [index, q] of world.qa.entries()) {
      total++;
      assert.ok(q.evidence == null || Array.isArray(q.evidence));
      assert.ok(Number.isInteger(q.category) && q.category >= 1 && q.category <= 5);
      const evidence = [...new Set(q.evidence)];
      const reason =
        q.category === 5
          ? 'adversarial'
          : !evidence.length
            ? 'noEvidence'
            : evidence.some((id) => !ids.has(id))
              ? 'unresolved'
              : null;
      if (reason) {
        skipped[reason]++;
        omitted.push({ index, reason });
        continue;
      }
      assert.ok(typeof q.question === 'string' && q.question.trim());
      queries.push(q.question.trim());
      const targets = evidence.map((id) => ids.get(id));
      table.push({
        index,
        category: q.category,
        untrimmed: sha(q.question),
        targets,
        stratum: stratum(layout, targets),
      });
      n++;
      marked += targets.length;
    }
    // This is the only engine boundary. No answer, label or position enters.
    const observed =
      mode === 'linked' ? await observe(pages, queries) : await observe(pages, queries, mode);
    assert.equal(hash(pages), source);
    assert.equal(observed.length, table.length);
    const rows = observed.map((run, i) => {
      const label = table[i];
      assert.equal(run.query, sha(queries[i]));
      return {
        ...label,
        observed: run,
        ...lineSources(pages, run),
        first: coverage(run.first, label.targets),
        linked: coverage([...run.first, ...run.extra], label.targets),
      };
    });
    groups.push({ group, original, source, layout, omitted, rows });
  }
  const run = {
    ...(mode !== 'linked' && { mode }),
    maxReadBytes,
    total,
    n,
    marked,
    skipped,
    groups,
  };
  return { ...run, summary: summarize(run) };
}

function checkProtocol(run) {
  const profiles = {
    '--personal': { scope: '', decision_context: true },
    '--personal-legacy': { scope: '' },
  };
  if (Object.hasOwn(run, 'profile'))
    assert.ok(typeof run.profile === 'string' && Object.hasOwn(profiles, run.profile));
  for (const [key, value] of Object.entries({
    protocol,
    dataset,
    license,
    settings: { ...settings, ...profiles[run.profile] },
    maxPoints,
    longBytes,
    separator: 'LF',
    maxReadBytes: readLimit(transcriptMode(run)),
    total: 1986,
    n: 1527,
    marked: 2329,
    skipped: { adversarial: 446, noEvidence: 4, unresolved: 9 },
  }))
    assert.deepEqual(run[key], value);
  assert.equal(run.groups.length, 10);
  for (const key of ['runner', 'engine', 'storeScript']) assert.match(run[key], /^[a-f0-9]{64}$/u);
  for (const key of ['node', 'icu', 'sqlite']) assert.ok(typeof run[key] === 'string' && run[key]);
}
function read(path) {
  const raw = readFileSync(path);
  const run = JSON.parse(raw[0] === 31 && raw[1] === 139 ? gunzipSync(raw) : raw);
  checkProtocol(run);
  const report = {
    mode: transcriptMode(run),
    ...(run.profile ? { profile: run.profile } : {}),
    maxReadBytes: run.maxReadBytes,
    engine: run.engine,
    runSha256: sha(raw),
    ...summarize(run),
  };
  return { run, report };
}
export { read as readTranscriptRun };
function replay(path, other) {
  const { run, report } = read(path);
  const result = {
    protocol,
    runner: run.runner,
    dataset,
    license,
    longBytesExclusive: longBytes,
    macro: 'mean over nonempty conversation groups within stratum',
    metric:
      'entire speaker-prefixed turn within a single displayed interval at the original position',
    before: report,
  };
  if (other) {
    const after = read(other);
    result.after = after.report;
    result.paired = compareTranscripts(run, after.run);
  }
  return result;
}

async function measure(dataPath, licensePath, mode = 'linked', flag) {
  const profile = await benchmarkProfile(flag);
  const observer = (pages, queries, mode) => observeTranscripts(pages, queries, mode, profile);
  const file = readFileSync(dataPath);
  assert.equal(sha(file), dataset, 'Wrong LoCoMo data revision');
  assert.equal(sha(readFileSync(licensePath)), license, 'Wrong LoCoMo license revision');
  const engine = buildDigest(),
    runner = runnerDigest();
  const run = {
    protocol,
    engine,
    dataset,
    license,
    runner,
    storeScript: script('evidence-utils'),
    node: process.version,
    icu: process.versions.icu,
    sqlite: process.versions.sqlite,
    ...(profile === direct ? {} : { profile: flag }),
    settings: { ...settings, ...profile.filters },
    maxPoints,
    longBytes,
    separator: 'LF',
    ...(await evaluateTranscripts(JSON.parse(file), observer, mode)),
  };
  checkProtocol(run);
  assert.equal(buildDigest(), engine, 'Build changed during run');
  assert.equal(runnerDigest(), runner, 'Runner changed during run');
  return run;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const profile = ['--personal', '--personal-legacy'].includes(args[0]) ? args.shift() : undefined;
  const [first, second, third, ...rest] = args;
  const check = first === '--check',
    compare = first === '--compare',
    dialogue = new Map([
      ['--dialogue', 'dialogue'],
      ['--dialogue-overviews', 'dialogue_overviews'],
      ['--dialogue-extended', 'dialogue_extended'],
      ['--dialogue-search', 'dialogue_search'],
    ]).get(first);
  if (
    !first ||
    (profile && (check || compare)) ||
    !second ||
    rest.length ||
    (compare || dialogue ? !third : third !== undefined) ||
    (dialogue && second.startsWith('--')) ||
    (!check && !compare && !dialogue && first.startsWith('--'))
  )
    throw new Error(
      'Expected [--personal|--personal-legacy] [--dialogue | --dialogue-overviews | --dialogue-extended | --dialogue-search] locomo10.json LICENSE.txt (CC BY-NC 4.0), --check run.json or --compare before.json after.json',
    );
  try {
    const report =
      check || compare
        ? replay(second, third)
        : dialogue
          ? await measure(second, third, dialogue, profile)
          : await measure(first, second, undefined, profile);
    console.log(JSON.stringify(report));
  } catch (error) {
    // Assertion diffs and malformed input errors can contain licensed text.
    const frame = String(error.stack)
      .split('\n')
      .find((s) => /^ +at .*transcript[-\w]*\.mjs:\d+:\d+/u.test(s));
    const reason = [
      'Wrong LoCoMo data revision',
      'Wrong LoCoMo license revision',
      'Build changed during run',
      'Runner changed during run',
      'Different inputs, layouts, settings or runner',
    ].find((message) => error.message.startsWith(message));
    console.error(JSON.stringify({ error: error.code ?? error.name, reason, frame }));
    process.exitCode = 1;
  }
}
