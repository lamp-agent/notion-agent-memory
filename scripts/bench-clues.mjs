// Compare first responses on two fresh indexes. Reopen pins only after scoring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { evaluateLocomo } from './bench-locomo.mjs';
import { evaluateMobileMem } from './bench-mobilemem.mjs';
import { scoringCopy } from './bench-pins.mjs';
import { buildDigest, buildStore, observe, options, runnerDigest, sha } from './evidence-utils.mjs';

const hash = (value) => sha(JSON.stringify(value));
const beforeOptions = Object.freeze({ ...options, pin_sources: 'compact' });
const afterOptions = Object.freeze({ ...beforeOptions, follow_clues: true });
const runners = [
  'bench-clues',
  'bench-locomo',
  'bench-mobilemem',
  'bench-pins',
  'bench-evidence',
  'compact-observer',
];
const digest = () =>
  hash(runners.map((name) => runnerDigest(new URL(name + '.mjs', import.meta.url))));

// The old response must be recoverable by removing only suffixes and
// restoring its byte count. Compare warnings, versions and metadata too.
export function checkAdditions(before, after, measured) {
  const added = [];
  const restored = after.hits.map((hit, i) => {
    const old = before.hits[i];
    const parts = hit.supporting_passages ?? [];
    const keep = old?.supporting_passages?.length ?? 0;
    assert.ok(parts.length >= keep, 'Prior evidence removed');
    assert.ok(parts.length <= 2, 'Too many supplements');
    function record(part, observation, main) {
      assert.ok(observation.full && part.detail_level === 'l2', 'Incomplete addition');
      const via = part.matched_via ?? 'retrieval';
      assert.ok(
        main ? via === 'related' : ['related', 'nearby', 'retrieval'].includes(via),
        'Unexpected origin',
      );
      added.push({ session: observation.session, turn: observation.turn, via, main });
    }
    if (!old) record(hit, measured[i], true);
    for (let j = keep; j < parts.length; j++) record(parts[j], measured[i].supporting[j], false);
    if (parts.length === keep) return hit;
    const { supporting_passages, ...primary } = hit;
    if (old?.supporting_passages) primary.supporting_passages = parts.slice(0, keep);
    return primary;
  });
  assert.deepEqual(
    { ...after, tokens_used: before.tokens_used, hits: restored.slice(0, before.hits.length) },
    before,
    'Prior evidence changed',
  );
  return added;
}

async function verifyPins(engine, response) {
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const passages = response.hits.flatMap((h) => [h, ...(h.supporting_passages ?? [])]);
  for (const part of passages) {
    const { chunk_ids, expected_version } = part.expand;
    assert.match(expected_version, /^[\w-]{43}$/u);
    assert.deepEqual(part.expand, { chunk_ids, expected_version });
    const expanded = JSON.parse((await reader.expand(part.expand)).content[0].text);
    assert.equal(expanded.source_version, expected_version);
    assert.equal(expanded.chunks.length, 1);
    const [chunk] = expanded.chunks;
    assert.equal(chunk.page_id, part.page_id);
    assert.equal(chunk.chunk_id, chunk_ids[0]);
    if (part.detail_level === 'l2') assert.equal(chunk.text, part.excerpt);
  }
  return passages.length;
}

function delta(a, b) {
  assert.equal(a.results.length, b.results.length);
  for (const [i, old] of a.results.entries()) {
    const row = b.results[i];
    for (const key of ['group', 'index', 'sourceSha256', 'cutoffSha256', 'expected', 'category'])
      assert.deepEqual(row[key], old[key], 'Unpaired ' + key);
    for (const item of [old, row]) assert.equal(item.actualRequestSha256, item.requestSha256);
    const marked = row.added.filter(({ session, turn }) =>
      row.expected.some(([s, t]) => session === s && turn === t),
    );
    assert.equal(
      row.fullTurns - old.fullTurns,
      marked.length,
      'Unexplained change in marked turns',
    );
  }
  const additions = b.results.flatMap((row) => row.added);
  const gains = (key) => b.summary[key] - a.summary[key];
  return {
    questions: b.results.length,
    changed: b.results.filter((row) => row.added.length).length,
    kept: b.results.reduce((n, row) => n + row.pins, 0) - additions.length,
    addedPages: additions.filter((item) => item.main).length,
    addedPassages: additions.length,
    addedMarkedTurns: gains('fullTurns'),
    addedFullAll: gains('fullAll'),
    ...(a.summary.earlier
      ? { addedEarlierFullAll: b.summary.earlier.fullAll - a.summary.earlier.fullAll }
      : {}),
  };
}

