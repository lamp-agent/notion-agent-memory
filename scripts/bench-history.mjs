// Compare latency only when the same pages are returned in the same order.
// Keep history construction, indexing, connection setup and scoring off the clock.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildDigest, sha } from './evidence-utils.mjs';
import { evaluate, pinnedQuestions, sessionCorpus } from './bench-recall.mjs';

const now = () => Date.parse(sessionCorpus.stamp);
const names = ['baseline', 'baselinePinned', 'candidate'];
const orders = [
  [0, 1, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
  [1, 0, 2],
  [0, 2, 1],
];

async function implementation(root, explicit) {
  const load = (p) => import(pathToFileURL(join(root, 'dist', p + '.js')).href);
  const { SqliteStore } = await load('storage/sqlite-store');
  const { HybridSearch } = await load('search/hybrid-search');
  const { MemoryRanking } = await load('search/memory-ranking');
  const { sourceVersion } = await load('service/evidence');
  const { projectRead, readProjectPolicy } = explicit ? await load('project-policy') : {};
  const policy = explicit ? readProjectPolicy({}) : undefined;
  if (explicit) assert.equal(policy.mode, 'explicit');
  return {
    Store: SqliteStore,
    sourceVersion,
    use(store) {
      const hybrid = new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now);
      const engine = new MemoryRanking(store, hybrid, { now });
      return (input) => engine.recall(explicit ? projectRead(policy, input).options : input);
    },
  };
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => ['p' + p, sorted[Math.ceil((values.length * p) / 100) - 1]]),
  );
}

async function measureOne(input, builds, path, index) {
  const stores = [],
    recall = [];
  const positions = new Map();
  const blockIds = new Map();
  const writer = new builds[0].Store(path);
  try {
    for (const [i, text] of input.sessions.entries()) {
      const page = sessionCorpus.snapshot(text, i);
      writer.upsertPage(page);
      positions.set(page.source.page_id, i);
      blockIds.set(page.source.page_id, page.blocks[0].block_id);
    }
  } finally {
    writer.close();
  }
  try {
    for (const j of orders[index % orders.length]) {
      stores[j] = new builds[j].Store(path);
      recall[j] = builds[j].use(stores[j]);
    }
    const request = {
      query: input.query,
      scope: '',
      detail_level: 'l1',
      limit: 10,
      reinforce: false,
    };
    const samples = [];
    const citations = [];
    const first = orders[(index + 2) % orders.length];
    let retrieved;
    for (const order of [first, first.toReversed()]) {
      const measurements = {};
      // Reverse the query order for the second read on the same handles.
      for (const j of order) {
        const start = performance.now();
        const output = await recall[j](j === 1 ? { ...request, pin_sources: true } : request);
        const ms = performance.now() - start;
        const ids = output.hits.map((h) => positions.get(h.page_id));
        retrieved ??= ids;
        assert.deepEqual(ids, retrieved, 'Different page order at question ' + (index + 1));
        if (j > 0) citations.push({ j, hits: output.hits });
        if (j === 2) {
          assert.ok(output.hits.every((h) => h.decision?.scope === ''));
          assert.equal(output.decision_checks?.length ?? 0, 0);
        }
        measurements[names[j]] = { ms, bytes: Buffer.byteLength(JSON.stringify(output)) };
      }
      samples.push(measurements);
    }
    // Check the actual selected block, policy and edition after both reads.
    // Doing additional lookups between passes could warm just one connection.
    for (const { j, hits } of citations) {
      for (const hit of hits) {
        const block = blockIds.get(hit.page_id);
        assert.ok(
          block && hit.block_id === block && hit.chunk_id === 'block:' + block,
          'Unexpected source block',
        );
        const selector = {
          chunk_ids: ['block:' + block],
          scope: '',
          ...(j === 2 ? { decision_context: true } : {}),
        };
        const edition = stores[j].disclosure.sourceEdition(hit.page_id);
        assert.deepEqual(
          hit.expand,
          {
            ...selector,
            expected_version: builds[j].sourceVersion(selector, [edition]),
          },
          'Invalid personal block selector or version',
        );
      }
    }
    return { retrieved, samples };
  } finally {
    for (const store of stores) store?.close();
  }
}

export async function compareHistory(questions, { baseline, candidate, temporary = tmpdir() }) {
  const describe = (root) => ({
    version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    sha256: buildDigest(join(root, 'dist')),
  });
  const engines = [describe(baseline), describe(candidate)];
  const old = await implementation(baseline, false);
  const next = await implementation(candidate, true);
  const results = [];
  const seen = new Set();
  let excluded = 0;
  for await (const row of questions) {
    assert.ok(
      typeof row.question_id === 'string' && row.question_id && !seen.has(row.question_id),
      'Missing or duplicate question ID',
    );
    seen.add(row.question_id);
    if (row.question_id.endsWith('_abs')) {
      excluded++;
      continue;
    }
    // A distinct directory also isolates journal files on every platform.
    const root = mkdtempSync(join(temporary, 'memory-history-'));
    try {
      let samples;
      const result = await evaluate(row, async (input) => {
        const measured = await measureOne(
          input,
          [old, old, next],
          join(root, 'history.sqlite'),
          results.length,
        );
        samples = measured.samples;
        return { retrieved: measured.retrieved, ms: samples[0].candidate.ms };
      });
      const { id, inputSha256, hit1, all5, all10 } = result;
      results.push({ id, inputSha256, hit1, all5, all10, samples });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.ok(results.length, 'No eligible questions');
  assert.deepEqual(
    engines,
    [describe(baseline), describe(candidate)],
    'A build changed during the comparison',
  );
  const summary = [0, 1].map((pass) =>
    Object.fromEntries(
      names.map((name) => {
        const values = results.map((row) => row.samples[pass][name]);
        return [
          name,
          {
            ms: percentiles(values.map((x) => x.ms)),
            bytes: percentiles(values.map((x) => x.bytes)),
          },
        ];
      }),
    ),
  );
  return {
    protocol: 'paired-history-v2',
    node: process.version,
    sqlite: process.versions.sqlite,
    icu: process.versions.icu,
    engines,
    n: results.length,
    excluded,
    coverage: {
      hit1: results.filter((r) => r.hit1).length,
      all5: results.filter((r) => r.all5).length,
      all10: results.filter((r) => r.all10).length,
    },
    summary,
    results,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      dataset: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || !values.baseline || !values.dataset) {
    console.log(
      'node scripts/bench-history.mjs --baseline TRUSTED_BUILD --dataset longmemeval_s_cleaned.json [--candidate TRUSTED_BUILD]',
    );
    process.exit(values.help ? 0 : 2);
  }
  const questions = pinnedQuestions(values.dataset, sessionCorpus.datasetSha);
  const result = await compareHistory(questions, {
    baseline: resolve(values.baseline),
    candidate: values.candidate
      ? resolve(values.candidate)
      : fileURLToPath(new URL('../', import.meta.url)),
  });
  assert.equal(result.excluded, 30);
  assert.equal(result.n, 470);
  console.log(
    JSON.stringify({
      ...result,
      datasetSha256: sessionCorpus.datasetSha,
      runnerSha256: sha(readFileSync(new URL(import.meta.url))),
      importerSha256: sha(readFileSync(new URL('./bench-recall.mjs', import.meta.url))),
      utilsSha256: sha(readFileSync(new URL('./evidence-utils.mjs', import.meta.url))),
    }),
  );
}
