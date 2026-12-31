import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { canonicalHash } from '../dist/domain/types.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { planLinkedSupplement, planLinks } from '../dist/service/auto-read.js';

const question = 'What did Mei pack for the walk?';
const dialogue = { question, follow_clues: 'dialogue', dialogue_overviews: 'true' };
const expanded = { ...dialogue, dialogue_bytes: '8192' };
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const block = (n) => 'block:' + uuid(n);
function hit(n, detail_level, text) {
  return {
    page_id: uuid(100 + n),
    detail_level,
    trust_tier: 'human_authored',
    excerpt:
      detail_level === 'l2'
        ? text
        : '[text] ' + text + (detail_level === 'l1' ? '\n#' + uuid(n) : ''),
    expand: { chunk_ids: [block(n)], expected_version: String(n).padStart(43, 'v') },
  };
}
const transcript = 'Mei: Let’s go out.\nHugo: For a walk?\nMei: Yes, after lunch.';
const lead = hit(1, 'l2', transcript);
const preview = hit(2, 'l0', '…Mei: I packed…');
const overview = hit(3, 'l1', transcript + '\nMei: ' + 'Lunch was lovely. '.repeat(8) + '…');
const note = hit(4, 'l2', 'Showers expected.');
const turn = { chunk_id: block(2), text: 'Mei: 🥪', start: 99, end: 105 };
const passage = {
  text: note.excerpt,
  expand: note.expand,
  page_id: note.page_id,
  trust_tier: note.trust_tier,
  epistemic_status: 'fact',
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: null,
  page_last_edited_time: '2026-01-01T00:00:00Z',
};
const mixed = { turns: [turn], passages: [passage] };
const plan = (hits, bytes) => planLinks(question, { hits }, true, true, bytes).read_links;

test('extra bytes require both opt-ins, dialogue evidence and an eligible clipped pin', () => {
  const evidence = { hits: [lead, preview] };
  for (const fn of [planLinks, planLinkedSupplement])
    for (const n of [NaN, Infinity, 0, 3071, 3072.1, 8193, '4096', null])
      assert.throws(() => fn(question, evidence, true, true, n), RangeError);
  for (const [turns, overviews] of [
    [false, false],
    [false, true],
    [true, false],
  ])
    assert.deepEqual(
      planLinks(question, evidence, turns, overviews, 8192),
      planLinks(question, evidence, turns, overviews),
    );
  for (const hits of [
    [note, preview],
    [lead],
    [lead, hit(2, 'l0', 'A sandwich.')],
    [lead, { ...preview, warnings: ['review'] }],
    [lead, { ...preview, expand: { ...preview.expand, scope: 'elsewhere' } }],
    [lead, { ...preview, trust_tier: 'agent_inferred' }],
    [preview, lead],
  ])
    assert.deepEqual(plan(hits, 8192), plan(hits));
  for (const hits of [[lead, preview], [overview], [overview, preview]]) {
    const old = plan(hits);
    assert.equal(old.max_bytes, 3072);
    assert.deepEqual(plan(hits, 3072), old);
    for (const max_bytes of [3073, 5120, 8192])
      assert.deepEqual(plan(hits, max_bytes), { ...old, extend_dialogue: true, max_bytes });
  }
});

