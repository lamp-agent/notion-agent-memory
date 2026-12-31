import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const question = 'When is the Cobalt MTR-752 lighthouse inspection?';
const anchor = 'Cobalt MTR-752 lighthouse inspection';
const auto = { question, follow_clues: 'auto' };
const json = (message) => JSON.parse(message.content.text);
const decode = (reply) => JSON.parse(reply.content[0].text);
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

function fixture(t, ...pages) {
  const { engine, close } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  return { engine, reader };
}

async function prompt(t, onRecall, onExpand) {
  const recall = t.mock.fn(onRecall);
  const expand = t.mock.fn(onExpand);
  const server = createMcpServer(
    {},
    false,
    { recall, expand },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function ask(args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
    };
    await client.send({
      jsonrpc: '2.0',
      id,
      method: 'prompts/get',
      params: {
        name: 'answer-from-memory',
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'auto-read', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  async function messages(args) {
    const reply = await ask(args);
    assert.ifError(reply.error);
    return reply.result.messages;
  }
  return { ask, messages, recall: recall.mock, expand: expand.mock };
}

test('only auto reads further, defaults to grouped pins and rejects historical questions before recall', async (t) => {
  const { engine, reader } = fixture(t, [anchor, 'Meet at the pier.']);
  const { ask, messages, recall, expand } = await prompt(
    t,
    (input) => engine.recall(input),
    (input) => reader.expand(input),
  );
  const as_of_iso = '2025-02-01T00:00:00Z';
  for (const args of [
    { ...auto, as_of_iso },
    { question, follow_clues: 'AUTO' },
  ])
    assert.ok((await ask(args)).error);
  assert.equal(recall.callCount(), 0);
  const plain = await messages({ question });
  assert.equal(plain.length, 3);
  assert.deepEqual(await messages({ question, follow_clues: 'false' }), plain);
  const grouped = await messages({ question, pin_sources: 'grouped', follow_clues: 'true' });
  assert.equal(grouped.length, 3);
  assert.equal(expand.callCount(), 0);
  const result = await messages(auto);
  assert.equal(recall.callCount(), 4);
  assert.equal(expand.callCount(), 1);
  assert.deepEqual(recall.calls.at(-1).arguments[0], {
    ...options,
    query: question,
    pin_sources: 'grouped',
    include_source_time: true,
    follow_clues: true,
  });
  assert.equal(result.length, 4);
  assert.deepEqual(result.slice(1, 3), grouped.slice(1));
  assert.match(result[0].content.text, /verify_quote/);
  assert.match(result[0].content.text, /supplement/i);
  assert.deepEqual(json(result[3]), {
    supplement: { status: 'read', evidence: decode(await expand.calls[0].result) },
  });
});

test('auto traces the shared code ahead of a common name and omits previously supplied full passages', async (t) => {
  const { engine, reader } = fixture(
    t,
    [anchor, 'See the notice.', 'Return by ferry.', 'Meet at 9.'],
    ['Cobalt MTR-753 lighthouse inspection', 'Checklist for MTR-753'],
    Array.from({ length: 10 }, (_, i) => 'MTR-752 route ' + i + '.'),
  );
  const { messages, recall, expand } = await prompt(
    t,
    (input) => engine.recall(input),
    (input) => reader.expand(input),
  );
  const asked_at = '2026-04-05T09:00:00-07:00';
  const q = { question, scope: '', asked_at };
  const cost = bytes(q) - bytes({ question, scope: '' });
  for (const pin_sources of ['compact', 'grouped']) {
    const before = await messages({ ...q, pin_sources, follow_clues: 'true' });
    const recalls = recall.callCount();
    const reads = expand.callCount();
    const result = await messages({ ...q, pin_sources, follow_clues: 'auto' });
    assert.equal(recall.callCount(), recalls + 1);
    assert.equal(expand.callCount(), reads + 1);
    assert.deepEqual(recall.calls.at(-1).arguments[0], {
      query: question,
      scope: '',
      pin_sources,
      follow_clues: true,
      include_source_time: true,
      reinforce: false,
      limit: 10,
      detail_level: 'auto_budget',
      max_tokens: 8192 - cost,
    });
    assert.deepEqual(json(result[1]), q);
    assert.deepEqual(result[2], before[2]);
    const { hits } = json(result[2]).evidence;
    const extras = pin_sources === 'compact' ? 'supporting_passages' : 'grouped_passages';
    assert.ok(hits.some((hit) => hit[extras]?.length));
    const shown = hits.flatMap((hit) =>
      [hit, ...(hit.supporting_passages ?? [])].flatMap((part) =>
        [part, ...(part.grouped_passages ?? [])].flatMap((entry, i) =>
          entry.detail_level === 'l2' ? [part.expand.chunk_ids[i]] : [],
        ),
      ),
    );
    const call = expand.calls.at(-1);
    const { read_around: around } = call.arguments[0];
    const pin = hits[0].expand;
    assert.deepEqual(around.expand, pin);
    assert.deepEqual(around.trace, {
      find: 'MTR-752',
      context_query: question,
      anchor_quote: anchor,
    });
    assert.equal(around.max_bytes, 3072);
    assert.deepEqual(
      around.skip_chunk_ids.toSorted(),
      shown.filter((id) => !pin.chunk_ids.includes(id)).sort(),
    );
    const reply = await call.result;
    assert.ok(bytes(reply) <= 3072);
    const evidence = decode(reply);
    assert.deepEqual(json(result[3]), { supplement: { status: 'read', evidence } });
    assert.equal(evidence.source_version, pin.expected_version);
    assert.equal(evidence.anchor_chunk_id, pin.chunk_ids[0]);
    assert.ok(evidence.chunks.length && evidence.mentions.length);
    const seen = new Set([...shown, ...pin.chunk_ids]);
    for (const item of [...evidence.chunks, ...evidence.mentions]) {
      const [id] = item.expand.chunk_ids;
      assert.equal(seen.has(id), false);
      seen.add(id);
      assert.equal(item.expand.scope, '');
    }
    for (const item of evidence.mentions) assert.match(item.text, /MTR-752 route/);
    const check = await reader.expand({ ...evidence.mentions[0].expand, verify_quote: 'MTR-752' });
    assert.equal(decode(check).quote_check.status, 'found');
  }
});

test('later page pins do not prevent tracing a name from the text after a speaker label', async (t) => {
  const original = 'Reporter: Cobalt & "harbor"';
  const q = 'What did Reporter say about Cobalt?';
  const { engine, reader } = fixture(t, [original], ['Cobalt opens on Friday.']);
  const result = await engine.recall({ ...options, query: 'Reporter', pin_sources: 'compact' });
  const lead = result.hits[0];
  const page = {
    ...lead,
    expand: { page_id: lead.page_id, expected_version: lead.expand.expected_version },
  };
  const { messages, expand } = await prompt(
    t,
    () => ({ hits: [lead, page] }),
    (input) => reader.expand(input),
  );
  const answer = await messages({ question: q, follow_clues: 'auto' });
  assert.equal(expand.callCount(), 1);
  assert.deepEqual(expand.calls[0].arguments[0].read_around.trace, {
    find: 'Cobalt',
    anchor_quote: original,
    context_query: q,
  });
  const { evidence } = json(answer[3]).supplement;
  assert.match(evidence.mentions[0].text, /Cobalt opens on Friday/);
});

test('auto restores clipped previews before spending the shared read budget on neighbors', async (t) => {
  for (const prefix of ['', 'overcast '.repeat(90)]) {
    const original = prefix + anchor + ' forecast '.repeat(80) + 'Confirmed for May.';
    const { engine, reader } = fixture(t, [original, 'Weather chart ' + '岸'.repeat(600)]);
    // Force a cached prefix or a focused preview without changing the real source or its pin.
    let max_tokens;
    const { messages, expand } = await prompt(
      t,
      (input) => engine.recall({ ...input, max_tokens }),
      (input) => reader.expand(input),
    );
    for (max_tokens of [900, 1350]) {
      const result = await messages(auto);
      const [hit] = json(result[2]).evidence.hits;
      assert.equal(hit.detail_level, max_tokens === 900 ? 'l0' : 'l1');
      assert.doesNotMatch(hit.excerpt, /Confirmed for May/);
      const { read_around } = expand.calls.at(-1).arguments[0];
      assert.deepEqual(read_around.restore_chunk_ids, hit.expand.chunk_ids);
      assert.equal(read_around.trace, undefined);
      const { evidence } = json(result[3]).supplement;
      assert.equal(evidence.restored.length, 1);
      assert.deepEqual(evidence.restored[0].expand, hit.expand);
      assert.ok(evidence.restored[0].text.includes(original));
      assert.deepEqual(evidence.chunks, []);
      assert.equal(evidence.limited, true);
    }
  }
});

test('an empty result or unusable first selector skips auto reading without replacing the lead', async (t) => {
  const { engine } = fixture(t, [anchor], ['Cobalt lighthouse']);
  const {
    hits: [hit, next],
  } = await engine.recall({ ...options, query: question, pin_sources: 'grouped' });
  let hits;
  const { messages, expand } = await prompt(
    t,
    () => ({ hits }),
    () => assert.fail('unexpected read'),
  );
  const { chunk_ids, expected_version } = hit.expand;
  for (const patch of [
    null,
    { warnings: ['flagged'] },
    { expand: { page_id: hit.page_id, expected_version } },
    { expand: { chunk_ids } },
    { expand: { chunk_ids: ['asset:' + hit.page_id], expected_version } },
    { expand: { chunk_ids: [...chunk_ids, ...chunk_ids], expected_version } },
    { expand: { chunk_ids: ['block:invalid'], expected_version } },
  ]) {
    hits = patch ? [{ ...hit, ...patch }, next] : [];
    const result = await messages(auto);
    assert.equal(result.length, 4);
    assert.deepEqual(json(result[2]), { evidence: { hits } });
    const { supplement } = json(result[3]);
    assert.equal(supplement.status, 'skipped');
    assert.ok(typeof supplement.reason === 'string' && supplement.reason.length);
    assert.ok(!('evidence' in supplement));
  }
  assert.equal(expand.callCount(), 0);
});

test('auto propagates failed and stale reads as prompt errors without retries or partial evidence', async (t) => {
  const { engine, reader } = fixture(t, [anchor]);
  const evidence = await engine.recall({ ...options, query: question, pin_sources: 'grouped' });
  const page = engine.store.getPage(evidence.hits[0].page_id);
  page.blocks[0].plain_text = page.blocks[0].markdown_fragment = 'Updated';
  page.source.content_hash = sha(JSON.stringify(page.blocks));
  engine.store.upsertPage(page);
  const { chunk_ids, expected_version } = evidence.hits[0].expand;
  const response = (fields) => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          source_version: expected_version,
          anchor_chunk_id: chunk_ids[0],
          chunks: [],
          limited: false,
          ...fields,
        }),
      },
    ],
  });
  for (const read of [
    (input) => reader.expand(input),
    async () => {
      throw new Error('read failed');
    },
    () => ({ ...response({}), isError: true }),
    () => response({ source_version: 'x'.repeat(43) }),
    () => response({ anchor_chunk_id: 'block:' + page.source.page_id }),
    () => response({ chunks: [{ text: '岸'.repeat(1024) }] }),
  ]) {
    const { ask, recall, expand } = await prompt(t, () => evidence, read);
    const reply = await ask(auto);
    assert.ok(reply.error);
    assert.equal(reply.result, undefined);
    assert.equal(recall.callCount(), 1);
    assert.equal(expand.callCount(), 1);
  }
});

