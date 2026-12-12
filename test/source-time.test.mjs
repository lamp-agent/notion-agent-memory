import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { readMemoryProperties } from '../dist/notion/memory-properties.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const native = (start) => ({ type: 'date', date: { start } });
const leap = '2024-02-29';

function fixture(t) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.bind(id(90), [id(91)]);
  function add(n, properties, fields = {}) {
    store.upsertPage({
      source: {
        page_id: id(n),
        data_source_id: id(90),
        title: 'Event',
        kind: 'note',
        scope: 'lab',
        tags: [],
        source_url: '',
        status: 'active',
        created_time: leap + 'T00:00:00.000Z',
        last_edited_time: '2024-04-01T01:00:00.000Z',
        synced_at: '2024-05-01T02:00:00.000Z',
        content_hash: canonicalHash(properties),
        raw_properties: properties,
        ...readMemoryProperties(properties),
        ...fields,
      },
      blocks: [],
      media_assets: [],
    });
  }
  return {
    store,
    add,
    read: (n) => store.retrieval.withSnapshot(() => store.disclosure.sourceOccurrence(id(n))),
    edition: (n) => store.retrieval.withSnapshot(() => store.disclosure.sourceEdition(id(n))),
  };
}

test('native occurrence retains the source day, precision and explicit offset', (t) => {
  const { add, read, store } = fixture(t);
  for (const [i, start] of [
    leap,
    '2024-03-01T00:15+14:00',
    '2024-02-29T23:59:58.907-08:00',
    '2024-02-29T10:00:00Z',
  ].entries()) {
    add(i, { 'oCCuRRed AT': native(start), 'Occurred At': { type: 'rich_text' } });
    assert.equal(store.memory.get(id(i)).occurred_at, new Date(start).toISOString());
    assert.equal(read(i), start);
  }
});

test('absent, ambiguous and invalid properties never promote a fallback time to evidence', (t) => {
  const { add, read } = fixture(t);
  const absent = [
    {},
    { 'Valid From': native(leap) },
    { 'Occurred At': { type: 'formula', date: { start: leap } } },
    { 'Occurred At': { type: 'date', date: null } },
    { 'Occurred At': 'not a date property' },
    { 'Occurred At': native(leap), 'occurred at': native(leap) },
    { 'Occurred At': native(leap), 'OCCURRED AT': { type: 'date', date: null } },
    { 'Occurred At ': native(leap), metadata: { 'Occurred At': native(leap) } },
  ];
  const invalid = [
    null,
    '',
    '2023-02-29',
    '2024-02-29T10:00:00',
    '2024-02-29T24:00Z',
    '2024-02-29T23:60:00Z',
    '2024-02-29T10:00+14:01',
    '2024-02-29T10:00-02:60',
    leap + '\u0000',
    '2024-02-29T00:00:00.' + '0'.repeat(4096) + 'Z',
  ];
  for (const [i, properties] of [
    ...absent,
    ...invalid.map((start) => ({ 'Occurred At': native(start) })),
  ].entries()) {
    add(i, properties);
    assert.equal(read(i), undefined);
  }
});

test('pins track changes in the disclosed occurrence while undated pages keep their prior edition', (t) => {
  const { add, read, edition, store } = fixture(t);
  add(1, {});
  const { title, importance, occurred_at, access_count, last_accessed_at, ...page } =
    store.memory.get(id(1));
  const previous = canonicalHash([
    { ...page, sync_revision: Number(store.pageRevision(id(1))) },
    [],
  ]);
  assert.equal(edition(1), previous);
  store.memory.patch(id(1), { occurred_at: '2020-01-01' });
  assert.equal(read(1), undefined);
  assert.equal(edition(1), previous);

  add(2, { 'Occurred At': native(leap) });
  const before = edition(2);
  store.memory.patch(id(2), { occurred_at: '2024-03-01' });
  assert.equal(read(2), undefined);
  assert.notEqual(edition(2), before);
  store.memory.patch(id(2), { occurred_at: '2024-02-28T16:00:00-08:00' });
  assert.equal(read(2), leap);
  assert.equal(edition(2), before);
});

test('occurrence reads honor the active registry and page status', (t) => {
  const { add, read, store } = fixture(t);
  add(1, { 'Occurred At': native(leap) }, { data_source_id: id(91) });
  assert.equal(read(1), leap);
  store.selectSources(id(90));
  assert.equal(read(1), undefined);
  add(2, { 'Occurred At': native(leap) }, { status: 'archived' });
  assert.equal(read(2), undefined);
  assert.equal(read(3), undefined);
});
