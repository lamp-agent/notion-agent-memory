import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evidenceDigest, evidenceFormat } from './compact-observer.mjs';
import { buildDigest, buildStore, observe, options, sha } from './evidence-utils.mjs';

// LoCoMo, Maharana et al. (ACL 2024), CC BY-NC 4.0. Supply both files locally.
// https://github.com/snap-research/locomo/tree/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376
const datasetSha256 = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
const licenseSha256 = '41003d4a74749c0220e33dd415042164b5a1093ed401f36277234f772d22d3d0';

function project(conversation) {
  const positions = new Map();
  const sessions = Object.keys(conversation)
    .filter((k) => /^session_\d+$/.test(k))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
    .map((key, session) => {
      assert.equal(key, 'session_' + (session + 1));
      return conversation[key].map(({ dia_id, speaker, text }, turn) => {
        assert.ok(typeof dia_id === 'string' && !positions.has(dia_id), 'Ambiguous dialogue ID');
        assert.ok(typeof speaker === 'string' && typeof text === 'string' && text.trim());
        positions.set(dia_id, { session, turn });
        return speaker + ': ' + text;
      });
    });
  return { sessions, positions };
}

function score(expected, hits) {
  const turns = hits.flatMap((h) => [h, ...h.supporting]);
  const matched = expected.map(({ session, turn }) =>
    turns.find((t) => t.session === session && t.turn === turn),
  );
  const locatedTurns = matched.filter(Boolean).length;
  const fullTurns = matched.filter((m) => m?.full).length;
  return {
    markedTurns: expected.length,
    locatedTurns,
    fullTurns,
    sessionAll: expected.every((e) => hits.some((h) => h.session === e.session)),
    locatedAll: locatedTurns === expected.length,
    fullAll: fullTurns === expected.length,
  };
}

const mean = (items, value) => items.reduce((n, r) => n + value(r), 0) / items.length;

function totals(rows) {
  assert.ok(rows.length, 'No scorable LoCoMo questions');
  const sum = (key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  return {
    scored: rows.length,
    sessionAll: sum('sessionAll'),
    locatedAll: sum('locatedAll'),
    fullAll: sum('fullAll'),
    markedTurns: sum('markedTurns'),
    locatedTurns: sum('locatedTurns'),
    fullTurns: sum('fullTurns'),
    meanLocatedFraction: mean(rows, (r) => r.locatedTurns / r.markedTurns),
    meanFullFraction: mean(rows, (r) => r.fullTurns / r.markedTurns),
  };
}

// Each conversation is one independent group. Only the speaker-prefixed text and
// the current question cross the engine boundary. Never fetch linked media.
export async function evaluateLocomo(worlds, adapter = { buildStore, observe }) {
  const groups = [],
    results = [];
  const skipped = { adversarial: 0, noEvidence: 0, unresolved: 0 };
  for (const [group, world] of worlds.entries()) {
    const { sessions, positions } = project(world.conversation);
    const sourceSha256 = sha(JSON.stringify(sessions));
    const start = results.length;
    const handle = adapter.buildStore(sessions);
    try {
      for (const [index, q] of world.qa.entries()) {
        const evidence = [...new Set(q.evidence)];
        const reason =
          q.category === 5
            ? 'adversarial'
            : !evidence.length
              ? 'noEvidence'
              : evidence.some((d) => !positions.has(d))
                ? 'unresolved'
                : null;
        if (reason) {
          skipped[reason]++;
          continue;
        }
        assert.ok(typeof q.question === 'string' && q.question.trim());
        const expected = evidence.map((d) => positions.get(d));
        const requestSha256 = sha(
          JSON.stringify({ query: q.question, ...(adapter.options ?? options) }),
        );
        const observation = await adapter.observe(handle, q.question);
        results.push({
          group,
          index,
          requestSha256,
          category: q.category,
          expected: expected.map(({ session, turn }) => [session, turn]),
          ...observation,
          ...score(expected, observation.hits),
        });
      }
    } finally {
      handle.close();
    }
    groups.push({
      group,
      sourceSha256,
      sessions: sessions.length,
      turns: positions.size,
      total: world.qa.length,
      ...totals(results.slice(start)),
    });
  }
  const summary = {
    total: groups.reduce((n, g) => n + g.total, 0),
    skipped,
    ...totals(results),
    sessions: groups.reduce((n, g) => n + g.sessions, 0),
    turns: groups.reduce((n, g) => n + g.turns, 0),
    meanBytes: mean(results, (r) => r.bytes),
  };
  const groupMacro = {
    sessionAll: mean(groups, (g) => g.sessionAll / g.scored),
    locatedAll: mean(groups, (g) => g.locatedAll / g.scored),
    fullAll: mean(groups, (g) => g.fullAll / g.scored),
    meanLocatedFraction: mean(groups, (g) => g.meanLocatedFraction),
    meanFullFraction: mean(groups, (g) => g.meanFullFraction),
  };
  return { summary, groupMacro, groups, results };
}

if (import.meta.main) {
  const [dataPath, licensePath, ...flags] = process.argv.slice(2);
  if (!dataPath || !licensePath)
    throw new Error('Pass locomo10.json and LICENSE.txt (CC BY-NC 4.0)');
  assert.equal(sha(readFileSync(licensePath)), licenseSha256, 'Wrong LoCoMo license revision');
  const file = readFileSync(dataPath);
  assert.equal(sha(file), datasetSha256, 'Wrong LoCoMo data revision');
  const adapter = evidenceFormat(flags);
  const engineSha256 = buildDigest(),
    runnerSha256 = evidenceDigest(import.meta.url);
  const report = await evaluateLocomo(JSON.parse(file.toString('utf8')), adapter);
  assert.equal(report.groups.length, 10);
  assert.equal(report.summary.total, 1986);
  assert.equal(report.summary.scored, 1527);
  assert.equal(report.summary.markedTurns, 2329);
  assert.deepEqual(report.summary.skipped, { adversarial: 446, noEvidence: 4, unresolved: 9 });
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(evidenceDigest(import.meta.url), runnerSha256, 'Runner changed during run');
  console.log(
    JSON.stringify({
      protocol: 'locomo10-text-evidence-v1',
      datasetSha256,
      licenseSha256,
      runnerSha256,
      engineSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      options: adapter.options,
      ...report,
    }),
  );
}
