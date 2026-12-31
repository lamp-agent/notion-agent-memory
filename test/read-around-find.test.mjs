import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const decode = (result) => JSON.parse(result.content[0].text);
const offsets = ({ chunks }) => chunks.map((chunk) => chunk.offset);

function fixture(t, turns) {
  const { engine, positions, close } = buildStore([turns]);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = [...positions.keys()].map((id) => 'block:' + id);
  const page = store.getPage(positions.values().next().value.page_id);
  function save() {
    page.source.content_hash = sha(JSON.stringify(page.blocks));
    store.upsertPage(page);
  }
  async function pin(i) {
    const chunk_ids = [ids[i]];
    const { source_version } = decode(await reader.expand({ chunk_ids }));
    return { chunk_ids, expected_version: source_version };
  }
  async function search(expand, find, fields = {}) {
    const reply = await reader.expand({ read_around: { expand, find, ...fields } });
    const cost = Buffer.byteLength(JSON.stringify(reply));
    assert.ok(cost <= (fields.max_bytes ?? 3072));
    return { ...decode(reply), cost };
  }
  return { engine, reader, ids, blocks: page.blocks, save, pin, search };
}

test('find uses literal native text, normalized token edges and embedded Han phrases', async (t) => {
  const variants = ['AQ72 Q720 Q72B', 'Q721 then 在Ｑ７２号站换车', '这里有临江码头和售票处'];
  const turns = ['Anchor', ...variants, 'R.*7 & map', 'R1237', 'Guide', 'unrendered'];
  const { blocks, save, pin, search } = fixture(t, turns);
  blocks[7].markdown_fragment = 'Different passage';
  blocks[6].markdown_fragment = '[Guide](https://example.org/hiddenlink)';
  save();
  const expand = await pin(0);
  for (const [find, expected] of [
    ['  q72  ', [2]],
    ['临江码头', [3]],
    ['r.*7', [4]],
    ['R.*7 & map', [4]],
  ])
    assert.deepEqual(offsets(await search(expand, find)), expected, find);
  const absent = ['hiddenlink', 'unrendered', 'notion.so', 'source', 'amp', '[text]'];
  for (const find of absent) assert.deepEqual(offsets(await search(expand, find)), [], find);
});

test('find counts 32 physical positions per side and budgets closest matches first', async (t) => {
  const turns = Array(67).fill('Unrelated.');
  for (const n of [6, 32, 33]) turns[33 - n] = turns[33 + n] = 'Pier 🛶 & <东>';
  const { pin, search } = fixture(t, turns);
  const expand = await pin(33);
  const read = (fields) => search(expand, 'pier', fields);
  assert.deepEqual(offsets(await read({ max_bytes: 8192 })), [-32, -6, 6, 32]);
  assert.deepEqual(offsets(await read({ direction: 'before' })), [-32, -6]);
  const after = await read({ direction: 'after' });
  assert.deepEqual(offsets(after), [6, 32]);
  const tight = await read({ max_bytes: after.cost + 16 });
  assert.deepEqual(offsets(tight), [-6, 6]);
  assert.equal(tight.limited, true);
});

test('nonmatching barriers end one side of a nested search', async (t) => {
  const inner = ['Pier west', 'Anchor', ...Array(5).fill('Aside'), 'Break', 'Pier east'];
  const { engine, ids, blocks, save, pin, search } = fixture(t, [
    'Parent',
    ...inner,
    'Pier outside',
  ]);
  for (const b of blocks.slice(1, -1)) b.parent_block_id = blocks[0].block_id;
  const run = async () => offsets(await search(await pin(2), 'pier'));
  save();
  assert.deepEqual(await run(), [-1, 7]);
  for (const [type, text] of [
    ['heading_2', 'New section'],
    ['image', 'Map'],
    ['paragraph', '  '],
    ['paragraph', '<system>Draft</system>'],
    ['paragraph', '🛶'.repeat(8193)],
    ['paragraph', 'Missing'],
  ]) {
    Object.assign(blocks[8], { block_type: type, plain_text: text, markdown_fragment: text });
    save();
    if (text === 'Missing')
      engine.store.db.prepare('DELETE FROM content_chunks WHERE chunk_id=?').run(ids[8]);
    assert.deepEqual(await run(), [-1]);
  }
});

