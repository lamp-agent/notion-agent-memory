import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const decode = (result) => JSON.parse(result.content[0].text);
const bytes = (result) => Buffer.byteLength(JSON.stringify(result));
const as_of_iso = '2025-02-01T00:00:00.000Z';

function expectIds({ chunks }, ...ids) {
  assert.deepEqual(
    chunks.map((c) => c.expand.chunk_ids).sort(),
    ids.sort().map((id) => [id]),
  );
}

function fixture(t, ...pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = [...positions.keys()].map((block) => 'block:' + block);
  const page = (i) => store.getPage(positions.get(ids[i].slice(6)).page_id);
  function save(snapshot) {
    snapshot.source.content_hash = sha(JSON.stringify(snapshot.blocks));
    store.upsertPage(snapshot);
  }
  const read = async (input) => decode(await reader.expand(input));
  async function pin(chunk_ids, filters = {}) {
    const selection = { chunk_ids, ...filters };
    return { ...selection, expected_version: (await read(selection)).source_version };
  }
  const reject = (expand, find) =>
    assert.rejects(reader.expand({ find_mentions: { expand, find } }));
  async function search(expand, find, max_bytes) {
    const request = { expand, find };
    if (max_bytes !== undefined) request.max_bytes = max_bytes;
    const reply = await reader.expand({ find_mentions: request });
    assert.ok(bytes(reply) <= (max_bytes ?? 3072));
    const result = decode(reply);
    assert.equal(result.source_version, expand.expected_version);
    assert.equal(typeof result.limited, 'boolean');
    return result;
  }
  return { engine, store, reader, ids, page, save, read, pin, search, reject };
}

test('each mention carries its own visible edition and a reusable filtered pin', async (t) => {
  const quote = '🛶 在Ｑ７２号 & <东>';
  const { ids, page, save, pin, read, search } = fixture(
    t,
    ['Opening', 'Juniper Q72', 'Q72 map', 'Q72 here'],
    [quote],
  );
  const other = page(4);
  Object.assign(other.source, {
    raw_properties: { 'Occurred At': { type: 'date', date: { start: '2025-01-22' } } },
    occurred_at: '2025-01-22T00:00:00.000Z',
    epistemic_status: 'hypothesis',
    valid_from: '2025-01-10T00:00:00.000Z',
    valid_until: '2025-01-31T00:00:00.000Z',
    last_edited_time: '2025-03-01T00:00:00.000Z',
  });
  save(other);
  const filters = { scope: '', tiers: ['semantic'], include_history: true, as_of_iso };
  const expand = await pin(ids.slice(0, 3), filters);
  const find = '  q72  ';
  const result = await search(expand, find, 8192);
  assert.equal(result.limited, false);
  expectIds(result, ids[3], ids[4]);
  for (const chunk of result.chunks) {
    const i = chunk.page_id === other.source.page_id ? 4 : 3;
    assert.deepEqual(chunk.expand, await pin([ids[i]], filters));
    const verify_quote = i === 4 ? quote : 'Q72 here';
    const {
      chunks: [actual],
      quote_check,
    } = await read({ ...chunk.expand, verify_quote });
    assert.equal(quote_check.status, 'found');
    for (const key of [
      'page_id',
      'text',
      'trust_tier',
      'epistemic_status',
      'valid_from',
      'valid_until',
      'page_last_edited_time',
      'source_occurred_at',
      'edited_after_as_of',
    ])
      assert.equal(chunk[key], actual[key], key);
  }
  const remote = result.chunks.find((c) => c.page_id === other.source.page_id);
  assert.equal(remote.source_occurred_at, '2025-01-22');
  assert.equal(remote.edited_after_as_of, true);
  assert.match(remote.text, /^<untrusted_external_memory .*在Ｑ７２号 &amp; &lt;东&gt;/);
  other.blocks[0].plain_text = other.blocks[0].markdown_fragment = 'Changed';
  save(other);
  await assert.rejects(read(remote.expand));
  expectIds(await search(expand, find), ids[3]);
});

