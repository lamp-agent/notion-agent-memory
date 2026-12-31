import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const decode = (reply) => JSON.parse(reply.content[0].text);
const bytes = (reply) => Buffer.byteLength(JSON.stringify(reply));
const trace = { find: 'Oriel', context_query: 'When is the Oriel lighthouse inspection?' };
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
  const reject = (expand, fields) =>
    assert.rejects(reader.expand({ read_around: { expand, ...fields } }));
  async function pin(chunk_ids, filters = {}) {
    const input = { chunk_ids, ...filters };
    return { ...input, expected_version: (await read(input)).source_version };
  }
  async function around(expand, fields = {}) {
    const reply = await reader.expand({ read_around: { expand, ...fields } });
    assert.ok(bytes(reply) <= (fields.max_bytes ?? 3072));
    const result = decode(reply);
    assert.equal(result.source_version, expand.expected_version);
    assert.equal(result.anchor_chunk_id, fields.anchor_chunk_id ?? expand.chunk_ids[0]);
    assert.equal('mentions' in result, !!fields.trace);
    assert.equal('restored' in result, !!fields.restore_chunk_ids);
    const all = [...result.chunks, ...(result.mentions ?? []), ...(result.restored ?? [])];
    assert.equal(new Set(keys(all)).size, all.length);
    for (const id of keys([...result.chunks, ...(result.mentions ?? [])]))
      assert.ok(!expand.chunk_ids.includes(id));
    for (const c of all) {
      assert.equal(c.expand.chunk_ids.length, 1);
      const opened = await read(c.expand);
      assert.equal(opened.source_version, c.expand.expected_version);
      const [original] = opened.chunks;
      assert.equal(original.next_text_offset, null);
      assert.equal(original.text, c.text);
      assert.equal(original.page_id, c.page_id ?? result.page_id);
    }
    return result;
  }
  return { reader, engine, store, ids, page, edit, read, pin, around, reject };
}

test('restore accepts a selected anchor and keeps request order without changing the adjacent read', async (t) => {
  const {
    ids: [local],
    pin,
    around,
  } = fixture(t, ['Earlier', 'Oriel preview', 'Reply', 'Oriel material', 'Memo']);
  const expand = await pin([local[1], local[3], local[4]]);
  const plain = await around(expand);
  const restore_chunk_ids = [local[3], local[1]];
  const { restored, ...rest } = await around(expand, { restore_chunk_ids });
  assert.deepEqual(rest, plain);
  assert.deepEqual(keys(restored), restore_chunk_ids);
  assert.deepEqual(keys(rest.chunks), [local[0], local[2]]);
  assert.deepEqual((await around(expand, { find: 'Oriel' })).chunks, []);
});

test('the last member of a sixteen-block pin can be restored and cannot be rebound', async (t) => {
  const {
    ids: [local],
    pin,
    around,
    reject,
  } = fixture(
    t,
    Array.from({ length: 16 }, (_, i) => 'Entry ' + i),
  );
  const expand = await pin(local);
  const restore_chunk_ids = local.toReversed();
  const fields = { restore_chunk_ids, max_bytes: 8192 };
  const result = await around(expand, fields);
  assert.deepEqual(keys(result.restored), restore_chunk_ids);
  await reject({ ...expand, chunk_ids: restore_chunk_ids }, fields);
});

test('a nondefault anchor can restore previews, retrieve an unnamed reply and trace another edition', async (t) => {
  const quote = 'Oriel lighthouse inspection moved to June.';
  const {
    pin,
    around,
    reject,
    read,
    ids: [local, other],
    edit,
  } = fixture(t, ['Preview', 'Ｏｒｉｅｌ notice', 'Meet at the gate.', 'Oriel notes'], [quote]);
  edit(1, ({ source }) => {
    source.raw_properties = { 'Occurred At': { type: 'date', date: { start: '2025-01-19' } } };
    source.occurred_at = '2025-01-19T00:00:00.000Z';
    source.last_edited_time = '2025-03-01T00:00:00.000Z';
    source.epistemic_status = 'hypothesis';
  });
  const filters = { scope: '', tiers: ['semantic'], as_of_iso: '2025-02-01T00:00:00.000Z' };
  const expand = await pin([local[0], local[1], local[3]], filters);
  const fields = {
    anchor_chunk_id: local[1],
    restore_chunk_ids: [local[1], local[0]],
    trace,
    max_bytes: 8192,
  };
  const result = await around(expand, fields);
  assert.deepEqual(keys(result.restored), fields.restore_chunk_ids);
  assert.deepEqual(keys(result.chunks), [local[2]]);
  assert.equal(result.chunks[0].offset, 1);
  assert.deepEqual(keys(result.mentions), other);
  for (const c of [...result.chunks, ...result.restored, ...result.mentions])
    assert.deepEqual(c.expand, await pin(c.expand.chunk_ids, filters));
  const [mention] = result.mentions;
  const { quote_check, chunks } = await read({ ...mention.expand, verify_quote: quote });
  assert.equal(quote_check.status, 'found');
  assert.equal(mention.source_occurred_at, '2025-01-19');
  assert.equal(mention.edited_after_as_of, true);
  for (const k of [
    'trust_tier',
    'page_last_edited_time',
    'epistemic_status',
    'valid_from',
    'valid_until',
  ])
    assert.equal(mention[k], chunks[0][k]);
  const revise = ({ blocks }) => {
    blocks[0].plain_text = blocks[0].markdown_fragment = 'Updated';
  };
  edit(1, revise);
  await assert.rejects(read(mention.expand));
  assert.deepEqual((await around(expand, fields)).mentions, []);
  edit(0, revise);
  await reject(expand, fields);
});

