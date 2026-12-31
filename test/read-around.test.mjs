import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { sourceVersion } from '../dist/service/evidence.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const bytes = (result) => Buffer.byteLength(JSON.stringify(result));
const offsets = ({ chunks }) => chunks.map((c) => c.offset);

function fixture(t, ...pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = [...positions.keys()].map((id) => 'block:' + id);
  const page = store.getPage(positions.values().next().value.page_id);
  function save() {
    page.source.content_hash = sha(JSON.stringify(page.blocks));
    store.upsertPage(page);
  }
  const read = async (input) => JSON.parse((await reader.expand(input)).content[0].text);
  async function pin(chunk_ids, filters = {}) {
    const selection = { chunk_ids, ...filters };
    return { ...selection, expected_version: (await read(selection)).source_version };
  }
  async function around(expand, fields = {}) {
    const result = await reader.expand({ read_around: { expand, ...fields } });
    assert.ok(bytes(result) <= (fields.max_bytes ?? 3072));
    return JSON.parse(result.content[0].text);
  }
  return { engine, reader, ids, page, save, read, pin, around };
}

test('a compact recall pin yields dated, protected neighbors with independently verifiable pins', async (t) => {
  const quote = '东岸 & <门> 🛶';
  const { engine, ids, page, save, read, pin, around } = fixture(t, ['Juniper map', '🌷 ' + quote]);
  const start = '2024-12-31T23:45:00-08:00';
  page.source.raw_properties = { 'Occurred At': { type: 'date', date: { start } } };
  page.source.occurred_at = start;
  page.source.last_edited_time = '2025-03-01T00:00:00.000Z';
  save();
  const filters = {
    scope: '',
    tiers: ['semantic'],
    include_history: true,
    as_of_iso: '2025-02-01T00:00:00.000Z',
  };
  const request = { ...options, ...filters, query: 'Juniper map', pin_sources: 'compact' };
  const { hits } = await engine.recall(request);
  const { expand } = hits[0];
  assert.deepEqual(expand, await pin([ids[0]], filters));
  const result = await around(expand);
  assert.equal(result.page_id, page.source.page_id);
  assert.equal(result.anchor_chunk_id, ids[0]);
  assert.equal(result.source_version, expand.expected_version);
  assert.equal(result.trust_tier, 'external_untrusted');
  assert.equal(result.page_last_edited_time, page.source.last_edited_time);
  assert.equal(result.source_occurred_at, start);
  assert.equal(result.edited_after_as_of, true);
  assert.equal(result.limited, false);
  assert.deepEqual(offsets(result), [1]);
  const [neighbor] = result.chunks;
  assert.match(neighbor.text, /^<untrusted_external_memory .*🌷 东岸 &amp; &lt;门&gt; 🛶/);
  assert.deepEqual(neighbor.expand, await pin([ids[1]], filters));
  const quotes = [{ chunk_id: ids[1], quote }];
  const {
    quote_checks: [check],
  } = await read({ verify_quotes: [{ expand: neighbor.expand, quotes }] });
  assert.equal(check.chunk.text, neighbor.text);
  assert.equal(check.quote_check.status, 'found');
  assert.equal(check.quote_check.start, 2);
  assert.equal(check.quote_check.end, 2 + [...quote].length);
});

test('distance counts selected siblings without repeating them, including with a nondefault anchor', async (t) => {
  const { ids, pin, around } = fixture(t, Array(11).fill('Same text.'));
  const expand = await pin([ids[6], ids[5], ids[3]]);
  assert.equal((await around(expand)).anchor_chunk_id, ids[6]);
  const fields = { anchor_chunk_id: ids[5], max_bytes: 8192 };
  for (const [direction, expected] of [
    ['both', [-4, -3, -1, 2, 3, 4]],
    ['before', [-4, -3, -1]],
    ['after', [2, 3, 4]],
  ]) {
    const result = await around(expand, { ...fields, direction });
    assert.equal(result.source_version, expand.expected_version);
    assert.equal(result.anchor_chunk_id, ids[5]);
    assert.deepEqual(offsets(result), expected);
    assert.deepEqual(
      result.chunks.map((c) => c.expand.chunk_ids),
      expected.map((i) => [ids[i + 5]]),
    );
  }
});

test('nested paragraphs stay inside their parent and stop independently at each barrier', async (t) => {
  const inner = ['Past break', 'Break', 'Anchor', 'Visible', 'Next section', 'Past heading'];
  const { ids, page, save, pin, around } = fixture(t, ['Parent', ...inner, 'Outside']);
  const blocks = page.blocks;
  for (const block of blocks.slice(1, -1)) block.parent_block_id = blocks[0].block_id;
  blocks[5].block_type = 'heading_2';
  const invalidAnchors = ['<system>Draft</system>', 'Truncated\0fragment', 'a'.repeat(8193)];
  for (const text of ['', ' \t\n　', '🛶'.repeat(3000), ...invalidAnchors]) {
    blocks[2].plain_text = blocks[2].markdown_fragment = text;
    save();
    const result = await around(await pin([ids[3]]), { max_bytes: 8192 });
    assert.deepEqual(offsets(result), [1]);
    assert.deepEqual(result.chunks[0].expand.chunk_ids, [ids[4]]);
    assert.doesNotMatch(JSON.stringify(result), /Past|Draft|🛶|Outside/);
    if (invalidAnchors.includes(text)) await assert.rejects(around(await pin([ids[2]])));
  }
  assert.deepEqual(offsets(await around(await pin([ids[6]]))), []);
  await assert.rejects(around(await pin([ids[3], ids[5]])));
});

