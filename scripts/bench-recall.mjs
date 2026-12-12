import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const sha = (input) => createHash('sha256').update(input).digest('hex');
const datasetSha = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const stamp = '2025-01-01T00:00:00.000Z';
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const options = { limit: 10, reinforce: false, detail_level: 'l1' };

// The engine receives neither the answer-bearing IDs nor annotations on individual turns.
// All sessions are equally old. This is a static retrieval task, not chronological replay.
function snapshot(text, index) {
  const page_id = id(index * 2 + 1);
  return {
    source: {
      page_id,
      data_source_id: id(0),
      title: '',
      kind: 'note',
      scope: '',
      tags: [],
      source_url: '',
      status: 'active',
      last_edited_time: stamp,
      synced_at: stamp,
      content_hash: sha(text),
      raw_properties: {},
    },
    blocks: [
      {
        page_id,
        block_id: id(index * 2 + 2),
        parent_block_id: null,
        position: 0,
        block_type: 'paragraph',
        plain_text: text,
        markdown_fragment: text,
        rich_metadata: {},
        last_edited_time: stamp,
      },
    ],
    media_assets: [],
  };
}

async function retrieve({ sessions, query }) {
  const store = new SqliteStore(':memory:');
  try {
    const now = () => Date.parse(stamp);
    const hybrid = new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now);
    const engine = new MemoryRanking(store, hybrid, { now });
    const positions = new Map();
    for (const [i, text] of sessions.entries()) {
      const page = snapshot(text, i);
      store.upsertPage(page);
      positions.set(page.source.page_id, i);
    }
    const start = performance.now();
    const { hits } = await engine.recall({ query, ...options });
    return { retrieved: hits.map((h) => positions.get(h.page_id)), ms: performance.now() - start };
  } finally {
    store.close();
  }
}

export async function evaluate(row, run = retrieve) {
  const ids = row.haystack_session_ids;
  assert.equal(ids.length, row.haystack_sessions.length);
  const expected = row.answer_session_ids.map((key) => {
    const index = ids.indexOf(key);
    assert.ok(index >= 0 && ids.lastIndexOf(key) === index, 'Missing or ambiguous evidence');
    return index;
  });
  assert.ok(expected.length && new Set(expected).size === expected.length);
  const input = {
    sessions: row.haystack_sessions.map((turns) => turns.map((t) => t.content).join('\n')),
    query: row.question,
  };
  const { retrieved, ms } = await run(input);
  assert.ok(retrieved.length <= options.limit && new Set(retrieved).size === retrieved.length);
  assert.ok(retrieved.every((i) => Number.isInteger(i) && i >= 0 && i < ids.length));
  const all = (k) => expected.every((i) => retrieved.slice(0, k).includes(i));
  return {
    id: row.question_id,
    type: row.question_type,
    inputSha256: sha(JSON.stringify(input)),
    sessions: ids.length,
    retrieved,
    expected,
    ms,
    hit1: expected.includes(retrieved[0]),
    all5: all(5),
    all10: all(10),
  };
}

function buildDigest() {
  const root = new URL('../dist/', import.meta.url);
  const files = readdirSync(root, { recursive: true })
    .filter((f) => /\.(js|wasm)$/.test(f))
    .sort();
  return sha(JSON.stringify(files.map((f) => [f, sha(readFileSync(new URL(f, root)))])));
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error('Pass the path to longmemeval_s_cleaned.json (see docs/RECALL.md)');
  const data = readFileSync(file);
  assert.equal(sha(data), datasetSha, 'Use the pinned LongMemEval_S cleaned dataset');
  const rows = JSON.parse(data.toString('utf8'));
  const engineSha256 = buildDigest();
  const results = [];
  for (const row of rows) {
    if (row.question_id.endsWith('_abs')) continue;
    results.push(await evaluate(row));
    if (results.length % 50 === 0) console.error('Evaluated', results.length);
  }
  assert.equal(new Set(results.map((r) => r.id)).size, 470);
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const summary = {
    total: rows.length,
    skippedAbstentions: rows.length - results.length,
    scored: results.length,
    sessions: results.reduce((n, r) => n + r.sessions, 0),
    hit1: results.filter((r) => r.hit1).length,
    all5: results.filter((r) => r.all5).length,
    all10: results.filter((r) => r.all10).length,
    p50ms: times[Math.ceil(times.length * 0.5) - 1],
    p95ms: times[Math.ceil(times.length * 0.95) - 1],
  };
  console.log(
    JSON.stringify({
      protocol: 'longmemeval-s-session-all-turns-v1',
      datasetSha256: datasetSha,
      engineSha256,
      runnerSha256: sha(readFileSync(new URL(import.meta.url))),
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      options,
      summary,
      results,
    }),
  );
}
