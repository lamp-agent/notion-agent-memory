// Compare the three public response formats using the same read-only index.
// Do not expand any source for this metric. Score only bytes sent in recall.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate, summarize } from './bench-evidence.mjs';
import { buildStore, buildDigest, options, runnerDigest, sha } from './evidence-utils.mjs';

const formats = { default: {}, pin: { pin_sources: true }, compact: { pin_sources: 'compact' } };
const datasetSha = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const digest = () =>
  sha(
    JSON.stringify([
      runnerDigest(import.meta.url),
      runnerDigest(new URL('./bench-evidence.mjs', import.meta.url)),
    ]),
  );

// The fixture contains only native paragraphs. Derive their two IDs from the
// displayed selector, without adding bytes or consulting reference labels.
export function scoringCopy(wire, format) {
  const copy = JSON.parse(wire);
  for (const main of copy.hits) {
    for (const part of [main, ...(main.supporting_passages ?? [])]) {
      if (format === 'default') {
        assert.equal(part.expand, undefined);
        continue;
      }
      const { chunk_ids, expected_version } = part.expand;
      assert.equal(chunk_ids.length, 1);
      assert.match(chunk_ids[0], /^block:.+/u);
      assert.ok(expected_version);
      if (format === 'compact') {
        assert.ok(!('block_id' in part) && !('chunk_id' in part));
        Object.defineProperties(part, {
          block_id: { value: chunk_ids[0].slice(6) },
          chunk_id: { value: chunk_ids[0] },
        });
      }
      assert.equal(part.chunk_id, chunk_ids[0]);
    }
  }
  assert.equal(JSON.stringify(copy), wire);
  return copy;
}

export async function evaluateFormats(item) {
  let store;
  const results = {};
  try {
    for (const [format, params] of Object.entries(formats)) {
      let wire, ms;
      const observed = await evaluate(item, (sessions) => {
        store ??= buildStore(sessions);
        return {
          positions: store.positions,
          close() {},
          engine: {
            async recall(req) {
              const start = performance.now();
              const reply = await store.engine.recall({ ...req, ...params });
              ms = performance.now() - start;
              wire = JSON.stringify(reply);
              return scoringCopy(wire, format);
            },
          },
        };
      });
      assert.equal(observed.bytes, Buffer.byteLength(wire));
      assert.equal(observed.responseSha256, sha(wire));
      results[format] = { ...observed, ms };
    }
    return results;
  } finally {
    store?.close();
  }
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Pass the path to longmemeval_s_cleaned.json');
  const data = readFileSync(process.argv[2]);
  assert.equal(sha(data), datasetSha, 'Use the pinned LongMemEval_S cleaned dataset');
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const rows = JSON.parse(data);
  const arms = Object.fromEntries(
    Object.entries(formats).map(([name, params]) => [
      name,
      { options: { ...options, ...params }, results: [] },
    ]),
  );
  for (const [index, item] of rows.entries()) {
    if (item.question_id.endsWith('_abs')) continue;
    for (const [name, row] of Object.entries(await evaluateFormats(item))) {
      arms[name].results.push({ index, type: item.question_type, ...row });
    }
    if (arms.default.results.length % 50 === 0)
      console.error('Compared', arms.default.results.length);
  }
  for (const arm of Object.values(arms)) {
    arm.summary = summarize(arm.results);
    assert.deepEqual(
      [rows.length, arm.summary.scored, arm.summary.aligned, arm.summary.markedTurns],
      [500, 470, 438, 886],
    );
    arm.categories = Object.fromEntries(
      Object.entries(Object.groupBy(arm.results, (r) => r.type)).map(([k, v]) => [k, summarize(v)]),
    );
  }
  assert.equal(buildDigest(), engineSha256);
  assert.equal(digest(), runnerSha256);
  console.log(
    JSON.stringify({
      protocol: 'longmemeval-s-source-formats-v1',
      engineSha256,
      runnerSha256,
      datasetSha256: datasetSha,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      skippedAbstentions: rows.length - arms.default.results.length,
      arms,
    }),
  );
}