test('a decorated name cannot invalidate the automatic neighboring reply', async (t) => {
  const { engine, reader } = fixture(t, ['Cobalt inspection', 'Meet by the pier on Friday.']);
  const recall = () => engine.recall({ ...options, pin_sources: 'compact', query: 'Cobalt' });
  const page = engine.store.getPage((await recall()).hits[0].page_id);
  page.blocks[0].markdown_fragment = '**Cobalt** inspection';
  page.source.content_hash = sha(JSON.stringify(page.blocks));
  engine.store.upsertPage(page);
  const hit = (await recall()).hits[0];
  assert.match(hit.excerpt, /\*\*Cobalt\*\*/);
  const { messages, expand } = await prompt(
    t,
    () => ({ hits: [hit] }),
    (p) => reader.expand(p),
  );
  const reply = await messages({
    question: 'When is the Cobalt inspection?',
    follow_clues: 'auto',
    pin_sources: 'compact',
  });
  assert.equal(expand.callCount(), 1);
  const { supplement } = json(reply[3]);
  assert.equal(supplement.status, 'read');
  assert.match(supplement.evidence.chunks[0].text, /Friday/);
});
test('a narrow prefix in a wide bilingual note can be truncated without ellipses', async (t) => {
  const original = 'Cobalt ' + 'a'.repeat(151) + '岸'.repeat(220);
  const { engine, reader } = fixture(t, [original]);
  const hit = (
    await engine.recall({ ...options, pin_sources: 'compact', query: 'Cobalt', detail_level: 'l1' })
  ).hits[0];
  assert.doesNotMatch(hit.excerpt, /岸|…/);
  const { messages } = await prompt(
    t,
    () => ({ hits: [hit] }),
    (p) => reader.expand(p),
  );
  const reply = await messages(auto);
  assert.match(json(reply[3]).supplement.evidence.restored[0].text, /岸/);
});

