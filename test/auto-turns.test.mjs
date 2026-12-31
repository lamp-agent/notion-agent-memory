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
const overviewPlan = (...hits) => planLinks(question, { hits }, true, true).read_links;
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
async function prompt(t, hits, allowOverviews = false) {
  const expected = allowOverviews ? overviewPlan(...hits) : plan(...hits);
  const recall = t.mock.fn(() => ({ hits }));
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
    { recall, expand },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function send(args) {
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
        arguments: { question, ...args },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'auto-turns', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  }
  async function ask(outcome) {
    output = outcome;
    const reads = expand.mock.callCount();
    const message = await send({
      follow_clues: 'dialogue',
      ...(allowOverviews && { dialogue_overviews: 'true' }),
    });
    assert.equal(expand.mock.callCount(), reads + 1);
    assert.deepEqual(expand.mock.calls.at(-1).arguments[0].read_links, expected);
    return message;
  }
  return {
    recall,
    async rejectArgs(args) {
      const before = [recall.mock.callCount(), expand.mock.callCount()];
      assert.ok((await send(args)).error, JSON.stringify(args));
      assert.deepEqual([recall.mock.callCount(), expand.mock.callCount()], before);
    },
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

test('overview windows require an explicit string opt-in and leave recall and prompt context unchanged', async (t) => {
  const hits = [hit(1, 'l1', dialogue.repeat(3)), target];
  const old = plan(...hits);
  assert.ok(!Object.hasOwn(old, 'dialogue_overviews'));
  assert.deepEqual(overviewPlan(...hits), { ...old, dialogue_overviews: true });
  assert.deepEqual(planLinks(question, { hits }, false, true), planLinks(question, { hits }));
  const legacy = await prompt(t, hits);
  const enabled = await prompt(t, hits, true);
  const before = await legacy.messages({ turns: [turn] });
  const after = await enabled.messages({ turns: [turn] });
  assert.deepEqual(after.slice(0, 3), before.slice(0, 3));
  assert.deepEqual(enabled.recall.mock.calls[0].arguments, legacy.recall.mock.calls[0].arguments);
  assert.ok(!Object.hasOwn(enabled.recall.mock.calls[0].arguments[0], 'dialogue_overviews'));
  const fromOverview = { turns: [{ ...turn, chunk_id: id(1) }] };
  await legacy.reject(fromOverview);
  await enabled.messages(fromOverview);
  await legacy.rejectArgs({ dialogue_overviews: 'true' });
  for (const follow_clues of ['false', 'true', 'auto', 'linked'])
    await legacy.rejectArgs({ follow_clues, dialogue_overviews: 'true' });
  for (const dialogue_overviews of [true, 'false', 'TRUE', ' true', ''])
    await legacy.rejectArgs({ follow_clues: 'dialogue', dialogue_overviews });
});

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

test('dialogue can mix distinct results and rejects unrequested blocks and invalid decoded intervals', async (t) => {
  const overview = hit(
    1,
    'l1',
    dialogue +
      '\nLin: Can you check the return trip and find out if the last ferry stops at both piers?…',
  );
  const hits = [overview, target, group(hit(3, 'l0', '…another ferry…')), hit(4, 'l0', 'Picnic')];
  const { messages, reject } = await prompt(t, hits, true);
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
  const request = overviewPlan(...hits);
  assert.equal(request.dialogue_overviews, true);
  assert.equal(planLinks(question, { hits }).read_links.dialogue_overviews, undefined);
  const leadTurn = { ...turn, chunk_id: id(1) };
  await messages({ turns: [leadTurn] });
  await messages({ turns, passages: [passage] });
  await messages({ turns, excerpt });
  await messages({ turns, excerpt, passages: [passage] });
  const restored = { ...passage, page_id: page(1), expand: overview.expand };
  const changed = {
    ...restored,
    expand: { ...overview.expand, expected_version: 'v'.repeat(43) },
  };
  await messages({ turns, passages: [restored] });
  await reject({ turns, passages: [changed] });
  await reject({ turns, passages: [{ ...restored, page_id: passage.page_id }] });
  const shared = { text: restored.text, expand: restored.expand, same_page_as: 0 };
  await reject({ turns, passages: [passage, shared] });
  await messages({ turns, passages: [{ ...passage, page_id: restored.page_id }, shared] });
  // A restored member has a different version from its initial group.
  const multi = await prompt(t, [group(overview), target, hit(6, 'l1', dialogue.repeat(3))], true);
  await multi.messages({ turns, passages: [changed] });
  await multi.reject({ turns, passages: [{ ...changed, page_id: passage.page_id }] });
  await reject({ turns: [leadTurn], excerpt });
  await reject({ turns: [leadTurn], passages: [restored] });
  const noOverview = await prompt(t, [lead, target], true);
  await noOverview.reject({ turns, passages: [passage] });
  await noOverview.reject({ turns, excerpt });
  const grouped = await prompt(t, [lead, target, group(hit(7, 'l1', dialogue.repeat(3)))], true);
  await grouped.reject({ turns: [{ ...turn, chunk_id: id(7) }] });
  const altered = { ...target.expand, expected_version: 'z'.repeat(43) };
  const sources = request.sources.map((s) => (s.chunk_ids[0] === id(2) ? altered : s));
  for (const outcome of [
    { turns, limited: false },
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

test('dialogue reuses single overview digests without requiring a short preview', async (t) => {
  const text = dialogue + '\nJo: ' + 'Ferry timetable. '.repeat(15) + '…';
  const hits = [hit(1, 'l1', text), hit(2, 'l1', text + '…')];
  const request = overviewPlan(...hits);
  assert.deepEqual(
    request.overviews.map((p) => p.chunk_id),
    [id(1), id(2)],
  );
  assert.equal(request.dialogue_overviews, true);
  assert.equal(request.turn_previews, undefined);
  assert.deepEqual(request.restore_chunk_ids, [id(1)]);
  const { messages, reject } = await prompt(t, hits, true);
  await messages({ turns: [{ ...turn, chunk_id: id(1) }, turn] });
  await reject({
    turns: [turn],
    selection: canonicalHash({ ...request, dialogue_overviews: false }),
  });
  assert.equal(overviewPlan(lead, group(hits[1])).dialogue_overviews, undefined);
});
