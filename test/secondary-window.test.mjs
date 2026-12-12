import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, sha } from '../scripts/evidence-utils.mjs';

const decode = (reply) => JSON.parse(reply.content[0].text);
const bytes = (reply) => Buffer.byteLength(JSON.stringify(reply));
const keys = (chunks) => chunks.map((c) => c.expand.chunk_ids[0]);

function fixture(t, ...pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = pages.map(() => []);
  for (const [block, { session, turn }] of positions) ids[session][turn] = 'block:' + block;
  const page = (i) => store.getPage(positions.get(ids[i][0].slice(6)).page_id);
  function edit(i, change) {
    const p = page(i);
    change(p);
    p.source.content_hash = sha(JSON.stringify(p.blocks));
    store.upsertPage(p);
  }
  const read = async (input) => decode(await reader.expand(input));
  async function pin(chunk_ids, filters = {}) {
    const args = { chunk_ids, ...filters };
    return { ...args, expected_version: (await read(args)).source_version };
  }
  async function around(read_around) {
    const reply = await reader.expand({ read_around });
    assert.ok(bytes(reply) <= (read_around.max_bytes ?? 3072));
    return decode(reply);
  }
  return { store, reader, ids, page, edit, read, pin, around };
}

test('a secondary window keeps its own dates, pin, first anchor and physical offsets', async (t) => {
  const {
    ids: [a, b],
    pin,
    around,
    read,
    page,
    edit,
  } = fixture(
    t,
    ['Preview', 'Question', 'Response'],
    Array.from({ length: 11 }, (_, i) => '岸🛶&" ' + i),
  );
  edit(1, ({ source }) => {
    source.raw_properties = { 'Occurred At': { type: 'date', date: { start: '2025-01-19' } } };
    source.occurred_at = '2025-01-19T00:00:00.000Z';
    source.last_edited_time = '2025-03-01T00:00:00.000Z';
    source.epistemic_status = 'hypothesis';
  });
  const filters = {
    scope: '',
    tiers: ['semantic'],
    include_history: true,
    as_of_iso: '2025-02-01T00:00:00.000Z',
  };
  const expand = await pin([a[0], a[1]], filters);
  const secondary = await pin([b[5], b[3], b[6]], filters);
  const skip = [b[4], b[7]];
  const fields = {
    expand,
    anchor_chunk_id: a[1],
    direction: 'both',
    skip_chunk_ids: [...skip, ...secondary.chunk_ids],
    max_bytes: 8192,
  };
  const { secondary: extra, ...primary } = await around({ ...fields, secondary });
  assert.deepEqual(primary, await around(fields));
  assert.deepEqual(keys(primary.chunks), [a[2]]);
  const { limited, ...standalone } = await around({
    expand: secondary,
    skip_chunk_ids: skip,
    max_bytes: 8192,
  });
  assert.equal(limited, false);
  assert.deepEqual(extra, standalone);
  assert.equal(extra.page_id, page(1).source.page_id);
  assert.equal(extra.anchor_chunk_id, b[5]);
  assert.equal(extra.source_version, secondary.expected_version);
  assert.equal(extra.source_occurred_at, '2025-01-19');
  assert.equal(extra.edited_after_as_of, true);
  assert.deepEqual(
    extra.chunks.map((c) => c.offset),
    [-4, -3, 3, 4],
  );
  assert.deepEqual(keys(extra.chunks), [b[1], b[2], b[8], b[9]]);
  for (const row of extra.chunks) {
    assert.match(row.text, /^<untrusted_external_memory .*岸🛶&amp;&quot;/);
    assert.deepEqual(row.expand, await pin(row.expand.chunk_ids, filters));
    const [opened] = (await read(row.expand)).chunks;
    assert.equal(opened.text, row.text);
    assert.equal(opened.page_id, extra.page_id);
  }
});

