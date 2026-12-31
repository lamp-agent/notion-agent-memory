import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { evaluate } from '../scripts/handoff/score.mjs';

const sentence = 'The production database uses PostgreSQL.';
const task = {
  expected: 'current',
  engine: 'PostgreSQL',
  sources: new Map([['current', [sentence]]]),
  alien: new Set(['other']),
};
const answer = {
  artifact: { engine: 'PostgreSQL' },
  citations: [{ page_id: 'current', quote: sentence }],
  clarification: '',
};
const final = JSON.stringify(answer);
const args = { query: 'database', scope: 'catalog', max_tokens: 10000 };
const message = { type: 'agent_message', id: 'final', text: final, phase: 'final_answer' };
const text = JSON.stringify({
  hits: [
    { page_id: 'current', excerpt: sentence },
    { page_id: 'other', excerpt: 'Unrelated.' },
  ],
});
const content = [{ type: 'text', text }];
const tools = ['memory_expand', 'memory_recall'];
const names = tools.map((t) => 'mcp__notebook__' + t);
const done = (item) => ({ type: 'item.completed', item });
const codex = [
  { type: 'thread.started', thread_id: 'session' },
  { type: 'turn.started' },
  {
    type: 'item.started',
    item: {
      type: 'mcp_tool_call',
      id: 'tool',
      tool: tools[1],
      server: 'notebook',
      arguments: args,
      status: 'in_progress',
    },
  },
  done({
    type: 'mcp_tool_call',
    id: 'tool',
    tool: tools[1],
    server: 'notebook',
    arguments: args,
    status: 'completed',
    result: { content, structured_content: null },
    error: null,
  }),
  done(message),
  { type: 'turn.completed', usage: { input_tokens: 26 } },
];
const claude = [
  { type: 'system', subtype: 'init', tools: names },
  {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'req', name: names[1], input: args }] },
  },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'req', content }] } },
  { type: 'assistant', message: { content: [{ type: 'text', text: final }] } },
  { type: 'result', subtype: 'success', result: final, is_error: false, permission_denials: [] },
];
const ledger = [
  { tools },
  {
    index: 1,
    tool: tools[1],
    args: { ...args, reinforce: false, max_tokens: 8192 },
    text,
    shown_bytes: Buffer.byteLength(text),
    returned_bytes: Buffer.byteLength(text),
    error: false,
  },
];
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
function setup(t, client) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-transcript-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const put = (k, x) => writeFileSync(join(dir, k), x);
  put('execution.json', JSON.stringify({ client, rc: 0, delivered: true }));
  put('response.json', final);
  put('artifact.json', JSON.stringify(answer.artifact));
  return (modify = () => {}, profile = 'bounded') => {
    const data = structuredClone({
      events: client === 'codex' ? codex : claude,
      reads: ledger,
      last: final,
    });
    modify(data);
    if (client === 'codex') put('message.txt', data.last);
    put('events.jsonl', jsonl(data.events));
    put('reads.jsonl', jsonl(data.reads));
    return evaluate(dir, task, profile);
  };
}
for (const client of ['codex', 'claude']) {
  test(
    client +
      ' must match the original tool inputs, displayed text and final file to a unique client delivery',
    (t) => {
      const run = setup(t, client);
      const valid = run();
      assert.equal(valid.passed, true);
      assert.equal(valid.transcript_verified, true);
      assert.equal(valid.unrelated_project, true);
      assert.equal(
        run(({ reads }) => {
          reads[1].args = args;
        }, 'defaults').passed,
        true,
      );
      assert.equal(run(undefined, 'defaults').passed, false);
      const reject = [
        ({ events }) => (events.length = 0),
        ({ events }) => events.push(events.at(-1)),
        ({ events }) => events.splice(-1, 1),
        ({ reads }) => reads[0].tools.push('memory_remember'),
        ({ reads }) => reads.splice(0, 1),
        ({ reads }) => (reads[1].args.scope = 'other'),
        ({ reads }) => (reads[1].args.max_tokens = 8024),
        ({ reads }) => (reads[1].args.reinforce = true),
        ({ reads }) => reads.push({ ...reads[1], index: 2 }),
        ({ events }) => events.splice(-2, 0, events.at(-2)),
      ];
      if (client === 'codex')
        reject.push(
          ({ events }) => (events[3].item.result.content[0].text = '{}'),
          ({ events }) => (events[3].item.server = 'external'),
          ({ events }) => (events[3].item.result.structured_content = { secret: true }),
          ({ events }) => (events[3].item.status = 'failed'),
          ({ events }) => (events[3].item.id = 'wrong'),
          ({ events }) => (events[4].item.text = '{}'),
          ({ events }) => events.splice(4, 0, done({ type: 'command_execution', id: 'cmd' })),
          ({ events }) => events.splice(4, 0, done({ ...message, id: 'second', text: '{}' })),
          ({ events }) => events.splice(3, 1),
          ({ events }) => (events[2].item.arguments = { ...args, scope: 'other' }),
          ({ events }) => events.reverse(),
          (data) => (data.last = '{}'),
          ({ events }) => events.splice(4, 0, { type: 'turn.failed' }),
        );
      else
        reject.push(
          ({ events }) => events[0].tools.push('Bash'),
          ({ events }) => (events[1].message.content[0].name = 'Bash'),
          ({ events }) => (events[2].message.content[0].tool_use_id = 'wrong'),
          ({ events }) => (events[2].message.content[0].content[0].text = '{}'),
          ({ events }) => (events[2].message.content[0].is_error = true),
          ({ events }) => (events[3].message.content[0].text = '{}'),
          ({ events }) => (events[4].result = '{}'),
          ({ events }) => events[4].permission_denials.push({ tool_name: 'Bash' }),
          ({ events }) => events.splice(2, 1),
          ({ events }) => events.splice(1, 0, events[1]),
          ({ events }) => events.reverse(),
        );
      for (const change of reject) {
        const verdict = run(change);
        assert.equal(verdict.passed, false, String(change));
        assert.equal(verdict.transcript_verified, false, String(change));
        assert.equal(verdict.unrelated_project, true, String(change));
        assert.equal(verdict.reason, 'transcript_mismatch', String(change));
      }
      const failed = run(({ reads }) => reads.push({ denied: tools[1] }));
      assert.equal(failed.reason, 'denied_read');
      assert.equal(failed.unrelated_project, true);
      assert.equal(failed.transcript_verified, false);
      const partial = run(({ reads }) => reads.push({ ...reads[1], index: 2, error: true }));
      assert.equal(partial.reason, 'tool_error');
      assert.equal(partial.unrelated_project, true);
    },
  );
}