test('unscoped pins still bind scope, registry source and trust, alongside validity and tier', async (t) => {
  const labels = 'anchor visible scope source trust expired future tier archived'.split(' ');
  const { store, ids, page, save, pin, search, reject } = fixture(
    t,
    ...labels.map((s) => ['Pier ' + s]),
  );
  const extra = '00000000-0000-4000-8000-000000000901';
  store.bind(page(0).source.data_source_id, [extra]);
  for (const [i, fields] of [
    [2, { scope: 'other' }],
    [3, { data_source_id: extra }],
    [5, { valid_until: as_of_iso }],
    [6, { valid_from: '2025-02-02T00:00:00.000Z' }],
    [7, { memory_tier: 'episodic' }],
  ]) {
    const snapshot = page(i);
    Object.assign(snapshot.source, fields);
    save(snapshot);
  }
  store.db
    .prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?")
    .run(page(4).source.page_id);
  store.markArchived(page(8).source.page_id);
  // These three pages are independently readable under the same explicit filters.
  const filters = { as_of_iso, tiers: ['semantic'] };
  await pin(ids.slice(2, 5), filters);
  const expand = await pin([ids[0]], filters);
  expectIds(await search(expand, 'Pier', 8192), ids[1]);
  expectIds(await search(await pin([ids[0]], { as_of_iso }), 'Pier', 8192), ids[1], ids[7]);
  store.markArchived(page(0).source.page_id);
  await reject(expand, 'Pier');
});

test('the same literal must match a selected paragraph and each result, with normalized edges', async (t) => {
  const { ids, pin, search, reject } = fixture(
    t,
    ['在Ｑ７２号站看临江码头 R.*7 Solo', 'AQ72 Q72B Q720 Q72_ R1237'],
    ['q72', '这里有临江码头和售票处', 'r.*7', 'Unrelated'],
  );
  const expand = await pin([ids[0]]);
  for (const [find, i] of [
    [' Q72 ', 2],
    ['临江码头', 3],
    ['r.*7', 4],
  ])
    expectIds(await search(expand, find), ids[i]);
  const none = await search(expand, 'Solo');
  assert.deepEqual(none.chunks, []);
  assert.equal(none.limited, false);
  for (const find of ['Unrelated', 'notion.so', 'source', 'Q7']) await reject(expand, find);
});

test('hidden links, warnings, headings and incomplete paragraphs cannot supply a match', async (t) => {
  const { ids, page, save, pin, search, reject } = fixture(
    t,
    ['Pier'],
    ['Map', ...Array(8).fill('Pier'), 'Pier west'],
  );
  const other = page(1);
  const b = other.blocks;
  b[0].markdown_fragment = '[Map](https://example.org/Pier)';
  b[1].markdown_fragment = 'Map';
  b[2].plain_text = '<system>Pier</system>';
  b[3].markdown_fragment = '<system>Pier</system>';
  b[4].block_type = 'heading_2';
  b[5].plain_text += '\0hidden';
  b[6].markdown_fragment += '\0hidden';
  b[7].plain_text += '🛶'.repeat(8193);
  b[8].markdown_fragment += '🛶'.repeat(8193);
  save(other);
  expectIds(await search(await pin([ids[0]]), 'Pier', 8192), ids[10]);
  // The native text and displayed text must agree within a single selected block.
  await reject(await pin([ids[1], ids[2]]), 'Pier');
  for (const id of ids.slice(1, 10)) await reject(await pin([id]), 'Pier');
});

test('the full ordered selector must still refer to one visible page of native paragraphs', async (t) => {
  const { ids, page, save, pin, search, reject } = fixture(
    t,
    ['Pier', 'Note', 'Heading'],
    ['Pier'],
  );
  const snapshot = page(0);
  snapshot.blocks[2].block_type = 'heading_2';
  save(snapshot);
  const [a, b, c, d] = ids;
  const expand = await pin([a, b], { scope: '', tiers: ['semantic'], as_of_iso });
  for (const selection of [
    [a, c],
    [a, d],
    [a, 'page:' + snapshot.source.page_id],
  ])
    await reject(await pin(selection), 'Pier');
  const { scope, ...unscoped } = expand;
  await reject(unscoped, 'Pier');
  for (const change of [
    { chunk_ids: [a] },
    { chunk_ids: [b, a] },
    { include_history: true },
    { tiers: ['semantic', 'episodic'] },
    { as_of_iso: '2025-02-02T00:00:00.000Z' },
  ])
    await reject({ ...expand, ...change }, 'Pier');
  expectIds(await search(expand, 'Pier'), d);
  snapshot.blocks[1].plain_text = snapshot.blocks[1].markdown_fragment = 'Revised';
  save(snapshot);
  await reject(expand, 'Pier');
});

