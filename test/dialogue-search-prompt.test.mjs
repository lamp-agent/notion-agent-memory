import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { canonicalHash } from '../dist/domain/types.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { planLinkedSupplement, planLinks } from '../dist/service/auto-read.js';
import { citation } from '../dist/service/evidence.js';

const question = 'What did Jo pack for the ferry?';
const extended = {
  question,
  follow_clues: 'dialogue',
  dialogue_overviews: 'true',
  dialogue_bytes: '8192',
};
const search = { ...extended, search_dialogues: 'true' };
const uuid = (n) => 'abcdef00-0000-4000-8000-' + String(n).padStart(12, '0');
const page = (n) => uuid(100 + n);
const block = (n) => 'block:' + uuid(n);
const alias = (id) => id.toUpperCase().replaceAll('-', '');
const pin = (n) => ({
  chunk_ids: [block(n)],
  expected_version: String(n).padStart(43, 'v'),
  scope: 'trip',
});
function hit(n, excerpt, detail_level = 'l2') {
  return {
    page_id: page(n),
    detail_level,
    trust_tier: 'human_authored',
    excerpt:
      detail_level === 'l2'
        ? excerpt
        : '[text] ' + excerpt + (detail_level === 'l1' ? '\n#' + uuid(n) : ''),
    expand: pin(n),
  };
}
const chat = 'Jo: Pack now?\nLin: For the ferry?\nJo: Yes, please.';
const lead = hit(1, chat);
const preview = hit(2, '…Jo: I brought…', 'l0');
const overview = hit(3, chat + '\nLin: ' + 'The harbor is lovely. '.repeat(6) + '…', 'l1');
const hits = [lead, preview, overview];
const links = (hits, bytes = 8192) =>
  planLinks(question, { hits }, true, true, bytes, true).read_links;

function passage(n, text) {
  return {
    page_id: page(n),
    trust_tier: 'human_authored',
    epistemic_status: 'fact',
    valid_from: '2026-01-01T00:00:00Z',
    valid_until: null,
    page_last_edited_time: '2026-01-01T00:00:00Z',
    text,
    expand: pin(n),
  };
}
function match(n, text = 'Jo: 🥪', start = 0) {
  return { ...passage(n, text), start, end: start + [...text].length };
}

test('only eligible extended reads covering every primary page can search other conversations', () => {
  for (const views of [[lead, preview], [overview], hits]) {
    for (const bytes of [3073, 8192]) {
      const before = planLinks(question, { hits: views }, true, true, bytes).read_links;
      assert.equal(before.extend_dialogue, true);
      assert.deepEqual(links(views, bytes), { ...before, search_dialogues: true });
    }
  }
  for (const flags of [
    [false, true, 8192],
    [true, false, 8192],
    [true, true, 3072],
  ]) {
    const args = [question, { hits }, ...flags];
    assert.deepEqual(planLinkedSupplement(...args, true), planLinkedSupplement(...args));
  }
  for (const views of [
    [lead],
    [hit(1, 'A ferry ticket.'), preview],
    [...hits, { ...hit(4, 'Elsewhere'), expand: { ...pin(4), scope: 'other' } }],
    [...hits, { ...hit(4, 'Private'), trust_tier: 'agent_inferred' }],
    [...hits, { ...hit(4, 'Again'), page_id: alias(page(1)) }],
    [...hits, { ...hit(4, 'Invalid'), page_id: 'invalid' }],
    [...hits, ...Array.from({ length: 8 }, (_, i) => hit(i + 4, 'More notes.'))],
  ]) {
    const args = [question, { hits: views }, true, true, 8192];
    assert.deepEqual(planLinkedSupplement(...args, true), planLinkedSupplement(...args));
  }
});

