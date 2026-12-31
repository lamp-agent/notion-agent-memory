import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../dist/mcp/server.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore } from '../scripts/evidence-utils.mjs';

// Let real grouped recall decide which paragraphs are visible to the planner.
async function checkLookup(t, question, paragraphs, answers, expected) {
  const { engine, close } = buildStore([paragraphs, ...answers.map((text) => [text])]);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const calls = [];
  const memory = {
    recall: (args) => engine.recall(args),
    expand(args) {
      calls.push(args);
      return reader.expand(args);
    },
  };
  const server = createMcpServer({}, false, memory, {
    toolset: 'minimal',
    projects: { mode: 'legacy' },
  });
  const [client, channel] = InMemoryTransport.createLinkedPair();
  await server.connect(channel);
  await client.start();
  t.after(() => server.close());
  const reply = Promise.withResolvers();
  client.onmessage = (message) => {
    if (message.id === 1) reply.resolve(message);
  };
  await client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'prompts/get',
    params: {
      name: 'answer-from-memory',
      arguments: { question, follow_clues: 'auto' },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'alias-context', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  const response = await reply.promise;
  assert.ifError(response.error);
  const { messages } = response.result;
  const { evidence } = JSON.parse(messages[2].content.text);
  const { supplement } = JSON.parse(messages[3].content.text);
  const [lead] = evidence.hits;
  const visible = [lead, ...(lead.grouped_passages ?? [])];
  for (const text of paragraphs)
    assert.ok(visible.some((part) => part.detail_level === 'l2' && part.excerpt.includes(text)));
  assert.equal(calls.length, 1);
  const { expand, trace, anchor_chunk_id } = calls[0].read_around;
  assert.deepEqual(expand, lead.expand);
  assert.equal(anchor_chunk_id, expand.chunk_ids[0]);
  assert.equal(trace.find, expected.name);
  assert.equal(trace.anchor_quote, paragraphs[expected.source]);
  const source = visible.findIndex((part) => part.excerpt.includes(trace.anchor_quote));
  assert.equal(trace.from_chunk_id ?? anchor_chunk_id, expand.chunk_ids[source]);
  assert.equal(supplement.status, 'read');
  assert.equal(supplement.evidence.source_version, expand.expected_version);
  const { mentions } = supplement.evidence;
  assert.equal(mentions.length, 1);
  assert.ok(mentions[0].text.includes(answers[expected.answer]));
}

test('a proposed Chinese rename does not displace the confirmed name', async (t) => {
  await checkLookup(
    t,
    '到哪里领展板？',
    ['领展板的代号是白帆。拟改名为青松。'],
    ['青松在西门。', '白帆在东门。'],
    { name: '白帆', source: 0, answer: 1 },
  );
});

const question = 'When is the Tidewalk pickup?';
const lead = 'Tidewalk pickup. We filed it under Copper Beech.';
const answers = ['Copper Beech arrives Friday.', 'Harbor Rose arrives Monday.'];

for (const other of [
  'It will be renamed to Harbor Rose if approved.',
  'The new name is Harbor Rose, pending approval.',
  'The new name is Harbor Rose, but it was rejected.',
  'Our yacht was renamed to Harbor Rose.',
]) {
  test('the pickup keeps its confirmed name alongside ' + other, async (t) => {
    await checkLookup(t, question, [lead, other], answers, {
      name: 'Copper Beech',
      source: 0,
      answer: 0,
    });
  });
}

test('a confirmed rename of the same booking takes precedence', async (t) => {
  const rename = 'It was renamed from Copper Beech to Harbor Rose.';
  await checkLookup(t, question, [lead, rename], answers, {
    name: 'Harbor Rose',
    source: 1,
    answer: 1,
  });
});