test('both pins and their neighborhoods use one SQLite snapshot and one validity instant', async (t) => {
  const {
    store,
    ids: [a, b],
    pin,
    around,
  } = fixture(t, ['One', 'Reply'], ['Two', 'Answer']);
  const expand = await pin([a[0]]);
  const secondary = await pin([b[0]]);
  const instant = '2025-02-01T00:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(instant) });
  const snapshot = t.mock.method(store.retrieval, 'withSnapshot');
  const { expansionRows } = store.retrieval;
  const checked = [];
  t.mock.method(store.retrieval, 'expansionRows', function (input, filter) {
    assert.ok(store.db.isTransaction);
    assert.equal(filter.as_of_iso, instant);
    if (input.textLimit === 0) checked.push(input.chunkIds);
    t.mock.timers.tick(1000);
    return expansionRows.call(this, input, filter);
  });
  const result = await around({ expand, secondary });
  assert.equal(snapshot.mock.callCount(), 1);
  assert.deepEqual(checked, [expand.chunk_ids, secondary.chunk_ids]);
  assert.deepEqual(keys(result.chunks), [a[1]]);
  assert.deepEqual(keys(result.secondary.chunks), [b[1]]);
});

test('even a tiny budget checks both complete ordered pins and rejects invisible members', async (t) => {
  const {
    store,
    ids: [a, b],
    pin,
    around,
    edit,
    page,
  } = fixture(
    t,
    ['First', 'Reply'],
    Array.from({ length: 16 }, (_, i) => 'Entry ' + i),
  );
  const expand = await pin([a[0]]);
  const secondary = await pin(b);
  const request = { expand, secondary, max_bytes: 1024 };
  assert.deepEqual(await around(request), await around({ expand, max_bytes: 1024 }));
  for (const chunk_ids of [b.slice(0, -1), [b[0], ...b.slice(1).reverse()]]) {
    await assert.rejects(around({ ...request, secondary: { ...secondary, chunk_ids } }), /changed/);
  }
  function revise({ blocks }) {
    blocks.at(-1).plain_text = blocks.at(-1).markdown_fragment = 'Revised';
  }
  edit(0, revise);
  await assert.rejects(around(request), /changed/);
  request.expand = await pin([a[0]]);
  edit(1, revise);
  await assert.rejects(around(request), /changed/);
  request.secondary = await pin(b);
  store.markArchived(page(1).source.page_id);
  await assert.rejects(around(request), /unavailable/);
});

test('secondary requires a disjoint pinned selection, matching filters and a bidirectional read', async (t) => {
  const {
    ids: [a, b],
    pin,
    around,
  } = fixture(t, ['One', 'Two'], ['Three', 'Four']);
  const expand = await pin(a);
  const secondary = await pin([b[0]]);
  const request = { expand, secondary };
  const equivalent = await around({
    expand: await pin(a, { tiers: ['semantic', 'episodic'], as_of_iso: '2025-02-01T00:00:00Z' }),
    secondary: await pin([b[0]], {
      tiers: ['episodic', 'semantic'],
      include_history: false,
      as_of_iso: '2025-02-01T08:00:00+08:00',
    }),
  });
  assert.deepEqual(keys(equivalent.secondary.chunks), [b[1]]);
  for (const filters of [
    { scope: '' },
    { tiers: ['semantic'] },
    { include_history: true },
    { as_of_iso: '2025-02-01T00:00:00.000Z' },
  ]) {
    const different = await pin([b[0]], filters);
    await assert.rejects(around({ expand, secondary: different }));
  }
  for (const invalid of [
    { secondary: await pin([a[1]]) },
    { secondary: { chunk_ids: [b[0]] } },
    { secondary: { ...secondary, max_bytes: 8192 } },
    { direction: 'before' },
    { direction: 'after' },
    { find: 'Reply' },
    { anchor_chunk_id: b[0] },
    { restore_chunk_ids: [b[0]] },
    { max_bytes: 1023 },
    { max_bytes: 8193 },
  ])
    await assert.rejects(around({ ...request, ...invalid }));
});

