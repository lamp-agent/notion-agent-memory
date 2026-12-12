import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildStore, observe, buildDigest, runnerDigest, sha, options } from './evidence-utils.mjs';

const datasetSha = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';

// Only the evaluator handles the original identifiers, labels and grouping.
function labels(row) {
  const ids = row.haystack_session_ids;
  assert.equal(ids.length, row.haystack_sessions.length);
  const expected = row.answer_session_ids.map((id) => {
    const i = ids.indexOf(id);
    assert.ok(i >= 0 && i === ids.lastIndexOf(id), 'Missing or ambiguous evidence session');
    return i;
  });
  assert.ok(expected.length && new Set(expected).size === expected.length);
  const marked = row.haystack_sessions.flatMap((turns, session) =>
    turns.flatMap((t, turn) => {
      if (t.has_answer !== true) return [];
      assert.ok(expected.includes(session) && t.content.trim(), 'Unusable evidence label');
      return [[session, turn]];
    }),
  );
  assert.ok(marked.length, 'No labeled turn');
  return { expected, marked };
}

export async function evaluate(row, open = buildStore) {
  const { expected, marked } = labels(row);
  const sessions = row.haystack_sessions.map((turns) => turns.map((t) => t.content));
  const inputSha256 = sha(JSON.stringify({ sessions, query: row.question }));
  const handle = open(sessions);
  try {
    const observation = await observe(handle, row.question);
    const passages = observation.hits.flatMap((h) => [h, ...h.supporting]);
    const located = marked.filter(([s, t]) =>
      passages.some((p) => p.session === s && p.turn === t),
    );
    const full = marked.filter(([s, t]) =>
      passages.some((p) => p.session === s && p.turn === t && p.full),
    );
    const covers = (pairs) => expected.every((s) => pairs.some(([i]) => s === i));
    // Some reference sessions lack any turn marker. Keep session and known-turn
    // outcomes, but never infer full coverage from partial annotation.
    const aligned = covers(marked);
    return {
      inputSha256,
      sessions: sessions.length,
      turns: sessions.reduce((n, s) => n + s.length, 0),
      expected,
      marked,
      ...observation,
      sessionAll: expected.every((s) => observation.hits.some((h) => h.session === s)),
      locatedAll: aligned ? covers(located) : null,
      fullAll: aligned ? covers(full) : null,
      markedTurns: marked.length,
      locatedTurns: located.length,
      fullTurns: full.length,
    };
  } finally {
    handle.close();
  }
}

export function summarize(results) {
  assert.ok(results.length);
  const sum = (field) => results.reduce((n, r) => n + r[field], 0);
  const percentile = (field, p) =>
    results.map((r) => r[field]).sort((a, b) => a - b)[Math.ceil(p * results.length) - 1];
  return {
    scored: results.length,
    sessions: sum('sessions'),
    turns: sum('turns'),
    sessionAll: results.filter((r) => r.sessionAll).length,
    aligned: results.filter((r) => r.fullAll !== null).length,
    locatedAll: results.filter((r) => r.locatedAll).length,
    fullAll: results.filter((r) => r.fullAll).length,
    markedTurns: sum('markedTurns'),
    locatedTurns: sum('locatedTurns'),
    fullTurns: sum('fullTurns'),
    bytes: sum('bytes'),
    p50bytes: percentile('bytes', 0.5),
    p95bytes: percentile('bytes', 0.95),
    p50ms: percentile('ms', 0.5),
    p95ms: percentile('ms', 0.95),
  };
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error('Pass the path to longmemeval_s_cleaned.json');
  const data = readFileSync(file);
  assert.equal(sha(data), datasetSha, 'Use the pinned LongMemEval_S cleaned dataset');
  const rows = JSON.parse(data.toString('utf8'));
  const engineSha256 = buildDigest(),
    runnerSha256 = runnerDigest(import.meta.url);
  const results = [];
  for (const [index, row] of rows.entries()) {
    if (row.question_id.endsWith('_abs')) continue;
    results.push({ index, type: row.question_type, ...(await evaluate(row)) });
    if (results.length % 50 === 0) console.error('Evaluated', results.length);
  }
  const summary = summarize(results);
  assert.deepEqual(
    [rows.length, summary.scored, summary.aligned, summary.markedTurns],
    [500, 470, 438, 886],
  );
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(runnerDigest(import.meta.url), runnerSha256, 'Runner changed during run');
  const categories = Object.fromEntries(
    Object.entries(Object.groupBy(results, (r) => r.type)).map(([k, v]) => [k, summarize(v)]),
  );
  console.log(
    JSON.stringify({
      protocol: 'longmemeval-s-turn-evidence-v1',
      datasetSha256: datasetSha,
      engineSha256,
      runnerSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      options,
      skippedAbstentions: rows.length - results.length,
      summary,
      categories,
      results,
    }),
  );
}