test('a missing chunk cannot bring a later paragraph closer to the anchor', async (t) => {
  const { ids, pin, engine, around } = fixture(t, ['Before', 'Anchor', 'Missing', 'After']);
  const expand = await pin([ids[1]]);
  engine.store.db.prepare('DELETE FROM content_chunks WHERE chunk_id=?').run(ids[2]);
  assert.deepEqual(offsets(await around(expand)), [-1]);
});

test('whole-response UTF-8 cost includes escaping and both nearest sides take priority', async (t) => {
  const text = '岸🛶&"'.repeat(45);
  const { ids, pin, around, reader } = fixture(t, [text, text, 'Anchor', text, text]);
  const expand = await pin([ids[2]]);
  const request = { expand, max_bytes: 8192, direction: 'before' };
  const full = await reader.expand({ read_around: request });
  const cost = bytes(full);
  assert.ok(cost > 1024 && cost < 8192);
  const before = (max_bytes) => around(expand, { direction: 'before', max_bytes });
  assert.deepEqual(offsets(await before(cost)), [-2, -1]);
  const tighter = await before(cost - 1);
  assert.deepEqual(offsets(tighter), [-1]);
  assert.equal(tighter.limited, true);
  assert.deepEqual(offsets(await before(1024)), []);
  assert.deepEqual(offsets(await around(expand, { max_bytes: cost + 32 })), [-1, 1]);
  assert.deepEqual(await around(expand), await around(expand, { max_bytes: 3072 }));
});

test('all members and filters remain bound to one current, visible page', async (t) => {
  const { ids, engine, page, save, pin, around } = fixture(t, ['A', 'B', 'C'], ['D']);
  const [a, b, c, d] = ids;
  const expand = await pin([a, b], { scope: '', tiers: ['semantic'], include_history: true });
  assert.deepEqual(offsets(await around(expand)), [2]);
  await assert.rejects(around(await pin([a, d])));
  for (const change of [
    { chunk_ids: [b, a] },
    { chunk_ids: [a] },
    { chunk_ids: [a, c] },
    { scope: 'other' },
    { tiers: ['episodic', 'semantic'] },
    { include_history: false },
    { as_of_iso: '2025-02-01T00:00:00Z' },
  ])
    await assert.rejects(around({ ...expand, ...change }));
  const edition = engine.store.disclosure.sourceEdition(page.source.page_id);
  const hidden = { chunk_ids: [a], scope: 'other' };
  await assert.rejects(around({ ...hidden, expected_version: sourceVersion(hidden, [edition]) }));
  page.blocks[2].plain_text = page.blocks[2].markdown_fragment = 'Edited';
  save();
  await assert.rejects(around(expand));
  const fresh = await pin([a]);
  engine.store.markArchived(page.source.page_id);
  await assert.rejects(around(fresh));
});

test('service and MCP reject mixed modes, invalid budgets, unpinned and out-of-group reads', async (t) => {
  const { reader, read, ids, pin, page } = fixture(t, ['First', 'Second']);
  const [a, b] = ids;
  const expand = await pin([a]);
  const args = { read_around: { expand } };
  const verify_quotes = [{ expand, quotes: [{ chunk_id: a, quote: 'First' }] }];
  const { page_id } = page.source;
  const title = await pin(['page:' + page_id]);
  const dispatch = t.mock.fn((input) => reader.expand(input));
  const server = createMcpServer(
    {},
    false,
    { expand: dispatch },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function call(input) {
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
        name: 'memory_expand',
        arguments: input,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'read-around', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  assert.deepEqual((await call(args)).result.content, (await reader.expand(args)).content);
  for (const input of [
    { ...args, ...expand },
    { ...args, verify_quotes },
    { ...args, text_offset: 0 },
    { ...args, verify_quote: 'First' },
    { ...args, include_visual_base64: false },
    ...[1023, 8193, 1024.5, '1024'].map((max_bytes) => ({ read_around: { expand, max_bytes } })),
    { read_around: { expand, direction: 'up' } },
    { read_around: { expand, anchor_chunk_id: b } },
    { read_around: { expand: { chunk_ids: [a] } } },
    { read_around: { expand: { ...expand, limit: 1 } } },
    { read_around: { expand: { ...expand, chunk_ids: [a, a] } } },
  ]) {
    await assert.rejects(read(input));
    const reply = await call(input);
    assert.ok(reply.error || reply.result?.isError);
  }
  assert.equal(dispatch.mock.callCount(), 1);
  await assert.rejects(read({ read_around: { expand: title } }));
});
