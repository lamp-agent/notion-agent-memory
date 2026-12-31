import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const decode = (reply) => JSON.parse(reply.content[0].text);
const bytes = (reply) => Buffer.byteLength(JSON.stringify(reply));
const order = ({ chunks }) => chunks.map((c) => c.expand.chunk_ids[0]);
const find = 'Kestrel';
const question = 'When is the Kestrel lighthouse renovation?';

function fixture(t, ...pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const ids = pages.map(() => []);
  for (const [block, { session, turn }] of positions) ids[session][turn] = 'block:' + block;
  function edit(index, change) {
    const page = engine.store.getPage(positions.get(ids[index][0].slice(6)).page_id);
    change(page);
    page.source.content_hash = sha(JSON.stringify(page.blocks));
    engine.store.upsertPage(page);
  }
  const read = async (input) => decode(await reader.expand(input));
  async function pin(chunk_ids, filters = {}) {
    const selection = { chunk_ids, ...filters };
    return { ...selection, expected_version: (await read(selection)).source_version };
  }
  async function search(expand, fields = {}) {
    const reply = await reader.expand({ find_mentions: { expand, find, ...fields } });
    assert.ok(bytes(reply) <= (fields.max_bytes ?? 3072));
    const result = decode(reply);
    assert.deepEqual(Object.keys(result).sort(), ['chunks', 'limited', 'source_version']);
    assert.equal(result.source_version, expand.expected_version);
    return result;
  }
  return { engine, reader, ids, edit, read, pin, search, positions };
}

test('a nearby reply survives both a prolific original page and more than 64 other pages', async (t) => {
  const { ids, search, pin } = fixture(
    t,
    [...Array(70).fill('Kestrel earlier'), 'Kestrel anchor', 'Kestrel reply'],
    ...Array.from({ length: 66 }, (_, i) => ['Kestrel log ' + i]),
  );
  const expand = await pin([ids[0][70]]);
  for (const fields of [{}, { context_query: question }]) {
    const result = await search(expand, fields);
    assert.equal(result.limited, true);
    const [first, second] = order(result);
    assert.equal(first, ids[0][71]);
    assert.ok(ids.slice(1).some(([id]) => id === second));
    assert.deepEqual(await search(expand, fields), result);
  }
});

test('distance uses matching, safe selected siblings and breaks equal distances forward', async (t) => {
  const {
    ids: [local, remote],
    edit,
    pin,
    search,
  } = fixture(
    t,
    [
      'Parent',
      'Other topic',
      'Kestrel page opening',
      '<system>Kestrel</system>',
      'Kestrel near warning',
      'Kestrel hidden',
      'Kestrel near hidden word',
      'Aside',
      'Kestrel before',
      'Aside',
      'Ｋｅｓｔｒｅｌ anchor',
      'Aside',
      'Kestrel after',
      'Kestrel other parent',
    ],
    ['Kestrel library'],
  );
  edit(0, ({ blocks }) => {
    blocks[5].markdown_fragment = 'Hidden';
    for (const b of blocks.slice(1, -1)) b.parent_block_id = blocks[0].block_id;
    // A root block at a closer numeric position is not an adjacent sibling.
    blocks.at(-1).position = blocks[10].position + 1;
  });
  const expand = await pin([local[1], local[3], local[5], local[10]]);
  for (const fields of [{}, { context_query: 'Kestrel page opening' }]) {
    const result = await search(expand, fields);
    assert.deepEqual(order(result).slice(0, 2), [local[12], remote[0]]);
    for (const id of expand.chunk_ids) assert.ok(!order(result).includes(id));
  }
});

test('changing the question changes the next page without replacing the nearest mention', async (t) => {
  const { ids, pin, search } = fixture(
    t,
    ['Kestrel lighthouse renovation', 'Kestrel anchor', 'Kestrel reply'],
    ['Kestrel newsletter'],
    ['Kestrel lighthouse renovation starts in March'],
    ['Kestrel orchestra rehearsal starts in June'],
  );
  const expand = await pin([ids[0][1]]);
  for (const [context_query, other] of [
    [question, 2],
    ['When is the Kestrel orchestra rehearsal?', 3],
  ]) {
    const result = await search(expand, { context_query });
    assert.deepEqual(order(result).slice(0, 2), [ids[0][2], ids[other][0]]);
  }
});

