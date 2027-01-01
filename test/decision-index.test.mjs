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

test('a future page needs a predecessor in this project and source before it merits a scheduled search', async (t) => {
  const w = workspace(t, { extras: 1 });
  const earlier = w.page('Past warehouse address');
  const current = w.page('Current warehouse address');
  const draft = w.page('Delivery route');
  const next = w.page('Moonbeam');
  const { store, service } = w.start();
  await service.sync();
  const { store: writer } = w.start({ concurrent: true });
  writer.memory.supersede(earlier.id, current.id, instant(100));
  const when = instant(500);
  writer.db.prepare('UPDATE sources SET valid_from=? WHERE page_id=?').run(when, next.id);
  const read = lookup(store);
  const lexical = t.mock.method(store.retrieval, 'lexicalRows');
  function scheduled() {
    return lexical.mock.calls.filter((c) => c.arguments[2]?.scheduledAfter !== undefined).length;
  }
  const options = { query: 'Moonbeam', as_of_iso: instant(300) };
  const unrelated = await read(options);
  assert.deepEqual(unrelated.hits, []);
  assert.equal(unrelated.decision_checks, undefined);
  assert.equal(scheduled(), 0);

  // The same reader must notice a link committed by another process.
  // The missing source properties require confirmation, even with no
  // visible match for the scheduled name. Never expose the future text.
  writer.memory.supersede(draft.id, next.id, when);
  const pending = await read(options);
  assert.equal(scheduled(), 1);
  assert.equal(pending.decision_checks?.[0]?.action, 'confirm_before_use');
  assert.deepEqual(pending.hits, []);
  assert.ok(!JSON.stringify(pending).includes(next.id));
  assert.doesNotMatch(JSON.stringify(pending), /Moonbeam/);

  const move = writer.db.prepare('UPDATE sources SET scope=? WHERE page_id=?');
  move.run('billing', draft.id);
  assert.deepEqual(await read(options), unrelated);
  assert.equal(scheduled(), 1);
  move.run('', draft.id);
  const source = writer.db.prepare('UPDATE sources SET data_source_id=? WHERE page_id=?');
  source.run(w.ids[1], draft.id);
  assert.deepEqual(await read(options), unrelated);
  assert.equal(scheduled(), 1);
  source.run(w.ids[0], draft.id);
  const starts = writer.db.prepare('UPDATE sources SET valid_from=? WHERE page_id=?');
  starts.run(instant(301), draft.id);
  assert.deepEqual(await read(options), unrelated);
  assert.equal(scheduled(), 1);
  starts.run(instant(300), draft.id);
  assert.equal((await read(options)).decision_checks?.[0]?.action, 'confirm_before_use');
  assert.equal(scheduled(), 2);
  await read({ ...options, as_of_iso: when });
  assert.equal(scheduled(), 2);
});

test('only a bounded absence check can skip closed matches, including unlinked versions at the exact cutoff', async (t) => {
  const w = workspace(t);
  const pages = Array.from({ length: 33 }, (_, i) => w.page('Amber ' + i));
  const { store, service } = w.start();
  await service.sync();
  const { store: writer } = w.start({ concurrent: true });
  const prior = writer.db.prepare(
    "UPDATE sources SET epistemic_status='superseded',valid_until=? WHERE page_id=?",
  );
  const at = instant(300);
  for (const p of pages.slice(0, 32)) prior.run(instant(301), p.id);
  const lexical = t.mock.method(store.retrieval, 'lexicalRows');
  const searches = () => lexical.mock.calls.filter((c) => c.arguments[2]?.closedAt === at).length;
  const inspect = (scope = '') =>
    store.retrieval.withSnapshot(() => {
      const ids = new Set();
      const scores = store.retrieval.replacementScores(
        { query: 'Amber' },
        { scope, as_of_iso: at },
        0,
        ids,
      );
      assert.equal(scores.size, 0);
      return [...ids];
    });
  assert.deepEqual(inspect(), []);
  assert.equal(searches(), 0);
  prior.run(at, pages[31].id);
  assert.deepEqual(inspect(), [pages[31].id]);
  assert.equal(searches(), 1);
  prior.run(instant(301), pages[31].id);
  prior.run(instant(301), pages[32].id);
  assert.deepEqual(inspect(), []);
  assert.equal(searches(), 2);
  store.db.exec('ANALYZE');
  prior.run(at, pages[32].id);
  assert.deepEqual(inspect('elsewhere'), []);
  assert.equal(searches(), 2);
  assert.deepEqual(inspect(), [pages[32].id]);
  assert.equal(searches(), 3);
});

test('a late disputed link remains visible when the project crosses the lookup threshold', async (t) => {
  const w = workspace(t);
  const changes = Array.from({ length: 32 }, (_, i) => [
    w.page('Retired ' + i),
    w.page('Current ' + i),
  ]);
  const notes = Array.from({ length: 40 }, (_, i) => w.page('Unrelated ' + i));
  const old = w.page('Delivery route');
  const next = w.page('Moonbeam');
  const { store, service } = w.start();
  await service.sync();
  const when = instant(500);
  const start = store.db.prepare('UPDATE sources SET valid_from=? WHERE page_id=?');
  for (const page of notes) start.run(instant(400), page.id);
  for (const [a, b] of changes.slice(0, 31)) store.memory.supersede(a.id, b.id, instant(100));
  store.memory.supersede(old.id, next.id, when);
  const read = lookup(store);
  const options = { query: 'Moonbeam', as_of_iso: instant(300) };
  const expected = await read(options);
  assert.equal(expected.decision_checks?.[0]?.action, 'confirm_before_use');
  assert.deepEqual(expected.hits, []);
  const [a, b] = changes[31];
  store.memory.supersede(a.id, b.id, instant(100));
  assert.deepEqual(await read(options), expected);
  store.db.exec('ANALYZE');
  assert.deepEqual(await read(options), expected);
  // The last 32 future pages also allow a direct lookup from that side.
  for (const page of notes.slice(0, 9)) start.run(instant(200), page.id);
  assert.deepEqual(await read(options), expected);
  const lexical = t.mock.method(store.retrieval, 'lexicalRows');
  function scheduled() {
    return lexical.mock.calls.filter((c) => c.arguments[2]?.scheduledAfter !== undefined).length;
  }
  // Moving the prior into the future makes it the 33rd future page.
  // The fallback and the direct lookup must agree on this negative.
  start.run(instant(301), old.id);
  const missing = await read(options);
  assert.equal(missing.decision_checks, undefined);
  assert.equal(scheduled(), 1);
  start.run(instant(200), notes[9].id);
  assert.deepEqual(await read(options), missing);
  assert.equal(scheduled(), 1);
});
