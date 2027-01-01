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
    {
      editor = 'person',
      verifiedEdition = true,
      targets = [next],
      from = '2022-01-01',
      rangeEnd,
      withdrawn = false,
      scope = 'catalog',
    } = {},
  ) {
    const predecessor = id !== next;
    const properties = {
      Name: { type: 'title', title: [{ plain_text: predecessor ? 'Prior' : 'Current' }] },
      Scope: { type: 'select', select: { name: scope } },
      Status: {
        type: 'select',
        select: { name: withdrawn ? 'archived' : predecessor ? 'superseded' : 'fact' },
      },
      'Valid From': date(predecessor ? from : at),
      'Valid Until': date(predecessor ? at : null),
      'Superseded By': {
        type: 'relation',
        relation: predecessor ? targets.map((id) => ({ id })) : [],
      },
    };
    if (rangeEnd) properties['Valid From'].date.end = rangeEnd;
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

test('the prior-window hint requires matching explicit dates and an unedited visible edition', (t) => {
  const { store } = pair(t);
  const describe = (at = earlier) => store.disclosure.decisionWindow.describe(old, at);
  assert.equal(describe().within_prior_window, true);
  assert.equal(describe(initial).within_prior_window, undefined);
  assert.equal(describe('2021-12-31T23:59:59.999Z').within_prior_window, undefined);
  const beforeEdit = describe('2024-03-01T00:00:00.000Z');
  assert.equal(beforeEdit.edited_after_as_of, true);
  assert.equal(beforeEdit.within_prior_window, undefined);
  const { raw_properties_json } = store.db
    .prepare('SELECT raw_properties_json FROM sources WHERE page_id=?')
    .get(old);
  const write = store.db.prepare('UPDATE sources SET raw_properties_json=? WHERE page_id=?');
  const changed = (fields) => JSON.stringify({ ...JSON.parse(raw_properties_json), ...fields });
  for (const raw of [
    '{',
    changed({ 'Valid From': date(null) }),
    changed({ 'Valid From': date('2028-01-01') }),
    changed({ 'Valid Until': date('2029-03-01') }),
    changed({ Status: { type: 'select', select: { name: 'fact' } } }),
  ]) {
    assert.equal(write.run(raw, old).changes, 1);
    assert.equal(describe().within_prior_window, undefined);
  }
  write.run(raw_properties_json, old);
  assert.equal(describe().within_prior_window, true);
});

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

test('withdrawing the last predecessor releases the edited start in either sync order', (t) => {
  for (const date of [earlier, '2032-01-01T00:00:00.000Z']) {
    for (const first of [old, next]) {
      const { store, sync, check } = pair(t);
      if (first === next) {
        sync(next, date);
        check(initial);
      }
      assert.equal(store.markArchived(old, source), 1);
      if (first === old) sync(next, date);
      assert.equal(store.memory.get(next).valid_from, date);
      assert.equal(store.markArchived(old, source), 0);
      const saved = store.db
        .prepare('SELECT status, valid_until, superseded_by_page_id FROM sources WHERE page_id=?')
        .get(old);
      assert.deepEqual(
        { ...saved },
        { status: 'archived', valid_until: initial, superseded_by_page_id: next },
      );
      assert.ok(
        store.db
          .prepare(
            "SELECT 1 FROM knowledge_edges WHERE from_page_id=? AND to_page_id=? AND edge_type='supersedes'",
          )
          .get(next, old),
      );
    }
  }
});

test('withdrawing one of two predecessors cannot settle a disputed cutover', (t) => {
  const { store, sync, check } = pair(t);
  const sibling = randomUUID();
  sync(sibling, initial);
  sync(next, earlier);
  store.markArchived(sibling);
  check(initial);
  store.markArchived(old);
  assert.equal(store.memory.get(next).valid_from, earlier);
});

test('withdrawing a predecessor needs a dated edition, a matching project and no uncertain writes', (t) => {
  for (const problem of [
    'unverified',
    'corrupt',
    'changed',
    'project',
    'source',
    'edge',
    'interval',
    'pending',
  ]) {
    const { store, sync, check } = pair(t);
    sync(next, earlier, { verifiedEdition: problem !== 'unverified' });
    check(initial);
    const write = (fragment, value) =>
      store.db.prepare('UPDATE sources SET ' + fragment + '=? WHERE page_id=?').run(value, next);
    if (problem === 'corrupt') write('raw_properties_json', '{');
    if (problem === 'changed') write('content_hash', 'new-edition');
    if (problem === 'project')
      store.db.prepare("UPDATE sources SET scope='elsewhere' WHERE page_id=?").run(old);
    if (problem === 'source') {
      const other = randomUUID();
      store.db
        .prepare("INSERT INTO data_sources(data_source_id,role) VALUES(?,'sources')")
        .run(other);
      write('data_source_id', other);
    }
    if (problem === 'edge')
      store.db
        .prepare("DELETE FROM knowledge_edges WHERE edge_type='supersedes' AND to_page_id=?")
        .run(old);
    if (problem === 'interval') write('valid_until', '2026-01-01T00:00:00.000Z');
    if (problem === 'pending')
      store.memoryOperations.reserve(
        randomUUID(),
        'pending',
        source,
        'SUPERSEDE',
        old,
        { scope: 'catalog' },
        () => {},
      );
    assert.equal(store.markArchived(old), 1);
    assert.equal(
      store.db.prepare('SELECT valid_from FROM sources WHERE page_id=?').get(next).valid_from,
      initial,
      problem,
    );
  }
});

test('withdrawing multiple predecessors depends on the held boundary, not retirement order', (t) => {
  for (const pending of [false, 'unmatched', 'matched']) {
    for (const first of [true, false]) {
      const { store, sync, check } = pair(t);
      const sibling = randomUUID();
      sync(sibling, pending ? initial : '2032-01-01');
      sync(next, earlier);
      if (pending === 'matched') sync(sibling, earlier);
      check(initial);
      const op = randomUUID();
      const read = () => store.memoryOperations.read(op, 'pending', source);
      if (pending)
        store.memoryOperations.reserve(
          op,
          'pending',
          source,
          'SUPERSEDE',
          old,
          { scope: 'catalog' },
          () => {},
        );
      const receipt = read();
      for (const id of first ? [old, sibling] : [sibling, old]) {
        store.markArchived(id);
        if (pending) assert.equal(store.memory.get(next).valid_from, initial);
      }
      assert.equal(store.memory.get(next).valid_from, pending ? initial : earlier);
      assert.deepEqual(read(), receipt);
    }
  }
});

test('withdrawing a sibling rechecks the only remaining confirmed pair', (t) => {
  const { store, sync, check } = pair(t);
  const sibling = randomUUID();
  sync(sibling, initial);
  sync(next, earlier);
  sync(old, earlier);
  check(initial);
  store.markArchived(sibling);
  check(earlier);
});

test('withdrawing the first page can unblock the middle page and the following cutover', (t) => {
  const { store, sync } = pair(t);
  const first = randomUUID();
  sync(first, '2022-01-01', { from: '2019-01-01', targets: [old] });
  sync(next, '2021-01-01');
  sync(old, '2021-01-01', { from: '2020-01-01' });
  store.markArchived(first);
  assert.equal(store.memory.get(old).valid_from, '2020-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_until, '2021-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(next).valid_from, '2021-01-01T00:00:00.000Z');
});

test('withdrawing before a delayed middle page gets a valid end cannot invert that page', (t) => {
  const { store, sync } = pair(t);
  const first = randomUUID();
  sync(first, '2022-01-01', { from: '2019-01-01', targets: [old] });
  sync(old, '2032-01-01', { from: '2031-01-01' });
  store.markArchived(first);
  assert.equal(store.memory.get(old).valid_from, '2022-01-01T00:00:00.000Z');
  sync(next, '2032-01-01');
  assert.equal(store.memory.get(old).valid_from, '2031-01-01T00:00:00.000Z');
  assert.equal(store.memory.get(old).valid_until, '2032-01-01T00:00:00.000Z');
});

test('withdrawing cannot use the start of a range or round an ambiguous instant', (t) => {
  for (const [at, options] of [
    [earlier, { rangeEnd: '2029-01-01' }],
    ['2027-01-01T00:00:00.0009Z', {}],
    ['2027-01-01T24:00:00.000Z', {}],
  ]) {
    for (const archiveFirst of [false, true]) {
      const { store, sync } = pair(t);
      if (archiveFirst) store.markArchived(old);
      sync(next, at, options);
      if (!archiveFirst) store.markArchived(old);
      assert.equal(store.memory.get(next).valid_from, initial, at);
      sync(next, at, options);
      assert.equal(store.memory.get(next).valid_from, initial, at);
    }
  }
});

test('withdrawing and rereading an unverified change can narrow but never advance a held start', (t) => {
  const later = '2033-01-01T00:00:00.000Z';
  for (const at of [earlier, later]) {
    for (const archiveFirst of [false, true]) {
      const { store, sync, check } = pair(t);
      if (archiveFirst) store.markArchived(old);
      sync(next, at, { verifiedEdition: false });
      if (!archiveFirst) {
        check(initial);
        store.markArchived(old);
      }
      assert.equal(store.memory.get(next).valid_from, at === earlier ? initial : later);
      sync(next, at, { verifiedEdition: false });
      assert.equal(store.memory.get(next).valid_from, at === earlier ? initial : later);
      sync(next, at);
      assert.equal(store.memory.get(next).valid_from, at);
    }
  }
});

test('withdrawing both sides in one sweep retains both tombstones in either order', (t) => {
  for (const reversed of [false, true]) {
    const { store, sync } = pair(t);
    sync(next, earlier);
    const inventory = [...store.activeInventory(source)];
    const ordered = new Map(reversed ? inventory.reverse() : inventory);
    const count = store.finishSync(source, {}, new Set(), ordered);
    assert.equal(count, 2);
    assert.equal(store.memory.get(next), null);
    assert.equal(store.memory.get(old), null);
  }
});

test('withdrawing by a page status has the same effect as a fenced tombstone', (t) => {
  const { store, sync } = pair(t);
  const stale = store.pageRevision(old);
  sync(next, earlier);
  sync(old, initial);
  assert.equal(store.commitSyncRead(old, stale, null).applied, false);
  assert.equal(store.memory.get(next).valid_from, initial);
  sync(old, initial, { withdrawn: true });
  assert.equal(store.memory.get(next).valid_from, earlier);
});

test('a withdrawn boundary survives a second edit, missing date, restore and pending writes', (t) => {
  const later = '2033-01-01T00:00:00.000Z';
  for (const action of ['edit', 'clear', 'restore', 'status', 'pending']) {
    const { store, sync } = pair(t);
    store.markArchived(old);
    const op = randomUUID();
    if (action === 'pending')
      store.memoryOperations.reserve(
        op,
        'op',
        source,
        'SUPERSEDE',
        old,
        { scope: 'catalog' },
        () => {},
      );
    const receipt = store.memoryOperations.read(op, 'op', source);
    sync(next, later, { verifiedEdition: false });
    assert.equal(store.memory.get(next).valid_from, later);
    if (action === 'restore') store.markArchived(next);
    if (action === 'status') sync(next, earlier, { withdrawn: true, verifiedEdition: false });
    sync(next, action === 'clear' ? null : earlier, { verifiedEdition: action === 'pending' });
    assert.equal(store.memory.get(next).valid_from, later, action);
    assert.deepEqual(store.memoryOperations.read(op, 'op', source), receipt);
    if (action !== 'pending') {
      sync(next, earlier);
      assert.equal(store.memory.get(next).valid_from, earlier);
    }
  }
});

test('a restored page in another project does not inherit the withdrawn project boundary', (t) => {
  const { store, sync } = pair(t);
  store.markArchived(old);
  store.markArchived(next);
  sync(next, earlier, { verifiedEdition: false, scope: 'billing' });
  assert.equal(store.memory.get(next).scope, 'billing');
  assert.equal(store.memory.get(next).valid_from, earlier);
});

test('restoring a predecessor cannot reopen a postponed successor without verification', (t) => {
  const later = '2033-01-01T00:00:00.000Z';
  for (const kind of ['unverified', 'pending', 'verified']) {
    const { store, sync } = pair(t);
    store.markArchived(old);
    sync(next, later, { verifiedEdition: false });
    sync(old, initial);
    const op = randomUUID();
    if (kind === 'pending')
      store.memoryOperations.reserve(
        op,
        'op',
        source,
        'SUPERSEDE',
        old,
        { scope: 'catalog' },
        () => {},
      );
    const before = store.memoryOperations.read(op, 'op', source);
    sync(next, earlier, { verifiedEdition: kind !== 'unverified' });
    assert.equal(store.memory.get(next).valid_from, later, kind);
    store.markArchived(old);
    assert.equal(store.memory.get(next).valid_from, kind === 'verified' ? earlier : later, kind);
    assert.deepEqual(store.memoryOperations.read(op, 'op', source), before);
  }
});

test('an adjacent cutover unblocks a second change after the first predecessor disappeared', (t) => {
  for (const reverse of [false, true]) {
    const { store, sync } = pair(t);
    const first = randomUUID();
    sync(first, '2022-01-01', { from: '2019-01-01', targets: [old] });
    store.markArchived(first);
    sync(old, initial, { from: '2023-01-01' });
    assert.equal(store.memory.get(old).valid_from, '2023-01-01T00:00:00.000Z');
    const middle = () => sync(old, '2032-01-01', { from: '2031-01-01' });
    const last = () => sync(next, '2032-01-01');
    for (const step of reverse ? [last, middle] : [middle, last]) {
      step();
      const row = store.memory.get(old);
      assert.ok(row.valid_from <= row.valid_until);
    }
    assert.equal(store.memory.get(old).valid_from, '2031-01-01T00:00:00.000Z');
    assert.equal(store.memory.get(old).valid_until, '2032-01-01T00:00:00.000Z');
    assert.equal(store.memory.get(next).valid_from, '2032-01-01T00:00:00.000Z');
  }
});

test('withdrawing alone cannot override a later local correction to the successor', (t) => {
  for (const duplicate of [false, true]) {
    const { store, sync } = pair(t);
    const later = '2033-01-01T00:00:00.000Z';
    const sibling = randomUUID();
    if (duplicate) sync(sibling, later);
    store.memory.patch(next, { valid_from: later });
    store.markArchived(old);
    if (duplicate) store.markArchived(sibling);
    assert.equal(store.memory.get(next).valid_from, later);
  }
});

test('restoring the first page cannot invert the middle interval in any edit order', (t) => {
  for (const order of ['abc', 'acb', 'bac', 'bca', 'cab', 'cba']) {
    const { store, sync } = pair(t);
    const first = randomUUID();
    const link = { from: '2019-01-01', targets: [old] };
    sync(first, '2022-01-01', link);
    store.markArchived(first);
    sync(old, initial, { from: '2023-01-01' });
    sync(first, '2022-01-01', link);
    const revise = {
      a: () => sync(first, '2031-01-01', link),
      b: () => sync(old, '2032-01-01', { from: '2031-01-01' }),
      c: () => sync(next, '2032-01-01'),
    };
    for (const edit of order) {
      revise[edit]();
      const middle = store.memory.get(old);
      assert.ok(middle.valid_from <= middle.valid_until, order + '/' + edit);
    }
    assert.equal(store.memory.get(first).valid_until, '2031-01-01T00:00:00.000Z', order);
    assert.equal(store.memory.get(old).valid_from, '2031-01-01T00:00:00.000Z', order);
    assert.equal(store.memory.get(old).valid_until, '2032-01-01T00:00:00.000Z', order);
    assert.equal(store.memory.get(next).valid_from, '2032-01-01T00:00:00.000Z', order);
  }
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

test('pre-upgrade holds can restrict a date immediately but need a reread to advance', (t) => {
  const later = '2033-01-01T00:00:00.000Z';
  for (const date of [earlier, later]) {
    const { store, sync } = pair(t);
    const page = sync(next, date);
    store.db.exec("DELETE FROM sync_state WHERE key GLOB 'decision_held:*'");
    store.markArchived(old);
    assert.equal(store.memory.get(next).valid_from, date === later ? later : initial);
    store.upsertPage(page);
    assert.equal(store.memory.get(next).valid_from, date);
  }
});