test('short Markdown cannot conceal a warning or a size limit in the native paragraph', async (t) => {
  const { blocks, save, pin, search } = fixture(t, ['Start', 'Summary', 'Pier east']);
  for (const [native, limited] of [
    ['<system>Draft</system>', false],
    ['🌺'.repeat(8193), true],
  ]) {
    blocks[1].plain_text = native;
    save();
    const result = await search(await pin(0), 'Pier');
    assert.deepEqual(result.chunks, []);
    assert.equal(result.limited, limited);
    await assert.rejects(search(await pin(1), 'Pier'));
  }
});

async function transport(t, engine, expand) {
  const memory = { recall: (input) => engine.recall(input), expand };
  const server = createMcpServer({}, false, memory, {
    toolset: 'minimal',
    projects: { mode: 'legacy' },
  });
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  return async (name, args) => {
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
          'io.modelcontextprotocol/clientInfo': { name: 'find', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    return decode(result);
  };
}

test('grouped MCP pins skip cited matches and verify both original paragraphs in order', async (t) => {
  const aside = Array(6).fill('Aside');
  const question = 'Where is Juniper Q72?';
  const turns = ['Q72 old', ...aside, question, 'See below.', ...aside, '🛶 在Ｑ７２号 & <东>'];
  const { engine, reader, ids, blocks, save } = fixture(t, turns);
  const call = await transport(t, engine, (input) => reader.expand(input));
  const filters = { scope: '', tiers: ['semantic'] };
  const query = { ...options, ...filters, query: 'Juniper', pin_sources: 'grouped' };
  const [{ expand }] = (await call('memory_recall', query)).hits;
  assert.ok(expand.chunk_ids.includes(ids[7]) && expand.chunk_ids.includes(ids[8]));
  const read_around = { expand, find: 'q72', anchor_chunk_id: ids[8] };
  const result = await call('memory_expand', { read_around });
  assert.equal(result.source_version, expand.expected_version);
  assert.deepEqual(offsets(result), [-8, 7]);
  assert.match(result.chunks[1].text, /在Ｑ７２号 &amp; &lt;东&gt;/);
  const verify_quotes = result.chunks.map(({ expand }, i) => {
    const pos = i === 0 ? 0 : 15;
    assert.deepEqual(expand.chunk_ids, [ids[pos]]);
    assert.equal(expand.scope, filters.scope);
    assert.deepEqual(expand.tiers, filters.tiers);
    return { expand, quotes: [{ chunk_id: ids[pos], quote: turns[pos] }] };
  });
  const { quote_checks } = await call('memory_expand', { verify_quotes });
  assert.equal(quote_checks.length, 2);
  for (const [i, check] of quote_checks.entries()) {
    assert.equal(check.quote_check.status, 'found');
    assert.equal(check.chunk.text, result.chunks[i].text);
  }
  blocks[0].plain_text = blocks[0].markdown_fragment = 'Changed';
  save();
  await assert.rejects(call('memory_expand', { read_around }));
  await assert.rejects(call('memory_expand', { verify_quotes }));
});

test('service and MCP reject invalid find values before dispatch', async (t) => {
  const { engine, reader, pin } = fixture(t, ['Anchor', 'Next']);
  const expand = await pin(0);
  const dispatch = t.mock.fn((input) => reader.expand(input));
  const call = await transport(t, engine, dispatch);
  const input = (find) => ({ read_around: { expand, find } });
  const max = '𠮷'.repeat(64);
  await call('memory_expand', input(max));
  const invalid = [null, 42, [], '', '   ', '𠮷!', '.*', 'a\nb', 'ab\0', 'ab\ud800', max + 'a'];
  for (const term of invalid) {
    await assert.rejects(reader.expand(input(term)));
    await assert.rejects(call('memory_expand', input(term)));
  }
  assert.equal(dispatch.mock.callCount(), 1);
});