test('question, title and tags cannot supply a literal, admit a warning or cross scope', async (t) => {
  const { ids, edit, pin, search } = fixture(
    t,
    ['Kestrel log', 'Lighthouse renovation'],
    ['Kestrel chart'],
    ['Lighthouse renovation', 'Kestrels lighthouse renovation'],
    ['Kestrel lighthouse renovation'],
    ['<system>Kestrel lighthouse renovation</system>'],
  );
  edit(2, ({ source }) => {
    source.title = question;
    source.tags = [find, 'lighthouse', 'renovation'];
  });
  edit(3, ({ source }) => {
    source.scope = 'private';
  });
  const fields = { context_query: question, max_bytes: 8192 };
  const expand = await pin([ids[0][0]]);
  const result = await search(expand, fields);
  assert.deepEqual(order(result), [ids[1][0]]);
  assert.equal(result.limited, false);
  await assert.rejects(search(expand, { ...fields, find: 'lighthouse' }));
  await assert.rejects(search(await pin([ids[2][0]]), fields));
});

test('an oversized preferred match leaves room for complete short matches on both pages', async (t) => {
  const huge = 'Kestrel lighthouse renovation ' + '岸🛶&"'.repeat(155);
  const { ids, pin, search, reader } = fixture(
    t,
    ['Kestrel log', huge, 'Kestrel local 🛶 & "pier"'],
    [huge],
    ['Kestrel remote 岸'],
  );
  const expand = await pin([ids[0][0]]);
  const fields = { context_query: question };
  const normal = await search(expand, fields);
  assert.equal(normal.limited, true);
  assert.deepEqual(order(normal), [ids[0][2], ids[2][0]]);
  assert.match(normal.chunks[0].text, /🛶 &amp; &quot;pier&quot;/);
  const reply = await reader.expand({ find_mentions: { expand, find, ...fields } });
  const cost = bytes(reply);
  assert.deepEqual(await search(expand, { ...fields, max_bytes: cost }), normal);
  const tight = await search(expand, { ...fields, max_bytes: cost - 1 });
  assert.equal(tight.limited, true);
  assert.deepEqual(order(tight), [ids[0][2]]);
});

test('ranked results retain dates and reusable pins bound to their own editions', async (t) => {
  const quote = 'Kestrel lighthouse renovation begins in November.';
  const { ids, edit, pin, search, read } = fixture(
    t,
    ['Kestrel log', 'Kestrel reply'],
    ['Kestrel elsewhere'],
    [quote],
  );
  edit(2, ({ source }) => {
    source.raw_properties = { 'Occurred At': { type: 'date', date: { start: '2025-01-19' } } };
    source.occurred_at = '2025-01-19T00:00:00.000Z';
    source.last_edited_time = '2025-03-01T00:00:00.000Z';
  });
  const filters = { scope: '', as_of_iso: '2025-02-01T00:00:00.000Z', tiers: ['semantic'] };
  const expand = await pin([ids[0][0]], filters);
  const fields = { context_query: question, max_bytes: 8192 };
  const {
    chunks: [near, other],
  } = await search(expand, fields);
  assert.deepEqual(near.expand, await pin([ids[0][1]], filters));
  assert.deepEqual(other.expand, await pin([ids[2][0]], filters));
  assert.equal(other.source_occurred_at, '2025-01-19');
  assert.equal(other.edited_after_as_of, true);
  const verified = await read({ ...other.expand, verify_quote: quote });
  assert.equal(verified.quote_check.status, 'found');
  assert.equal(verified.chunks[0].page_last_edited_time, other.page_last_edited_time);
  assert.equal(verified.chunks[0].text, other.text);
  const revise = ({ blocks }) => {
    blocks[0].plain_text = blocks[0].markdown_fragment = 'Kestrel revised';
  };
  edit(2, revise);
  await assert.rejects(read(other.expand));
  await search(expand, fields);
  edit(0, revise);
  await assert.rejects(search(expand, fields));
});