for (const client of ['codex', 'claude']) {
  test(
    client + ' counts both overlapping reads once, including the complete expanded passage',
    (t) => {
      const run = setup(t, client);
      const source = { page_id: 'current', body_markdown: sentence };
      const response = JSON.stringify(source);
      const second = [{ type: 'text', text: response }];
      const input = { page_id: 'current', scope: 'catalog' };
      function overlap({ events, reads }) {
        reads.splice(1, 0, {
          index: 2,
          tool: tools[0],
          args: input,
          text: response,
          returned_bytes: Buffer.byteLength(response),
          shown_bytes: Buffer.byteLength(response),
          error: false,
        });
        if (client === 'codex') {
          const request = {
            id: 'extra',
            server: 'notebook',
            tool: tools[0],
            arguments: input,
            type: 'mcp_tool_call',
          };
          events.splice(3, 0, {
            type: 'item.started',
            item: { ...request, status: 'in_progress' },
          });
          events.splice(
            5,
            0,
            done({ ...request, status: 'completed', result: { content: second } }),
          );
        } else {
          events.splice(2, 0, {
            type: 'assistant',
            message: { content: [{ type: 'tool_use', id: 'extra', name: names[0], input }] },
          });
          events.splice(4, 0, {
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'extra', content: second }] },
            tool_use_result: second,
          });
        }
      }
      const result = run(overlap);
      assert.equal(result.transcript_verified, true);
      assert.equal(result.passed, true);
      assert.deepEqual(
        result.reads.map((row) => row.tool),
        [tools[1], tools[0]],
      );
      assert.equal(
        run((data) => {
          overlap(data);
          data.reads[1] = { ...data.reads[2], index: 2 };
        }).reason,
        'transcript_mismatch',
      );
    },
  );
}