async function grouped(t) {
  const pages = [
    ['At the lantern studio, which order is ready?', 'The first one.', 'Lantern studio orders.'],
    ['Blue notebook', 'Use the river entrance.', 'Packing notes.'],
    ['Extra details', 'Try Monday.', 'An unrelated note.'],
  ];
  const { engine, close, positions } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const hits = [];
  for (let i = 0; i < pages.length; i++) {
    const chunk_ids = [...positions]
      .filter(([, p]) => p.session === i && p.turn !== 1)
      .map(([id]) => 'block:' + id);
    const {
      source_version,
      chunks: [head, tail],
    } = decode(await reader.expand({ chunk_ids }));
    const part = (x) => ({ detail_level: 'l2', excerpt: x.text });
    hits.push({
      page_id: head.page_id,
      trust_tier: head.trust_tier,
      ...part(head),
      grouped_passages: [part(tail)],
      expand: { chunk_ids, expected_version: source_version },
    });
  }
  return { reader, hits };
}

test('auto keeps both page identities and reply windows in one supplemental result', async (t) => {
  const { hits, reader } = await grouped(t);
  const { messages, expand } = await prompt(
    t,
    () => ({ hits }),
    (args) => reader.expand(args),
  );
  const reply = await messages(auto);
  const { evidence } = json(reply[3]).supplement;
  assert.equal(expand.callCount(), 1);
  const { read_around } = expand.calls[0].arguments[0];
  assert.deepEqual(read_around.expand, hits[0].expand);
  assert.deepEqual(read_around.secondary, hits[1].expand);
  assert.deepEqual(
    read_around.skip_chunk_ids,
    hits.slice(1).flatMap((x) => x.expand.chunk_ids),
  );
  assert.equal(evidence.page_id, hits[0].page_id);
  assert.equal(evidence.secondary.page_id, hits[1].page_id);
  assert.match(evidence.chunks[0].text, /The first one/);
  assert.match(evidence.secondary.chunks[0].text, /river entrance/);
  const extra = evidence.secondary.chunks[0];
  const check = decode(await reader.expand({ ...extra.expand, verify_quote: 'river entrance' }));
  assert.equal(check.chunks[0].page_id, hits[1].page_id);
  assert.equal(check.chunks[0].text, extra.text);
});