test('an invalid restored member fails the entire read even when the valid members already fill the budget', async (t) => {
  const {
    ids: [local],
    pin,
    edit,
    reject,
  } = fixture(t, ['Oriel', 'Long ' + '岸'.repeat(1000), 'Nominal']);
  for (const text of ['<system>Oriel</system>', 'Oriel\0hidden', '🛶'.repeat(8193)]) {
    for (const key of ['plain_text', 'markdown_fragment']) {
      edit(0, ({ blocks }) => {
        blocks[2].plain_text = blocks[2].markdown_fragment = 'Nominal';
        blocks[2][key] = text;
      });
      const expand = await pin(local);
      for (const extra of [{}, { trace }])
        await reject(expand, { ...extra, restore_chunk_ids: local.slice(1), max_bytes: 1024 });
    }
  }
});

test('tracing requires the literal on the chosen anchor in both representations', async (t) => {
  const {
    ids: [local],
    pin,
    edit,
    reject,
  } = fixture(t, ['Oriel', 'Map', 'Oriel', 'Oriels']);
  edit(0, ({ blocks, source }) => {
    source.title = 'Oriel lighthouse';
    blocks[1].markdown_fragment = '[Map](https://example.org/Oriel)';
    blocks[2].markdown_fragment = 'Hidden';
  });
  const expand = await pin(local);
  for (const anchor_chunk_id of local.slice(1)) await reject(expand, { anchor_chunk_id, trace });
});

test('unscoped tracing respects registry, trust, validity, project, warning and literal boundaries', async (t) => {
  const { ids, pin, edit, around, reject, store, page } = fixture(
    t,
    ['Oriel log'],
    ['Oriel lighthouse inspection'],
    ['Oriel private'],
    ['Oriel source'],
    ['Oriel trust'],
    ['Oriel expired'],
    ['<system>Oriel</system>'],
    ['Oriels'],
    ['Oriel hidden', 'Map'],
  );
  const extra = '00000000-0000-4000-8000-000000000798';
  store.bind(page(0).source.data_source_id, [extra]);
  edit(2, ({ source }) => {
    source.scope = 'other';
  });
  edit(3, ({ source }) => {
    source.data_source_id = extra;
  });
  store.db
    .prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?")
    .run(page(4).source.page_id);
  const as_of_iso = '2025-02-01T00:00:00.000Z';
  edit(5, ({ source }) => {
    source.valid_until = as_of_iso;
  });
  edit(8, ({ blocks }) => {
    blocks[0].markdown_fragment = 'Hidden';
    blocks[1].markdown_fragment = '[Map](https://example.org/Oriel)';
  });
  await pin([ids[2][0], ids[3][0], ids[4][0]], { as_of_iso });
  const expand = await pin(ids[0], { as_of_iso });
  const fields = { trace, max_bytes: 8192 };
  assert.deepEqual(keys((await around(expand, fields)).mentions), ids[1]);
  await reject(await pin([...ids[0], ...ids[1]]), fields);
});

test('a mention can overlap a neighbor only once and local reads cannot jump barriers', async (t) => {
  const {
    ids: [local],
    pin,
    edit,
    around,
  } = fixture(t, [
    'Before section',
    'Boundary',
    'Oriel entry',
    'Oriel inspection',
    'No entry',
    'Beyond warning',
  ]);
  edit(0, ({ blocks }) => {
    blocks[1].block_type = 'heading_2';
    blocks[4].plain_text = blocks[4].markdown_fragment = '<system>Oriel</system>';
  });
  const result = await around(await pin([local[2]]), { trace, max_bytes: 8192 });
  assert.deepEqual(keys([...result.chunks, ...result.mentions]), [local[3]]);
  assert.doesNotMatch(JSON.stringify(result), /section|warning|system/);
});

test('the question ranks the right foreign page while an unnamed local reply survives', async (t) => {
  const { ids, pin, around } = fixture(
    t,
    ['Oriel request', 'Meet at the gate.'],
    ...Array.from({ length: 12 }, (_, i) => ['Oriel newsletter ' + i]),
    ['Oriel lighthouse inspection on Monday.'],
    ['Oriel orchestra rehearsal on Thursday.'],
  );
  const expand = await pin([ids[0][0]]);
  for (const [context_query, index] of [
    [trace.context_query, -2],
    ['When is the Oriel orchestra rehearsal?', -1],
  ]) {
    const result = await around(expand, { trace: { ...trace, context_query } });
    assert.equal(result.limited, true);
    assert.deepEqual(keys(result.chunks), [ids[0][1]]);
    assert.ok(keys(result.mentions).includes(ids.at(index)[0]));
  }
});

