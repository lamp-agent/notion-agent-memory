import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { instant, workspace } from './sync-notion-fixture.mjs';

const query = 'Saffron telescope calibration';

async function fixture(t, provider = {}) {
  const w = workspace(t);
  const old = w.page(query);
  const middle = w.page('Revision Bravo');
  const current = w.page('Meridian procedure');
  const distractor = w.page('Monthly calibration');
  const { store, service } = w.start();
  await service.sync();
  store.memory.supersede(old.id, middle.id, instant(100));
  store.memory.supersede(middle.id, current.id, instant(200));
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null, ...provider }),
    { now: () => Date.parse(instant(300)) },
  );
  const recall = (options = {}) => rank.recall({ query, reinforce: false, ...options });
  return { store, old, middle, current, distractor, recall };
}

test('an obsolete name beats incidental matches without exposing the predecessor to the reranker', async (t) => {
  const documents = [];
  const { old, middle, current, distractor, recall } = await fixture(t, {
    rerankModel: 'fixture',
    async rerank(_query, docs) {
      documents.push(...docs);
      return docs.map((_, index) => ({ index, score: 1 }));
    },
  });
  const result = await recall({ limit: 1 });
  assert.equal(documents.length, 1);
  assert.match(documents[0], /Monthly calibration/);
  assert.deepEqual(
    result.hits.map((h) => [h.page_id, h.matched_via]),
    [[current.id, 'supersedes']],
  );
  for (const page of [old, middle]) assert.ok(!JSON.stringify(result).includes(page.id));
  assert.deepEqual(result.lineage, []);
  const exact = await recall({ query: 'calibration' });
  assert.deepEqual(
    exact.hits.map((h) => h.page_id),
    [distractor.id],
  );
});

test('a replacement respects the cutover instant and cannot traverse a hidden intermediary', async (t) => {
  const { store, old, middle, current, distractor, recall } = await fixture(t);
  for (const [at, expected] of [
    [99, old],
    [100, middle],
    [200, current],
  ]) {
    const result = await recall({ as_of_iso: instant(at), limit: 1 });
    assert.equal(result.hits[0].page_id, expected.id);
    if (at < 200) assert.ok(!JSON.stringify(result).includes(current.id));
  }
  store.memory.patch(middle.id, { memory_tier: 'procedural' });
  const filtered = await recall({ tiers: ['semantic'] });
  assert.deepEqual(
    filtered.hits.map((h) => h.page_id),
    [distractor.id],
  );
  assert.equal(filtered.hits[0].relevance, 1);
});

test('dense-only candidates do not disable a local replacement lookup', async (t) => {
  const { store, current, distractor, recall } = await fixture(t, {
    embeddingModel: 'fixture',
    embeddingDimensions: 2,
    embeddingProfile: 'local',
    async embed() {
      return [[1, 0]];
    },
  });
  store.vectors.activate('fixture', 2, 'local');
  const chunks = store.vectors.pending(distractor.id, 'fixture', 2);
  store.vectors.save(
    'fixture',
    chunks,
    chunks.map(() => [0, 1]),
    2,
  );
  const result = await recall({ query: 'Saffron' });
  assert.deepEqual(
    result.hits.map((h) => h.page_id),
    [current.id, distractor.id],
  );
  assert.equal(result.hits[1].retrieval.mode, 'hybrid');
});

test('a shared ticket number alone does not suppress an exact old identifier', async (t) => {
  const w = workspace(t);
  const old = w.page('DB-42 catalog');
  const current = w.page('Meridian procedure');
  w.page('Ticket 42');
  const { store, service } = w.start();
  await service.sync();
  store.memory.supersede(old.id, current.id, instant(100));
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { now: () => Date.parse(instant(200)) },
  );
  const read = () => rank.recall({ query: 'DB-42', limit: 1, reinforce: false });
  assert.equal((await read()).hits[0].page_id, current.id);
  const direct = w.page('DB-42');
  await service.sync({ page_id: direct.id });
  assert.equal((await read()).hits[0].page_id, direct.id);
});
