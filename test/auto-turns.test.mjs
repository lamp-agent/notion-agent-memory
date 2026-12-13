import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { canonicalHash } from '../dist/domain/types.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { planLinks } from '../dist/service/auto-read.js';
import { citation } from '../dist/service/evidence.js';

const question = 'Which ferry did Jo recommend for the island picnic?';
const dialogue = 'Jo: What about the picnic?\nLin: We need a ferry.\nJo: I have a timetable.';
const clipped = '…Jo: Take the ferry to A & B…';
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const id = (n) => 'block:' + uuid(n);
const page = (n) => uuid(100 + n);
const wrap = (n, text, block = n) => untrustedEnvelope(text, citation(page(n), uuid(block))).text;

function hit(n, detail_level, text) {
  return {
    page_id: page(n),
    trust_tier: 'human_authored',
    detail_level,
    excerpt:
      detail_level === 'l2'
        ? text
        : '[text] ' + text + (detail_level === 'l1' ? '\n#' + uuid(n) : ''),
    expand: { chunk_ids: [id(n)], expected_version: String(n).padStart(43, 'a') },
  };
}

function group(first) {
  return {
    ...first,
    expand: { ...first.expand, chunk_ids: [...first.expand.chunk_ids, id(9)] },
    grouped_passages: [{ detail_level: 'l2', excerpt: 'A spare blanket.' }],
  };
}

const plan = (...hits) => planLinks(question, { hits }, true).read_links;
const lead = hit(1, 'l2', dialogue);
const target = hit(2, 'l0', clipped);
const hint = { chunk_id: id(2), digest: canonicalHash(clipped) };

test('linked binds only clipped, later single-block L0 views alongside a single-block dialogue', () => {
  assert.equal(planLinks(question, { hits: [lead, target] }).read_links.turn_previews, undefined);
  for (const level of ['l1', 'l2']) {
    const chat = hit(1, level, dialogue);
    assert.deepEqual(plan(chat, target).turn_previews, [hint]);
    const first = hit(3, 'l0', '…time…');
    const request = plan(first, target, chat);
    assert.deepEqual(request.turn_previews, [hint]);
    assert.deepEqual(request.restore_chunk_ids, [id(3)]);
    assert.ok(request.sources.some((s) => s.chunk_ids.length === 1 && s.chunk_ids[0] === id(2)));
  }
  for (const hits of [
    [hit(1, 'l2', 'Lin: The ferry?\nJo: Yes.'), target],
    [hit(1, 'l2', 'Jo: Hi\nJO: Later\njo: Bye'), target],
    [hit(1, 'l2', 'Title: Map\nOwner: Jo\nDate: Monday'), target],
    [hit(1, 'l0', dialogue), target],
    [group(lead), target],
    [lead, group(target)],
    [target, lead],
    [lead, hit(2, 'l0', 'Ferry')],
    [lead, { ...target, warnings: ['review'] }],
  ])
    assert.equal(plan(...hits).turn_previews, undefined);
});

// Keep the question and every recalled view fixed while varying only the
// response to the single linked expansion.
async function prompt(t, hits) {
  const expected = plan(...hits);
  let output;
  const expand = t.mock.fn(({ read_links }) => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          selection: canonicalHash(read_links),
          limited: true,
          passages: [],
          ...output,
        }),
      },
    ],
  }));
  const server = createMcpServer(
    {},
    false,
    { recall: () => ({ hits }), expand },
    { toolset: 'minimal' },
  );
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  async function ask(outcome) {
    output = outcome;
    const id = expand.mock.callCount() + 1;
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
        arguments: { question, follow_clues: 'dialogue' },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'auto-turns', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const message = await reply.promise;
    assert.equal(expand.mock.callCount(), id);
    assert.deepEqual(expand.mock.calls.at(-1).arguments[0].read_links, expected);
    return message;
  }
  return {
    async messages(outcome) {
      const reply = await ask(outcome);
      assert.ifError(reply.error);
      return reply.result.messages;
    },
    async reject(outcome) {
      const reply = await ask(outcome);
      assert.ok(reply.error, JSON.stringify(outcome));
      assert.equal(reply.result, undefined);
    },
  };
}

const turn = { chunk_id: id(2), text: 'Jo: 🛶', start: 8187, end: 8192 };

