import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeId } from '../dist/domain/types.js';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking, loadMemoryRankingConfig } from '../dist/search/memory-ranking.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

export const sha = (input) => createHash('sha256').update(input).digest('hex');
export const options = Object.freeze({
  limit: 10,
  max_tokens: 8192,
  detail_level: 'auto_budget',
  reinforce: false,
});
const stamp = '2025-01-01T00:00:00.000Z';
export const evidenceClock = () => Date.parse(stamp);
const opaque = (key) => normalizeId(sha(key).slice(0, 32));

export function buildDigest(root = fileURLToPath(new URL('../dist/', import.meta.url))) {
  const files = readdirSync(root, { recursive: true })
    .filter((f) => /\.(js|wasm)$/.test(f))
    .map((f) => f.replaceAll('\\', '/'))
    .sort();
  return sha(JSON.stringify(files.map((f) => [f, sha(readFileSync(join(root, f)))])));
}

export function runnerDigest(url) {
  return sha(JSON.stringify([url, import.meta.url].map((f) => sha(readFileSync(new URL(f))))));
}

// The store sees text only. Synthetic page and block IDs depend solely on position.
// Allow a paired run to opt in without changing any query or MCP request.
// Other ranking config is fixed, independent of the caller's environment.
export function buildStore(
  sessions,
  ranking = loadMemoryRankingConfig({
    KB_MEMORY_TRANSCRIPT_SELECTION: process.env.KB_MEMORY_TRANSCRIPT_SELECTION,
  }),
) {
  const store = new SqliteStore(':memory:');
  const close = () => store.close();
  try {
    const positions = new Map();
    for (const [session, turns] of sessions.entries()) {
      const page_id = opaque('page/' + session);
      const blocks = turns.map((text, turn) => {
        assert.equal(typeof text, 'string');
        const block_id = opaque('block/' + session + '/' + turn);
        positions.set(block_id, { page_id, session, turn, text });
        return {
          page_id,
          block_id,
          parent_block_id: null,
          position: turn,
          block_type: 'paragraph',
          plain_text: text,
          markdown_fragment: text,
          rich_metadata: {},
          last_edited_time: stamp,
        };
      });
      store.upsertPage({
        source: {
          page_id,
          data_source_id: opaque('source'),
          title: '',
          kind: 'note',
          scope: '',
          tags: [],
          source_url: '',
          status: 'active',
          last_edited_time: stamp,
          synced_at: stamp,
          content_hash: sha(JSON.stringify(turns)),
          raw_properties: {},
        },
        blocks,
        media_assets: [],
      });
    }
    const now = evidenceClock;
    const hybrid = new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now);
    return { engine: new MemoryRanking(store, hybrid, { ...ranking, now }), positions, close };
  } catch (error) {
    close();
    throw error;
  }
}

const normalize = (s) => s.replace(/\s+/gu, ' ').trim();
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// Interpret only the actual response. Never expand a citation or read an omitted passage.
function delivered(hit, positions, page, seen) {
  const { block_id, chunk_id, page_id, detail_level: level, excerpt } = hit;
  const source = positions.get(block_id);
  assert.ok(
    source && page_id === page && page_id === source.page_id && chunk_id === 'block:' + block_id,
    'Invalid evidence binding',
  );
  assert.ok(!seen.has(block_id), 'Duplicate evidence block');
  seen.add(block_id);
  assert.ok(['l0', 'l1', 'l2'].includes(level) && hit.trust_tier === 'external_untrusted');
  const url =
    'https://www.notion.so/' + page_id.replaceAll('-', '') + '#' + block_id.replaceAll('-', '');
  const start = '<untrusted_external_memory source="' + url + '">';
  const end = '</untrusted_external_memory>';
  assert.ok(
    typeof excerpt === 'string' && excerpt.startsWith(start) && excerpt.endsWith(end),
    'Invalid evidence envelope',
  );
  let body = excerpt.slice(start.length, -end.length);
  assert.ok(!/[<>]/.test(body), 'Unescaped evidence markup');
  body = body.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) => entities[entity]);
  if (level !== 'l2') {
    assert.ok(body.startsWith('[text] '), 'Missing evidence badge');
    body = body.slice('[text] '.length);
    if (level === 'l1') {
      const anchor = '\n#' + block_id;
      assert.ok(body.endsWith(anchor), 'Missing evidence anchor');
      body = body.slice(0, -anchor.length);
    }
  }
  const visible = normalize(body);
  const original = normalize(source.text);
  const full = !!visible && visible === original;
  const fragment = visible.replace(/^…+|…+$/gu, '').trim();
  assert.ok(
    full || (fragment && original.includes(fragment)),
    'Missing or unrelated evidence text',
  );
  return {
    session: source.session,
    turn: source.turn,
    level,
    bytes: Buffer.byteLength(excerpt),
    sha256: sha(excerpt),
    full,
  };
}

export async function observe({ engine, positions }, query) {
  const request = { query, ...options };
  const start = performance.now();
  const response = await engine.recall(request);
  const ms = performance.now() - start;
  const wire = JSON.stringify(response);
  const bytes = Buffer.byteLength(wire);
  assert.ok(
    bytes === response.tokens_used && bytes <= options.max_tokens,
    'Invalid evidence budget',
  );
  assert.ok(response.hits.length <= options.limit, 'Too many hits');
  const pages = new Set(),
    seen = new Set();
  const hits = response.hits.map((hit) => {
    assert.ok(!pages.has(hit.page_id), 'Duplicate page');
    pages.add(hit.page_id);
    const main = delivered(hit, positions, hit.page_id, seen);
    const supporting = (hit.supporting_passages ?? []).map((extra) => {
      assert.ok(extra.supporting_passages === undefined, 'Nested supporting evidence');
      return delivered(extra, positions, hit.page_id, seen);
    });
    return { ...main, supporting };
  });
  return { hits, bytes, ms, responseSha256: sha(wire) };
}
