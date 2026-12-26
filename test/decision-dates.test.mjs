import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mapPage, validateSchema } from '../dist/notion/block-mapper.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const source = randomUUID(),
  old = randomUUID(),
  next = randomUUID();
const initial = '2030-01-01T00:00:00.000Z';
const earlier = '2027-01-01T00:00:00.000Z';
const date = (start) => ({ type: 'date', date: start ? { start } : null });

function pair(t) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.bind(source);
  let tick = 0;
  function sync(
    id,
    at,
    { editor = 'person', verifiedEdition = true, targets = [next], from = '2022-01-01' } = {},
  ) {
    const predecessor = id !== next;
    const properties = {
      Name: { type: 'title', title: [{ plain_text: predecessor ? 'Prior' : 'Current' }] },
      Scope: { type: 'select', select: { name: 'catalog' } },
      Status: { type: 'select', select: { name: predecessor ? 'superseded' : 'fact' } },
      'Valid From': date(predecessor ? from : at),
      'Valid Until': date(predecessor ? at : null),
      'Superseded By': {
        type: 'relation',
        relation: predecessor ? targets.map((id) => ({ id })) : [],
      },
    };
    const last_edited_time = new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString();
    const page = mapPage(
      { id, properties, last_edited_time },
      source,
      validateSchema({ properties }),
      [],
      [],
    );
    page.authorship = { creator: 'person', editor, verifiedEdition };
    store.upsertPage(page);
    return page;
  }
  function check(at) {
    const prior = store.memory.get(old);
    assert.equal(prior.valid_until, at);
    assert.equal(store.memory.get(next).valid_from, at);
    assert.equal(prior.superseded_by_page_id, next);
    assert.deepEqual(
      store.graph
        .neighbors(old)
        .edges.filter((e) => e.edge_type === 'supersedes')
        .map((e) => [e.from_page_id, e.to_page_id]),
      [[next, old]],
    );
  }
  sync(old, initial);
  sync(next, initial);
  check(initial);
  return { store, sync, check };
}

test('a verified date on only one side cannot move a confirmed cutover', (t) => {
  for (const [first, second] of [
    [old, next],
    [next, old],
  ]) {
    for (const invalid of [{ editor: 'bot', verifiedEdition: false }, { verifiedEdition: false }]) {
      const { sync, check } = pair(t);
      sync(first, earlier, invalid);
      sync(second, earlier);
      check(initial);
    }
  }
});

test('an invalid interval or a changed, missing or ambiguous link preserves the confirmed pair', (t) => {
  for (const [at, targets] of [
    ['2021-01-01', [next]],
    [earlier, []],
    [earlier, [randomUUID()]],
    [earlier, [next, randomUUID()]],
  ]) {
    const { sync, check } = pair(t);
    sync(next, at);
    check(initial);
    sync(old, at, { targets });
    check(initial);
  }
});

test('pending and disputed supersessions keep their dates and receipts during a paired edit', (t) => {
  const { store, sync, check } = pair(t);
  const op = randomUUID();
  const { create_id, update_id } = store.memoryOperations.reserve(
    op,
    'change',
    source,
    'SUPERSEDE',
    old,
    { scope: 'catalog' },
    () => {},
  );
  store.claimOperation(create_id, 'new', 'create', null);
  store.settleOperation(create_id, 'completed', { page_id: next }, next);
  store.claimOperation(update_id, 'old', 'update', old);
  function receipts() {
    return [
      store.memoryOperations.read(op, 'change', source),
      store.claimOperation(create_id, 'new', 'create', null).operation,
      store.claimOperation(update_id, 'old', 'update', old).operation,
    ];
  }
  for (const state of ['pending', 'review']) {
    const before = receipts();
    assert.equal(before[0].state, state);
    sync(old, earlier);
    sync(next, earlier);
    check(initial);
    assert.deepEqual(receipts(), before);
    if (state === 'pending') {
      store.settleOperation(update_id, 'completed', { page_id: old }, old);
      assert.ok(store.memoryOperations.review(op, { review: true }));
    }
  }
});

test('a partial edit across two cutovers cannot invert the middle decision', (t) => {
  const { store, sync } = pair(t);
  const first = randomUUID();
  const start = '2022-01-01T00:00:00.000Z';
  sync(first, start, { from: '2019-01-01', targets: [old] });

  // The middle page proposes an earlier interval, but the first page still
  // covers 2021. Check both boundaries against the retained start in 2022.
  sync(next, '2021-01-01');
  sync(old, '2021-01-01', { from: '2020-01-01' });
  assert.equal(store.memory.get(first).valid_until, start);
  assert.equal(store.memory.get(old).valid_from, start);
  assert.equal(store.memory.get(old).valid_until, initial);
  assert.equal(store.memory.get(next).valid_from, initial);

  // The final edit unblocks both boundaries without rereading the other pages.
  sync(first, '2020-01-01', { from: '2019-01-01', targets: [old] });
  assert.equal(store.memory.get(first).valid_until, '2020-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_from, '2020-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_until, '2021-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(next).valid_from, '2021-01-01T00:00:00.000Z');
});

test('delaying a chain beyond the old end moves the end before the start', (t) => {
  const { store, sync } = pair(t);
  const first = randomUUID();
  const firstPage = { from: '2019-01-01', targets: [old] };
  sync(first, '2022-01-01', firstPage);
  sync(first, '2031-01-01', firstPage);
  sync(old, '2032-01-01', { from: '2031-01-01' });
  assert.equal(store.memory.get(old).valid_from, '2022-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_until, initial);
  sync(next, '2032-01-01T08:00:00+08:00');
  assert.equal(store.memory.get(first).valid_until, '2031-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_from, '2031-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_until, '2032-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(next).valid_from, '2032-01-01T00:00:00.000Z');
  assert.equal(store.cacheHealth().decision_history.conflicting, 0);
});

test('a newer unverified edit invalidates the previous confirmation', (t) => {
  const { store, sync, check } = pair(t);
  const page = sync(old, earlier);
  store.upsertPage({
    ...page,
    authorship: { creator: 'person', editor: 'bot', verifiedEdition: false },
  });
  sync(next, earlier);
  check(initial);
  assert.equal(store.cacheHealth().decision_history.conflicting, 1);
  sync(old, earlier);
  check(earlier);
});

test('two active predecessors prevent a date change on their shared successor', (t) => {
  const { sync, check } = pair(t);
  sync(randomUUID(), initial);
  sync(next, earlier);
  sync(old, earlier);
  check(initial);
});

test('an archived predecessor does not interfere with the active pair', (t) => {
  const { store, sync, check } = pair(t);
  const archived = randomUUID();
  sync(archived, initial);
  store.markArchived(archived);
  sync(next, earlier);
  check(initial);
  sync(old, earlier);
  check(earlier);
});

test('rereading both unchanged editions repairs a pre-upgrade date conflict', (t) => {
  for (const order of [
    [old, next],
    [next, old],
  ]) {
    const { store, sync, check } = pair(t);
    const pages = order.map((id) => sync(id, earlier));
    // Older caches adopted the successor's start but retained the predecessor's
    // original end, with no record of which editions a person edited.
    store.db.prepare('UPDATE sources SET valid_until=? WHERE page_id=?').run(initial, old);
    store.db.exec("DELETE FROM sync_state WHERE key GLOB 'decision_edition:*'");
    assert.equal(store.cacheHealth().decision_history.conflicting, 1);
    for (const page of pages) store.upsertPage(page);
    check(earlier);
    assert.equal(store.cacheHealth().decision_history.conflicting, 0);
  }
});