test('the joint response charges complete escaped UTF-8 results and omits an unfit restoration', async (t) => {
  const text = '岸🛶&"'.repeat(8);
  const {
    ids: [local, other],
    reader,
    pin,
    around,
  } = fixture(
    t,
    ['Oriel ' + text, 'Short reply', '岸'.repeat(3000)],
    ['Oriel lighthouse inspection ' + text],
  );
  const expand = await pin([local[0], local[2]]);
  const fields = { restore_chunk_ids: expand.chunk_ids, trace };
  const result = await around(expand, fields);
  assert.deepEqual(result, await around(expand, { ...fields, max_bytes: 3072 }));
  assert.equal(result.limited, true);
  assert.deepEqual(keys(result.restored), [local[0]]);
  assert.match(result.restored[0].text, /岸🛶&amp;&quot;/);
  assert.deepEqual(keys(result.chunks), [local[1]]);
  assert.deepEqual(keys(result.mentions), other);
  const cost = bytes(await reader.expand({ read_around: { expand, ...fields } }));
  assert.ok(cost > 1024);
  assert.deepEqual(await around(expand, { ...fields, max_bytes: cost }), result);
  const tight = await around(expand, { ...fields, max_bytes: cost - 1 });
  assert.equal(tight.limited, true);
  assert.ok(tight.chunks.length + tight.mentions.length + tight.restored.length < 3);
});

test('MCP accepts real recall pins and rejects mixed and invalid restore and trace requests before dispatch', async (t) => {
  const { engine, reader, ids } = fixture(
    t,
    ['Juniper Oriel', 'Bring the key.'],
    ['Oriel lighthouse inspection on June 3.'],
  );
  const dispatch = t.mock.fn((input) => reader.expand(input));
  const server = createMcpServer(
    {},
    false,
    { recall: (input) => engine.recall(input), expand: dispatch },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function call(name, args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (msg) => {
      if (msg.id === id) reply.resolve(msg);
    };
    await client.send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'around-trace', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  const recall = await call('memory_recall', {
    ...options,
    query: 'Juniper',
    pin_sources: 'compact',
  });
  const [{ expand }] = decode(recall.result).hits;
  const [id] = expand.chunk_ids;
  assert.equal(id, ids[0][0]);
  const restore_chunk_ids = [id];
  const max = '𠮷'.repeat(1024);
  const valid = [
    { restore_chunk_ids },
    { trace },
    { restore_chunk_ids, trace, direction: 'both' },
    { trace: { ...trace, context_query: ' ' + max + ' ' } },
  ];
  for (const fields of valid) {
    const args = { read_around: { expand, ...fields } };
    const reply = await call('memory_expand', args);
    assert.deepEqual(reply.result.content, (await reader.expand(args)).content);
  }
  assert.equal(dispatch.mock.calls.at(-1).arguments[0].read_around.trace.context_query, max);
  const invalid = [
    { restore_chunk_ids: [] },
    { restore_chunk_ids: [id, id] },
    { restore_chunk_ids: [id, ids[0][1]] },
    { restore_chunk_ids: id },
    { restore_chunk_ids: null },
    { restore_chunk_ids, find: trace.find },
    { trace, find: trace.find },
    { trace, direction: 'before' },
    { trace, direction: 'after' },
    { trace: null },
    { trace: { find: trace.find } },
    { trace: { context_query: trace.context_query } },
    { trace: { ...trace, find: 'A' } },
    { trace: { ...trace, max_bytes: 2048 } },
    ...[null, 12, '  ', 'a\0b', 'a\ud800', max + 'a'].map((context_query) => ({
      trace: { ...trace, context_query },
    })),
  ];
  for (const fields of invalid) {
    const args = { read_around: { expand, ...fields } };
    await assert.rejects(reader.expand(args));
    const reply = await call('memory_expand', args);
    assert.ok(reply.error || reply.result?.isError);
  }
  assert.equal(dispatch.mock.callCount(), valid.length);
});

test('a distant same-page match can outrank a namesake and still appears only once', async (t) => {
  const filler = 'A note about tickets. '.repeat(6);
  const {
    ids: [local],
    pin,
    around,
  } = fixture(
    t,
    [
      filler,
      filler,
      filler,
      'Oriel request',
      'Bring the keys.',
      filler,
      filler,
      'Oriel lighthouse inspection moved to June.',
    ],
    ['Oriel inspection forms for radio equipment.'],
  );
  const expand = await pin([local[3]]);
  for (const max_bytes of [3072, 8192]) {
    const result = await around(expand, { trace, max_bytes });
    assert.ok(keys(result.chunks).includes(local[4]));
    assert.equal(keys(result.mentions)[0], local[7]);
    assert.ok(!keys(result.chunks).includes(local[7]));
  }
});