function response(links, data) {
  const body = { selection: canonicalHash(links), limited: true, passages: [], ...data };
  return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

async function prompt(t, hits) {
  const recalls = [],
    reads = [];
  let output;
  const server = createMcpServer(
    {},
    false,
    {
      recall(input) {
        recalls.push(input);
        return { hits };
      },
      expand({ read_links }) {
        reads.push(read_links);
        if (output instanceof Error) throw output;
        return response(read_links, output);
      },
    },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  let seq = 0;
  async function ask(args, data) {
    output = data;
    const id = ++seq;
    const reply = Promise.withResolvers();
    client.onmessage = (m) => {
      if (m.id === id) reply.resolve(m);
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
          'io.modelcontextprotocol/clientInfo': { name: 'dialogue-budget', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  return { ask, recalls, reads };
}

test('prompt rejects noncanonical sizes and incompatible arguments before recall', async (t) => {
  const { ask, recalls, reads } = await prompt(t, [lead, preview]);
  for (const args of [
    { question, dialogue_bytes: '8192' },
    { question, follow_clues: 'dialogue', dialogue_bytes: '3072' },
    { ...expanded, follow_clues: 'linked' },
    { ...expanded, as_of_iso: '2025-01-01T00:00:00Z' },
    ...[
      '',
      '3071',
      '8193',
      '03072',
      '4096.0',
      ' 4096',
      '4096\n',
      '+4096',
      '4e3',
      '0xfff',
      4096,
    ].map((dialogue_bytes) => ({ ...dialogue, dialogue_bytes })),
  ])
    assert.ok((await ask(args)).error, JSON.stringify(args));
  assert.equal(recalls.length, 0);
  assert.equal(reads.length, 0);
});

test('an explicit 3072 is unchanged and a non-dialogue read cannot grow', async (t) => {
  for (const hits of [
    [lead, preview],
    [note, preview],
  ]) {
    const { ask, recalls, reads } = await prompt(t, hits);
    const original = await ask(dialogue);
    assert.ifError(original.error);
    const explicit = await ask({ ...dialogue, dialogue_bytes: '3072' });
    assert.deepEqual(explicit.result, original.result);
    const longer = await ask(expanded);
    assert.ifError(longer.error);
    assert.deepEqual(longer.result.messages.slice(0, 3), original.result.messages.slice(0, 3));
    assert.deepEqual(recalls, [recalls[0], recalls[0], recalls[0]]);
    assert.equal(Object.hasOwn(recalls[0], 'dialogue_bytes'), false);
    assert.deepEqual(reads, [plan(hits), plan(hits), plan(hits, 8192)]);
    if (hits[0] === note) assert.deepEqual(longer.result, original.result);
  }
});

test('extended L0 windows can share a read with independent passages but cannot reuse pins', async (t) => {
  const skipped = hit(5, 'l2', 'A different project.');
  const hits = [{ ...lead, supporting_passages: [skipped] }, preview];
  const { ask, reads, recalls } = await prompt(t, hits);
  const links = plan(hits, 8192);
  assert.equal(links.dialogue_overviews, undefined);
  assert.deepEqual(links.skip_chunk_ids, [block(5)]);
  assert.ok((await ask(dialogue, mixed)).error);
  const valid = await ask(expanded, mixed);
  assert.ifError(valid.error);
  const { supplement } = JSON.parse(valid.result.messages[3].content.text);
  assert.deepEqual(supplement.evidence, {
    selection: canonicalHash(links),
    limited: true,
    ...mixed,
  });
  for (const bad of [
    { limited: false },
    { selection: canonicalHash(plan(hits)) },
    {
      selection: canonicalHash({
        ...links,
        sources: [lead.expand, { ...preview.expand, expected_version: 'x'.repeat(43) }],
      }),
    },
    { turns: [turn, turn] },
    { turns: [{ ...turn, chunk_id: block(5) }] },
    { turns: [{ ...turn, chunk_id: block(1) }] },
    { turns: [{ ...turn, end: 106 }] },
    { passages: [{ ...passage, expand: preview.expand }] },
    { passages: [{ ...passage, expand: skipped.expand }] },
    { passages: [{ ...passage, expand: { ...passage.expand, scope: 'elsewhere' } }] },
    { passages: [passage, passage] },
  ])
    assert.ok((await ask(expanded, { ...mixed, ...bad })).error, JSON.stringify(bad));
  assert.ok((await ask(expanded, new Error('Stale source version'))).error);
  assert.equal(reads.length, recalls.length);
  assert.deepEqual(reads.slice(1), Array(reads.length - 1).fill(links));
});

test('mixed L1 and L0 evidence respects the exact serialized UTF-8 result cap', async (t) => {
  const hits = [overview, preview];
  const { ask } = await prompt(t, hits);
  const data = {
    ...mixed,
    passages: [{ ...passage, text: '雨'.repeat(1150) }],
    turns: [turn, { ...turn, chunk_id: block(3) }],
  };
  const size = Buffer.byteLength(JSON.stringify(response(plan(hits, 8192), data)));
  assert.ok(size > 3072 && size < 8192);
  const args = { ...dialogue, dialogue_bytes: String(size) };
  const valid = await ask(args, data);
  assert.ifError(valid.error);
  assert.deepEqual(
    JSON.parse(valid.result.messages[3].content.text).supplement.evidence.turns,
    data.turns,
  );
  assert.ok((await ask({ ...args, dialogue_bytes: String(size - 1) }, data)).error);
  assert.ok(
    (
      await ask(args, {
        ...mixed,
        passages: [{ ...passage, expand: overview.expand, page_id: overview.page_id }],
        turns: data.turns,
      })
    ).error,
  );
});