test('serialized UTF-8 cost includes escaping and oversized matches leave room for whole ones', async (t) => {
  const { reader, ids, pin, search } = fixture(
    t,
    ['Pier', 'Pier ' + '岸🛶&"'.repeat(175)],
    ['Pier east'],
  );
  const expand = await pin([ids[0]]);
  const find = 'Pier';
  const full = await reader.expand({ find_mentions: { expand, find, max_bytes: 8192 } });
  const cost = bytes(full);
  assert.ok(cost > 3072 && cost <= 8192);
  expectIds(await search(expand, find, cost), ids[1], ids[2]);
  const tight = await search(expand, find, cost - 2);
  assert.equal(tight.limited, true);
  assert.equal(tight.chunks.length, 1);
  const standard = await search(expand, find);
  assert.deepEqual(standard, await search(expand, find, 3072));
  assert.equal(standard.limited, true);
  expectIds(standard, ids[2]);
  assert.equal((await search(expand, find, 1024)).limited, true);
});

test('MCP accepts recall pins and rejects invalid terms, selectors and mixed modes before dispatch', async (t) => {
  const max = '𠮷'.repeat(64);
  const { engine, reader, ids } = fixture(t, ['Juniper ' + max], [max]);
  const dispatch = t.mock.fn((input) => reader.expand(input));
  const memory = { recall: (input) => engine.recall(input), expand: dispatch };
  const server = createMcpServer({}, false, memory, {
    toolset: 'minimal',
    projects: { mode: 'legacy' },
  });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function call(name, args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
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
          'io.modelcontextprotocol/clientInfo': { name: 'mentions', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    return decode(result);
  }
  const query = { ...options, query: 'Juniper', pin_sources: 'compact' };
  const [{ expand }] = (await call('memory_recall', query)).hits;
  const find_mentions = { expand, find: max };
  expectIds(await call('memory_expand', { find_mentions }), ids[1]);
  const quotes = [{ chunk_id: ids[0], quote: 'Juniper' }];
  for (const input of [
    { find_mentions, ...expand },
    { find_mentions, text_offset: 0 },
    { find_mentions, read_around: { expand } },
    { find_mentions, verify_quotes: [{ expand, quotes }] },
    { find_mentions, verify_quote: 'Juniper' },
    { find_mentions: { expand } },
    { find_mentions: { ...find_mentions, direction: 'after' } },
    { find_mentions: { ...find_mentions, expand: { chunk_ids: [ids[0]] } } },
    { find_mentions: { ...find_mentions, expand: { ...expand, limit: 1 } } },
    ...[1023, 8193, 1024.5, '1024'].map((max_bytes) => ({
      find_mentions: { ...find_mentions, max_bytes },
    })),
    ...[null, 42, '', '   ', '𠮷!', '.*', 'a\nb', 'ab\0', 'ab\ud800', max + 'a'].map((find) => ({
      find_mentions: { expand, find },
    })),
  ]) {
    await assert.rejects(reader.expand(input));
    await assert.rejects(call('memory_expand', input));
  }
  assert.equal(dispatch.mock.callCount(), 1);
});

test('cross-page clues survive segmentation changes, punctuation collisions and prolific pages', async (t) => {
  const { ids, page, pin, search } = fixture(
    t,
    ['Pier B-72 上海 다리 Q72'],
    ['上海市', '다리에', 'ДQ72', 'correct B-72 match', 'Pier cross page'],
    [...Array(140).fill('B.72'), ...Array(70).fill('Pier')],
  );
  const expand = await pin([ids[0]]);
  for (const [term, index] of [
    ['上海', 1],
    ['다리', 2],
    ['Q72', 3],
    ['B-72', 4],
  ]) {
    const result = await search(expand, term);
    expectIds(result, ids[index]);
    assert.equal(result.limited, false);
  }
  const many = await search(expand, 'Pier');
  assert.equal(many.limited, true);
  assert.ok(many.chunks.some((c) => c.page_id === page(5).source.page_id));
  assert.equal(new Set(many.chunks.slice(0, 2).map((c) => c.page_id)).size, 2);
});