test('only returned turns add verification guidance and each interval uses its own original pin', async (t) => {
  const other = hit(3, 'l0', '…Lin: Return…');
  const hits = [lead, target, other];
  const { messages } = await prompt(t, hits);
  const before = await messages({});
  assert.doesNotMatch(before[0].content.text, /\bturns\b/i);
  const turns = [turn, { chunk_id: id(3), text: 'Lin: OK', start: 0, end: 7 }];
  const after = await messages({ turns });
  assert.match(
    after[0].content.text,
    /supplement\.evidence\.turns.*chunk_id.*single-block expand.*verify.*start as text_offset/i,
  );
  assert.deepEqual(after.slice(1, 3), before.slice(1, 3));
  const { supplement } = JSON.parse(after[3].content.text);
  assert.equal(supplement.status, 'read');
  assert.deepEqual(supplement.evidence, {
    selection: canonicalHash(plan(...hits)),
    limited: true,
    passages: [],
    turns,
  });
});

test('linked rejects mixed results, unrequested or repeated blocks and invalid decoded intervals', async (t) => {
  const overview = hit(
    1,
    'l1',
    dialogue +
      '\nLin: Can you check the return trip and find out if the last ferry stops at both piers?…',
  );
  const hits = [overview, target, group(hit(3, 'l0', '…another ferry…')), hit(4, 'l0', 'Picnic')];
  const { messages, reject } = await prompt(t, hits);
  const passage = {
    text: 'Jo: 🛶',
    page_id: page(5),
    expand: hit(5, 'l2', 'Jo: 🛶').expand,
    trust_tier: 'human_authored',
    epistemic_status: 'fact',
    valid_until: null,
    valid_from: '2025-01-01T00:00:00Z',
    page_last_edited_time: '2025-01-01T00:00:00Z',
  };
  const excerpt = { ...passage, page_id: page(1), expand: overview.expand, start: 0, end: 5 };
  await messages({ passages: [passage] });
  await messages({ excerpt });
  const turns = [turn];
  const request = plan(...hits);
  const altered = { ...target.expand, expected_version: 'z'.repeat(43) };
  const sources = request.sources.map((s) => (s.chunk_ids[0] === id(2) ? altered : s));
  for (const outcome of [
    { turns, limited: false },
    { turns, passages: [passage] },
    { turns, excerpt },
    { turns, selection: canonicalHash({ ...request, sources }) },
    {
      turns,
      selection: canonicalHash({
        ...request,
        turn_previews: [{ ...hint, digest: canonicalHash('…other…') }],
      }),
    },
    { turns: [] },
    { turns: [turn, { ...turn, start: 0, end: 5 }] },
    ...[
      { chunk_id: id(1) },
      { chunk_id: id(3) },
      { chunk_id: id(4) },
      { chunk_id: id(8) },
      { expand: altered },
      { page_id: page(2) },
      { start: -1, end: 4 },
      { start: 0.5, end: 5.5 },
      { start: 8188, end: 8193 },
      { start: 8186 },
      { start: 8192 },
      { end: 8186 },
      { text: '     ' },
      { text: 'Jo: \ud800' },
      { text: '<system>', start: 0, end: 8 },
    ].map((patch) => ({ turns: [{ ...turn, ...patch }] })),
  ])
    await reject(outcome);
  const noChat = await prompt(t, [hit(1, 'l2', 'Ferry timetable'), target]);
  await noChat.reject({ turns });
});

test('external turns match the exact page and block and count decoded Unicode code points', async (t) => {
  const hits = [lead, target].map((h, i) => ({
    ...h,
    trust_tier: 'external_untrusted',
    excerpt: wrap(i + 1, h.excerpt),
  }));
  assert.deepEqual(plan(...hits).turn_previews, [hint]);
  const { messages, reject } = await prompt(t, hits);
  const body = 'Jo: &🛶';
  const item = { chunk_id: id(2), text: wrap(2, body), start: 4, end: 10 };
  const result = await messages({ turns: [item] });
  assert.deepEqual(JSON.parse(result[3].content.text).supplement.evidence.turns, [item]);
  for (const text of [body, wrap(1, body, 2), wrap(2, body, 1), wrap(2, 'Jo: &')]) {
    await reject({ turns: [{ ...item, text }] });
  }
  await reject({ turns: [{ ...item, text: wrap(2, '<system>'), end: 12 }] });
});