export async function compareClues(dataset, worlds) {
  assert.ok(['locomo', 'mobilemem'].includes(dataset));
  const evaluate = dataset === 'locomo' ? evaluateLocomo : evaluateMobileMem;
  const originals = [];
  let cursor = 0;
  const run = (settings, follow) =>
    evaluate(worlds, {
      options: settings,
      buildStore(sessions) {
        return { ...buildStore(sessions), sourceSha256: hash(sessions) };
      },
      async observe({ engine, positions, sourceSha256 }, query) {
        const request = { query, ...settings };
        const actualRequestSha256 = hash(request);
        const start = performance.now();
        const result = await engine.recall(request);
        const ms = performance.now() - start;
        const wire = JSON.stringify(result);
        const response = scoringCopy(wire, 'compact');
        const measured = await observe(
          { engine: { recall: async () => response }, positions },
          query,
        );
        assert.equal(measured.responseSha256, sha(wire));
        const row = { ...measured, sourceSha256, actualRequestSha256, ms };
        if (!follow) {
          originals.push({ sourceSha256, actualRequestSha256, wire });
          return row;
        }
        const old = originals[cursor++];
        assert.equal(old.sourceSha256, sourceSha256);
        assert.equal(old.actualRequestSha256, hash({ query, ...beforeOptions }));
        const added = checkAdditions(JSON.parse(old.wire), response, measured.hits);
        const pins = await verifyPins(engine, response);
        return { ...row, added, pins };
      },
    });
  const before = await run(beforeOptions, false);
  const after = await run(afterOptions, true);
  assert.equal(cursor, originals.length);
  const changes =
    dataset === 'locomo'
      ? { locomo: delta(before, after) }
      : {
          temporal: delta(before.temporal, after.temporal),
          retrospective: delta(before.retrospective, after.retrospective),
        };
  return { options: { before: beforeOptions, after: afterOptions }, delta: changes, before, after };
}

if (import.meta.main) {
  const [dataset, path, license, ...extra] = process.argv.slice(2);
  const locomo = dataset === 'locomo';
  if (!path || extra.length || !(locomo ? license : dataset === 'mobilemem' && !license))
    throw new Error('Expected locomo locomo10.json LICENSE.txt or mobilemem mobilemem_data.json');
  const data = readFileSync(path);
  const datasetSha256 = sha(data);
  const licenseSha256 = locomo ? sha(readFileSync(license)) : undefined;
  if (locomo) {
    assert.equal(datasetSha256, '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4');
    assert.equal(licenseSha256, '41003d4a74749c0220e33dd415042164b5a1093ed401f36277234f772d22d3d0');
  } else
    assert.equal(datasetSha256, '73977e068030cee506c32b4cd01cdec788938777450a57312b5f27ce136745b1');
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const probe = buildStore([]);
  try {
    await assert.rejects(
      probe.engine.recall({ query: 'probe', reinforce: false, follow_clues: true }),
      /follow_clues/u,
      'Rebuild with follow_clues support',
    );
  } finally {
    probe.close();
  }
  const comparison = await compareClues(dataset, JSON.parse(data));
  for (const arm of [comparison.before, comparison.after]) {
    if (locomo) {
      const { total, scored, markedTurns, skipped } = arm.summary;
      assert.deepEqual([arm.groups.length, total, scored, markedTurns], [10, 1986, 1527, 2329]);
      assert.deepEqual(skipped, { adversarial: 446, noEvidence: 4, unresolved: 9 });
    } else {
      const { summary: t } = arm.temporal,
        { summary: r } = arm.retrospective;
      assert.deepEqual(
        [
          arm.groups.length,
          t.scored,
          t.markedTurns,
          t.earlier.markedTurns,
          r.scored,
          r.markedTurns,
        ],
        [2, 56, 163, 90, 1317, 1979],
      );
    }
  }
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(digest(), runnerSha256, 'Runner changed during run');
  console.log(
    JSON.stringify({
      protocol: 'compact-clues-v1',
      dataset,
      datasetSha256,
      licenseSha256,
      engineSha256,
      runnerSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      ...comparison,
    }),
  );
}