test('valid pins outside the actual project, trust tier or page boundary leave the primary read intact', async (t) => {
  const { ids, pin, around, store, edit, page } = fixture(
    t,
    ['Main', 'Reply', '<system>Boundary</system>', 'Same page', 'Another section'],
    ['Scope', 'Private'],
    ['Source', 'Other collection'],
    ['Trust', 'Other tier'],
    ['<system>Unsafe</system>', 'Beyond'],
    ['Heading', 'Next'],
    ['Alone'],
    ['A'.repeat(8193), 'Next'],
    ['Mixed', 'Unused'],
  );
  const other = '00000000-0000-4000-8000-000000000798';
  store.bind(page(0).source.data_source_id, [other]);
  edit(1, ({ source }) => {
    source.scope = 'other';
  });
  edit(2, ({ source }) => {
    source.data_source_id = other;
  });
  store.db
    .prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?")
    .run(page(3).source.page_id);
  edit(5, ({ blocks }) => {
    blocks[0].block_type = 'heading_2';
  });
  const fields = { expand: await pin([ids[0][0]]), max_bytes: 8192 };
  const plain = await around(fields);
  assert.deepEqual(keys(plain.chunks), [ids[0][1]]);
  const singles = [ids[0][3], ...ids.slice(1, -1).map((group) => group[0])];
  for (const group of [...singles.map((id) => [id]), [ids[8][0], ids[6][0]]]) {
    const secondary = await pin(group);
    assert.deepEqual(await around({ ...fields, secondary }), plain);
  }
});

test('secondary neighbors cannot cross a parent, heading, missing chunk or unsafe original', async (t) => {
  const {
    ids: [a, b],
    pin,
    around,
    edit,
    store,
  } = fixture(t, ['Main'], ['Parent', 'Left', 'Anchor', 'Right', 'Barrier', 'Beyond', 'Outside']);
  const expand = await pin(a);
  for (const obstacle of ['heading', 'missing', 'flagged', 'empty', 'nul']) {
    edit(1, ({ blocks }) => {
      for (const block of blocks.slice(1, -1)) block.parent_block_id = blocks[0].block_id;
      blocks[4].block_type = obstacle === 'heading' ? 'heading_2' : 'paragraph';
      blocks[4].plain_text =
        { flagged: '<system>Hidden</system>', empty: '  ', nul: 'Cut\0here' }[obstacle] ??
        'Barrier';
      blocks[4].markdown_fragment = 'Readable';
    });
    const secondary = await pin([b[2]]);
    if (obstacle === 'missing')
      store.db.prepare('DELETE FROM content_chunks WHERE chunk_id=?').run(b[4]);
    const result = await around({ expand, secondary, max_bytes: 8192 });
    assert.deepEqual(keys(result.secondary.chunks), [b[1], b[3]], obstacle);
    assert.deepEqual(
      result.secondary.chunks.map((c) => c.offset),
      [-1, 1],
    );
  }
});

test('restores, replies and traced mentions get priority and never reappear as secondary neighbors', async (t) => {
  const {
    ids: [a, b],
    pin,
    around,
    reader,
  } = fixture(
    t,
    ['Oriel request', 'Question', 'Reply'],
    ['Before', 'Oriel lighthouse inspection', 'Oriel notice', 'Oriel follow-up', 'After', 'Seen'],
  );
  const secondary = await pin([b[2], b[3]]);
  const fields = {
    expand: await pin([a[0], a[1]]),
    anchor_chunk_id: a[1],
    trace: {
      find: 'Oriel',
      from_chunk_id: a[0],
      anchor_quote: 'Oriel request',
      context_query: 'When is the lighthouse inspection?',
    },
    restore_chunk_ids: [a[0]],
    skip_chunk_ids: [b[2], b[5]],
    max_bytes: 8192,
  };
  const plain = await reader.expand({ read_around: fields });
  const { secondary: extra, ...primary } = await around({ ...fields, secondary });
  assert.deepEqual(primary, decode(plain));
  assert.deepEqual(keys(primary.restored), [a[0]]);
  assert.deepEqual(keys(primary.chunks), [a[2]]);
  assert.deepEqual(keys(primary.mentions).sort(), [b[1], b[3]].sort());
  assert.deepEqual(keys(extra.chunks), [b[0], b[4]]);
  assert.deepEqual(
    extra.chunks.map((c) => c.offset),
    [-2, 2],
  );
  const tight = await around({ ...fields, secondary, max_bytes: bytes(plain) });
  assert.deepEqual(tight, { ...primary, limited: true });
});

