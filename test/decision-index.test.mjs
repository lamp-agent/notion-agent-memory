import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { instant, workspace } from './sync-notion-fixture.mjs';

const query = 'Sapphire shipping checklist';

function lookup(store) {
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
    { now: () => Date.parse(instant(300)) },
  );
  return (overrides = {}) =>
    rank.recall({ query, scope: '', decision_context: true, reinforce: false, ...overrides });
}

test('skip an empty history search, but notice an unlinked predecessor committed by another writer', async (t) => {
  const w = workspace(t);
  const page = w.page(query);
  const other = w.page('Billing terms');
  const { store, service } = w.start();
  await service.sync();
  const { store: writer } = w.start({ concurrent: true });
  // Cold indexes can see a prior version before its target becomes available.
  const change = writer.db.prepare(
    "UPDATE sources SET scope=?,epistemic_status='superseded',valid_until=? WHERE page_id=?",
  );
  change.run('billing', instant(200), other.id);
  const calls = t.mock.method(store.retrieval, 'replacementScores');
  const checked = t.mock.method(store.disclosure.decisionWindow, 'review');
  const read = lookup(store);
  const first = await read();
  assert.equal(first.hits[0].page_id, page.id);
  assert.ok(first.hits[0].decision && first.hits[0].expand.expected_version);
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(checked.mock.callCount(), 0);
  assert.ok(store.disclosure.decisionWindow.hasPrior('billing'));
  change.run('', instant(200), page.id);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_edges WHERE edge_type='supersedes'").get()
      .n,
    0,
  );
  const next = await read();
  assert.equal(next.hits.length, 0);
  assert.ok(next.decision_checks?.some((c) => c.action === 'confirm_before_use'));
  assert.equal(next.decision_checks[0].scope, '');
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(checked.mock.callCount(), 1);
  writer.db.prepare("UPDATE sources SET status='archived' WHERE page_id=?").run(page.id);
  const after = await read();
  assert.equal(after.hits.length, 0);
  assert.equal(after.decision_checks, undefined);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(checked.mock.callCount(), 1);
  await read({ scope: undefined, all_scopes: true });
  assert.equal(calls.mock.callCount(), 2);
});

test('opening an older cache derives the scope index once and preserves the data format', async (t) => {
  const w = workspace(t);
  const page = w.page(query);
  const { store, service } = w.start();
  await service.sync();
  store.db
    .prepare("UPDATE sources SET epistemic_status='superseded',valid_until=? WHERE page_id=?")
    .run(instant(200), page.id);
  store.db.exec('DROP INDEX memory_superseded_scope');
  const version = (db) => db.prepare('PRAGMA user_version').get().user_version;
  const schema = (db) => db.prepare('PRAGMA schema_version').get().schema_version;
  const format = version(store.db);
  const before = schema(store.db);
  const { store: upgraded } = w.start();
  assert.equal(version(upgraded.db), format);
  const rebuilt = schema(upgraded.db);
  assert.equal(rebuilt, before + 1);
  assert.equal(upgraded.disclosure.decisionWindow.hasPrior(''), true);
  const check = await lookup(upgraded)();
  assert.ok(check.decision_checks?.length);
  const { store: again } = w.start();
  assert.equal(version(again.db), format);
  assert.equal(schema(again.db), rebuilt);
  assert.deepEqual(await lookup(again)(), check);
  assert.equal(again.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