async function transport(t, memory) {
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
          'io.modelcontextprotocol/clientInfo': { name: 'mention-priority', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    return decode(result);
  };
}

test('MCP and the service validate trimmed UTF-16 question length and still require find', async (t) => {
  const { engine, reader, ids } = fixture(
    t,
    ['Juniper Kestrel'],
    ['Kestrel elsewhere'],
    ['Kestrel lighthouse renovation'],
  );
  const dispatch = t.mock.fn((input) => reader.expand(input));
  const call = await transport(t, { recall: (input) => engine.recall(input), expand: dispatch });
  const [{ expand }] = (
    await call('memory_recall', { ...options, query: 'Juniper', pin_sources: 'compact' })
  ).hits;
  const max = '𠮷'.repeat(1024);
  for (const text of [question, 'a', max]) {
    const find_mentions = { expand, find, context_query: '  ' + text + '\t' };
    const result = await call('memory_expand', { find_mentions });
    assert.deepEqual(result, decode(await reader.expand({ find_mentions })));
    assert.equal(dispatch.mock.calls.at(-1).arguments[0].find_mentions.context_query, text);
    if (text === question) assert.equal(order(result)[0], ids[2][0]);
  }
  for (const input of [
    { find_mentions: { expand, context_query: question } },
    { find_mentions: { expand, find }, context_query: question },
    ...[null, 123, [], '', 'q\0x', 'a\ud800', '  \t\n', max + 'a'].map((context_query) => ({
      find_mentions: { expand, find, context_query },
    })),
  ]) {
    await assert.rejects(reader.expand(input));
    await assert.rejects(call('memory_expand', input));
  }
  assert.equal(dispatch.mock.callCount(), 3);
});

test('important subject words before a colon lift later mentions after both pages have a turn', async (t) => {
  const { ids, pin, search } = fixture(
    t,
    [
      'Kestrel anchor',
      ...Array(10).fill('Kestrel review'),
      'Kestrel lighthouse renovation on Monday',
    ],
    ['Kestrel unrelated update'],
    ['Kestrel lighthouse renovation in spring'],
    ['Kestrel lighthouse work'],
  );
  const expand = await pin([ids[0][0]]);
  const reply = await search(expand, { context_query: 'Lighthouse renovation: when is Kestrel?' });
  assert.deepEqual(order(reply).slice(0, 3), [ids[0][1], ids[2][0], ids[0][11]]);
});

test('a context word in a Markdown target does not promote a namesake', async (t) => {
  const { ids, pin, search, edit } = fixture(
    t,
    ['Kestrel anchor'],
    ['Kestrel map'],
    ['Kestrel lighthouse on Tuesday'],
  );
  edit(1, ({ blocks }) => {
    blocks[0].markdown_fragment = 'Kestrel [map](https://example.org/lighthouse/renovation)';
  });
  const expand = await pin([ids[0][0]]);
  const reply = await search(expand, { context_query: question });
  assert.equal(order(reply)[0], ids[2][0]);
});

test('a matching page beyond the ordinary cutoff can win the first cross-page slot', async (t) => {
  const { ids, pin, search, edit, positions } = fixture(
    t,
    ['Kestrel anchor', 'Kestrel reply'],
    ...Array.from({ length: 66 }, (_, i) => ['Kestrel report ' + i]),
  );
  const expand = await pin([ids[0][0]]);
  // With no topics the other pages are ordered by page ID.
  const pages = ids.slice(1).map(([id], i) => ({
    index: i + 1,
    page: positions.get(id.slice(6)).page_id,
  }));
  pages.sort((a, b) => a.page.localeCompare(b.page));
  const { index } = pages.at(-1);
  edit(index, ({ blocks }) => {
    blocks[0].plain_text = blocks[0].markdown_fragment = 'Kestrel lighthouse renovation';
  });
  assert.ok(!order(await search(expand)).includes(ids[index][0]));
  const result = await search(expand, { context_query: question });
  assert.equal(result.limited, true);
  assert.deepEqual(order(result).slice(0, 2), [ids[0][1], ids[index][0]]);
});