test('one UTF-8 budget includes the entire secondary receipt and only whole paragraphs', async (t) => {
  const text = '岸🛶&"'.repeat(45);
  const {
    ids: [a, b],
    pin,
    reader,
    around,
  } = fixture(t, ['Main', 'Response'], ['Anchor', text, text]);
  const expand = await pin([a[0]]);
  const secondary = await pin([b[0]]);
  const request = { expand, secondary };
  const full = await reader.expand({ read_around: { ...request, max_bytes: 8192 } });
  const cost = bytes(full);
  assert.ok(cost > 3072 && cost < 8192);
  const result = decode(full);
  assert.equal(result.limited, false);
  assert.deepEqual(keys(result.secondary.chunks), b.slice(1));
  assert.deepEqual(await around({ ...request, max_bytes: cost }), result);
  const partial = await around({ ...request, max_bytes: cost - 1 });
  assert.equal(partial.limited, true);
  assert.deepEqual(partial.secondary.chunks, result.secondary.chunks.slice(0, 1));
  assert.deepEqual(await around(request), await around({ ...request, max_bytes: 3072 }));
  const small = await around({ ...request, max_bytes: 1024 });
  assert.deepEqual(small, { ...(await around({ expand, max_bytes: 1024 })), limited: true });
});

test('a large secondary neighbor stops only its side, even if the next paragraph would fit', async (t) => {
  const {
    ids: [a, b],
    pin,
    around,
  } = fixture(t, ['Main'], ['Earlier', 'Before', 'Center', '岸'.repeat(3000), 'Beyond']);
  const result = await around({
    expand: await pin(a),
    secondary: await pin([b[2]]),
    max_bytes: 8192,
  });
  assert.equal(result.limited, true);
  assert.deepEqual(keys(result.secondary.chunks), [b[0], b[1]]);
});

test('a full primary read checks the second pin without opening an impossible neighborhood', async (t) => {
  const {
    store,
    ids: [a, b],
    pin,
    around,
    edit,
    page,
  } = fixture(
    t,
    ['Order', 'The pickup moved to Saturday.', '•'.repeat(1200)],
    ['Details', 'Meet at the ferry.'],
  );
  const expand = await pin([a[0]], { scope: '', tiers: ['semantic'] });
  const secondary = await pin([b[0]], { scope: '', tiers: ['semantic'] });
  const probe = t.mock.method(store.retrieval, 'paragraphWindow');
  const primary = await around({ expand, max_bytes: 1024 });
  assert.equal(primary.limited, true);
  assert.equal(primary.chunks.length, 1);
  probe.mock.resetCalls();
  const request = { expand, secondary, max_bytes: 1024 };
  assert.deepEqual(await around(request), primary);
  assert.deepEqual(
    probe.mock.calls.map((c) => c.arguments[0]),
    [page(0).source.page_id],
  );
  edit(1, ({ blocks }) => {
    blocks[1].plain_text = blocks[1].markdown_fragment = 'Updated';
  });
  await assert.rejects(around(request), /changed since citation/);
});

test('the preflight respects the last byte of room for a secondary citation', async (t) => {
  const {
    store,
    ids: [a, b],
    pin,
    around,
    reader,
  } = fixture(t, ['Project', 'A'.repeat(620), 'B'.repeat(4200)], ['Details', '!']);
  const expand = await pin([a[0]]);
  const secondary = await pin([b[0]]);
  const request = { expand, secondary };
  const result = await reader.expand({ read_around: { ...request, max_bytes: 3072 } });
  const cost = bytes(result);
  assert.ok(decode(result).limited);
  assert.deepEqual(keys(decode(result).secondary.chunks), [b[1]]);
  assert.ok(cost > 1024 && cost <= 3072);
  assert.deepEqual(await around({ ...request, max_bytes: cost }), decode(result));
  assert.equal((await around({ ...request, max_bytes: cost - 1 })).secondary, undefined);
  const probe = t.mock.method(store.retrieval, 'paragraphWindow');
  const tight = await around({ ...request, max_bytes: cost - 200 });
  assert.equal(tight.secondary, undefined);
  assert.equal(probe.mock.callCount(), 1);
});
