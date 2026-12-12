import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const stamp = '2026-03-01T00:00:00.000Z';
const input = { query: 'dispatch', memory: { scope: 'lab', as_of_iso: stamp } };

function fixture(t) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.bind(id(900), [id(901)]);
  function page(n, entries, fields = {}, media = []) {
    const page_id = id(n);
    const blocks = entries.map(([key, text, type = 'paragraph', parent], index) => ({
      block_id: id(key),
      page_id,
      parent_block_id: parent === undefined ? null : id(parent),
      position: index * 5,
      block_type: type,
      plain_text: text,
      markdown_fragment: text,
      rich_metadata: {},
      last_edited_time: stamp,
    }));
    store.upsertPage({
      source: {
        page_id,
        data_source_id: id(900),
        title: 'Dispatch log',
        kind: 'note',
        scope: 'lab',
        tags: [],
        source_url: '',
        status: 'active',
        last_edited_time: stamp,
        synced_at: stamp,
        content_hash: canonicalHash(blocks),
        raw_properties: {},
        ...fields,
      },
      blocks: blocks.reverse(),
      media_assets: media.map((key) => ({
        asset_id: id(key),
        block_id: id(key),
        page_id,
        modality: 'image',
        hosting_type: 'external',
        original_url: 'https://example.invalid/photo',
        url_expires_at: null,
        persistent_uri: null,
        sha256: null,
        transcript_or_ocr: null,
        processing_status: 'pending_mirror',
      })),
    });
  }
  return { store, page, retrieval: store.retrieval };
}

function offsets(found, key) {
  return found.get(id(key))?.map(({ offset, hit }) => [offset, hit.block_id]);
}

test('paragraph offsets follow sibling order in both directions, preserving duplicate text by ID', (t) => {
  const { page, retrieval } = fixture(t);
  page(1, [
    [11, 'Too far before.'],
    [31, 'On hold.'],
    [22, 'Ready.'],
    [14, 'Dispatch plan'],
    [19, 'Ready.'],
    [12, 'On hold.'],
    [18, 'Too far after.'],
  ]);
  page(2, [
    [21, 'Dispatch plan'],
    [23, 'Ready.'],
  ]);
  const found = retrieval.withSnapshot(() =>
    retrieval.paragraphNeighbors([id(14), id(21), id(14), id(99)], input),
  );
  assert.equal(found.size, 2);
  assert.deepEqual(offsets(found, 14), [
    [-2, id(31)],
    [-1, id(22)],
    [1, id(19)],
    [2, id(12)],
  ]);
  assert.deepEqual(offsets(found, 21), [[1, id(23)]]);
  for (const { hit } of found.get(id(14))) {
    assert.equal(hit.page_id, id(1));
    assert.equal(hit.chunk_id, 'block:' + hit.block_id);
    assert.deepEqual(hit, retrieval.hydrate([hit.chunk_id], input)[0]);
  }
  assert.equal(retrieval.paragraphNeighbors([], input).size, 0);
});

test('barriers stop both directions, including empty text and media attached to a text block', (t) => {
  const { page, retrieval } = fixture(t);
  const barriers = [
    ['Section', 'heading_2'],
    ['Details', 'toggle'],
    ['A caption', 'image'],
    ['A caption', 'paragraph'],
    ['List', 'bulleted_list_item'],
    [''],
    [' \t\n　'],
    [' '.repeat(900)],
  ];
  for (const [i, barrier] of barriers.entries()) {
    const key = 100 + 4 * i;
    page(
      i + 1,
      [
        [key, 'Dispatch?'],
        [key + 1, ...barrier],
        [key + 2, 'Delivered.'],
      ],
      {},
      i === 2 || i === 3 ? [key + 1] : [],
    );
    const anchors = [id(key), id(key + 1), id(key + 2)];
    assert.equal(retrieval.paragraphNeighbors(anchors, input).size, 0, 'barrier ' + i);
  }
});

test('children stay inside their own parent and the existing immediate question pairing is unchanged', (t) => {
  const { page, retrieval } = fixture(t);
  page(1, [
    [11, 'East', 'toggle'],
    [12, 'Dispatch?', 'paragraph', 11],
    [13, 'On Monday.', 'paragraph', 11],
    [14, 'No delays.', 'paragraph', 11],
    [15, 'West', 'toggle'],
    [16, 'Dispatch?', 'paragraph', 15],
    [17, 'On Tuesday.', 'paragraph', 15],
  ]);
  const found = retrieval.paragraphNeighbors([id(12), id(14), id(16)], input);
  assert.deepEqual(offsets(found, 12), [
    [1, id(13)],
    [2, id(14)],
  ]);
  assert.deepEqual(offsets(found, 14), [
    [-2, id(12)],
    [-1, id(13)],
  ]);
  assert.deepEqual(offsets(found, 16), [[1, id(17)]]);
  assert.deepEqual(
    retrieval.pairedParagraphs([id(12)], input).map((h) => h.block_id),
    [id(13)],
  );
});

test('hydration gaps stop the affected chain without rebinding a later row', (t) => {
  const { page, retrieval } = fixture(t);
  page(1, [
    [11, 'Before'],
    [12, 'Hidden'],
    [13, 'Dispatch'],
    [14, 'After'],
    [15, 'Again'],
  ]);
  const hydrate = retrieval.hydrate.bind(retrieval);
  retrieval.hydrate = (ids, filters) =>
    hydrate(ids, filters)
      .filter((h) => h.block_id !== id(12))
      .reverse();
  const found = retrieval.paragraphNeighbors([id(12), id(13), id(11)], input);
  assert.equal(found.size, 1);
  assert.deepEqual(offsets(found, 13), [
    [1, id(14)],
    [2, id(15)],
  ]);
});

test('scope, validity, registry, modality and page filters apply to anchors and neighbors', (t) => {
  const { store, page, retrieval } = fixture(t);
  const end = '2026-03-04T00:00:00.000Z';
  page(
    1,
    [
      [11, 'Dispatch'],
      [12, 'Ready.'],
    ],
    { valid_until: end },
  );
  page(
    2,
    [
      [21, 'Dispatch'],
      [22, 'Ready.'],
    ],
    { scope: 'other' },
  );
  page(
    3,
    [
      [31, 'Dispatch'],
      [32, 'Ready.'],
    ],
    { data_source_id: id(901) },
  );
  const find = (options) =>
    retrieval.paragraphNeighbors([id(11), id(21), id(31)], { ...input, ...options });
  assert.deepEqual([...find().keys()].sort(), [id(11), id(31)]);
  store.selectSources(id(900));
  assert.deepEqual([...find().keys()], [id(11)]);
  for (const options of [
    { scope: 'other' },
    { data_source_id: id(901) },
    { modality: 'image' },
    { memory: { ...input.memory, tiers: ['episodic'] } },
    { memory: { ...input.memory, page_ids: [id(3)] } },
    { memory: { ...input.memory, as_of_iso: '2026-02-28T23:59:59.999Z' } },
    { memory: { ...input.memory, as_of_iso: end } },
  ])
    assert.equal(find(options).size, 0);
  store.markArchived(id(1));
  assert.equal(find().size, 0);
});