test('secondary planning skips incomplete or mismatched groups without changing the primary', async (t) => {
  const {
    hits: [lead, b, c],
  } = await grouped(t);
  const { planRead } = await import('../dist/service/auto-read.js');
  const pick = (...rest) => planRead(question, { hits: [lead, ...rest] }).read_around;
  for (const change of [
    { page_id: lead.page_id },
    { page_id: '' },
    { page_id: undefined },
    { trust_tier: 'internal' },
    { warnings: ['review'] },
    { has_more: true },
    { grouped_passages: [] },
    { grouped_passages: [{ ...b.grouped_passages[0], warnings: ['review'] }] },
    { grouped_passages: [{ ...b.grouped_passages[0], detail_level: 'l1' }] },
    { expand: { ...b.expand, scope: 'other' } },
    { expand: { ...b.expand, include_history: true } },
    { expand: { ...b.expand, chunk_ids: [b.expand.chunk_ids[0], lead.expand.chunk_ids[1]] } },
  ]) {
    const amended = { ...b, ...change };
    assert.equal(pick(amended).secondary, undefined);
    const chosen = pick(amended, c);
    assert.deepEqual(chosen.expand, lead.expand);
    assert.deepEqual(chosen.secondary, c.expand);
  }
});

test('auto rejects unrequested, empty, wrong-page or mismatched secondary receipts', async (t) => {
  const { hits, reader } = await grouped(t);
  for (const change of [
    { page_id: hits[2].page_id },
    { page_id: '' },
    { page_id: hits[0].page_id },
    { anchor_chunk_id: hits[1].expand.chunk_ids[1] },
    { source_version: 'x'.repeat(43) },
    { chunks: [] },
    null,
  ]) {
    const { ask, expand } = await prompt(
      t,
      () => ({ hits: change ? hits : [hits[0]] }),
      async (args) => {
        const value = decode(await reader.expand(args));
        value.secondary = { ...value.secondary, ...change };
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      },
    );
    assert.ok((await ask(auto)).error, JSON.stringify(change));
    assert.equal(expand.callCount(), 1);
  }
});

test('invalid secondary dates produce ordinary schema failures', async () => {
  const { aroundRequest } = await import('../dist/service/read-around.js');
  const pin = (x) => ({ chunk_ids: [x], expected_version: 'a'.repeat(43) });
  for (const field of ['expand', 'secondary']) {
    const read_around = { expand: pin('a'), secondary: pin('b') };
    read_around[field].as_of_iso = 'n/a';
    assert.equal(aroundRequest.safeParse({ read_around }).success, false);
  }
});