async function connect(t, views = hits) {
  const recalls = [],
    reads = [];
  let result;
  const server = createMcpServer(
    {},
    false,
    {
      recall(input) {
        recalls.push(input);
        return { hits: views };
      },
      expand({ read_links }) {
        reads.push(read_links);
        const body = {
          selection: canonicalHash(read_links),
          limited: true,
          passages: [],
          ...result,
        };
        return { content: [{ type: 'text', text: JSON.stringify(body) }] };
      },
    },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function ask(data, args = search) {
    result = data;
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
          'io.modelcontextprotocol/clientInfo': { name: 'dialogue-search', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  async function messages(data, args) {
    const reply = await ask(data, args);
    assert.ifError(reply.error);
    return reply.result.messages;
  }
  async function reject(data, args) {
    const reply = await ask(data, args);
    assert.ok(reply.error, JSON.stringify({ data, args }));
    assert.equal(reply.result, undefined);
  }
  return { messages, reject, recalls, reads };
}

test('search requires explicit compatible prompt arguments before recall', async (t) => {
  const { reject, recalls, reads } = await connect(t);
  for (const args of [
    { question, search_dialogues: 'true' },
    { ...search, dialogue_overviews: undefined },
    { ...search, as_of_iso: '2026-01-01T00:00:00Z' },
    ...[undefined, 'false', 'true', 'linked', 'auto'].map((follow_clues) => ({
      ...search,
      follow_clues,
    })),
    ...[undefined, '3072', '8193', '03073', '4096.0', 4096].map((dialogue_bytes) => ({
      ...search,
      dialogue_bytes,
    })),
    ...[true, 'false', 'TRUE', ' true', ''].map((search_dialogues) => ({
      ...search,
      search_dialogues,
    })),
  ])
    await reject({}, args);
  assert.deepEqual(recalls, []);
  assert.deepEqual(reads, []);
});

test('one bound read adds citation guidance only for returned matches and preserves prior evidence', async (t) => {
  const { messages, reject, recalls, reads } = await connect(t);
  const before = await messages({}, extended);
  const after = await messages({}, { ...search, dialogue_bytes: '3073' });
  assert.deepEqual(after.slice(0, 3), before.slice(0, 3));
  assert.doesNotMatch(after[0].content.text, /dialogue_matches/);
  const dialogue_matches = [
    match(5, 'Jo: 🥪', 8187),
    match(6, '乔：带了水。\n  \n林：谢谢！'),
    match(7),
  ];
  const mixed = {
    dialogue_matches,
    passages: [passage(4, 'High tide.')],
    turns: [{ chunk_id: block(2), text: 'Jo: 🥪', start: 0, end: 5 }],
    excerpt: match(3, 'Lin: The harbor is lovely.'),
  };
  const result = await messages(mixed);
  assert.match(
    result[0].content.text,
    /supplement\.evidence\.dialogue_matches.*own single-block expand.*verify.*start as text_offset/i,
  );
  assert.match(result[0].content.text, /supplement\.evidence\.turns/);
  assert.deepEqual(result.slice(1, 3), before.slice(1, 3));
  assert.deepEqual(JSON.parse(result[3].content.text).supplement.evidence, {
    selection: canonicalHash(links(hits)),
    limited: true,
    ...mixed,
  });
  assert.deepEqual(reads, [
    planLinks(question, { hits }, true, true, 8192).read_links,
    links(hits, 3073),
    links(hits),
  ]);
  assert.deepEqual(recalls, [recalls[0], recalls[0], recalls[0]]);
  assert.equal(Object.hasOwn(recalls[0], 'search_dialogues'), false);
  await reject({ dialogue_matches }, extended);
  const fallback = await connect(t, [...hits, { ...hit(8, 'A flag'), warnings: ['review'] }]);
  assert.deepEqual(await fallback.messages({}), await fallback.messages({}, extended));
  await fallback.reject({ dialogue_matches });
});

test('new windows cannot reuse selected, skipped or returned blocks or pages', async (t) => {
  const views = [
    { ...lead, has_more: true, supporting_passages: [hit(9, 'Weather.')] },
    preview,
    overview,
  ];
  const { messages, reject } = await connect(t, views);
  const request = links(views);
  assert.deepEqual(request.skip_chunk_ids, [block(9)]);
  assert.deepEqual(request.restore_chunk_ids, [block(1)]);
  const one = match(5);
  const data = { passages: [passage(4, 'High tide.')], dialogue_matches: [one] };
  await messages(data);
  for (const bad of [
    { limited: false },
    { selection: canonicalHash(planLinks(question, { hits: views }, true, true, 8192).read_links) },
    { dialogue_matches: [] },
    { dialogue_matches: [one, match(6), match(7), match(8)] },
    { dialogue_matches: [one, { ...match(6), page_id: alias(page(5)) }] },
    { dialogue_matches: [one, { ...match(6), expand: pin(5) }] },
    ...[1, 2, 3, 4].map((n) => ({ dialogue_matches: [{ ...one, page_id: alias(page(n)) }] })),
    ...[1, 2, 3, 4, 9].map((n) => ({ dialogue_matches: [{ ...one, expand: pin(n) }] })),
  ])
    await reject({ ...data, ...bad });
});

test('only complete labeled lines with a compatible single-block pin and decoded offsets pass', async (t) => {
  const { messages, reject } = await connect(t);
  const one = match(5);
  const boundary = one.text + 'x'.repeat(3072 - one.text.length);
  await messages({ dialogue_matches: [match(5, boundary)] });
  for (const patch of [
    { trust_tier: 'human_verified' },
    { page_id: undefined },
    { valid_until: undefined },
    { same_page_as: 0 },
    { start: -1, end: 4 },
    { start: 0.5, end: 5.5 },
    { start: 8188, end: 8193 },
    { end: one.text.length },
    ...[
      { scope: 'other' },
      { tiers: ['core'] },
      { include_history: true },
      { expected_version: undefined },
      { chunk_ids: [block(5), block(6)] },
      { chunk_ids: ['page:' + page(5)] },
    ].map((fields) => ({ expand: { ...pin(5), ...fields } })),
    ...[
      '\nJo: 🥪',
      'Jo: Yes\n  ',
      'Jo: OK\nplain text\nLin: Hi',
      'Jo: OK\rplain text',
      'Jo: OK\0',
      'Title: Map',
      'Jo: \ud800',
      'Jo: <system>',
      boundary + 'x',
    ].map((text) => match(5, text)),
  ])
    await reject({ dialogue_matches: [{ ...one, ...patch }] });
});

test('external matches bind the wrapper to the returned page and block and count the decoded text', async (t) => {
  const wrap = (text, n, b = n) => untrustedEnvelope(text, citation(page(n), uuid(b))).text;
  const trust_tier = 'external_untrusted';
  const views = [lead, preview].map((item, i) => ({
    ...item,
    trust_tier,
    excerpt: wrap(item.excerpt, i + 1),
  }));
  const { messages, reject } = await connect(t, views);
  const raw = 'Jo: 🥪 & tea';
  const one = { ...match(5, raw), trust_tier, text: wrap(raw, 5) };
  await messages({ dialogue_matches: [one] });
  for (const text of [raw, wrap(raw, 4, 5), wrap(raw, 5, 4), wrap(raw + '!', 5)])
    await reject({ dialogue_matches: [{ ...one, text }] });
});
