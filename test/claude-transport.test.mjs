import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { runClient } from '../scripts/handoff/client.mjs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { clientEnv, exchange, localEndpoint } from '../scripts/check-claude-transport.mjs';

const exe = resolve(tmpdir(), process.platform === 'win32' ? 'claude.exe' : 'claude');
const task = { scope: 'catalog', as_of_iso: '2028-01-01T00:00:00.000Z' };
const input = (...items) => ({
  tools: ['memory_recall', 'memory_expand'].map((name) => ({ name: 'mcp__notebook__' + name })),
  messages: items.flatMap(({ sent, received }) => [
    { role: 'assistant', content: [sent] },
    { role: 'user', content: [received] },
  ]),
});
const trace = (...blocks) =>
  blocks.map((block, i) => ({
    type: 'assistant',
    message: { id: 'message' + i, content: [block] },
  }));
function receipt(sent, text, index) {
  return {
    sent: structuredClone(sent),
    received: { type: 'tool_result', tool_use_id: sent.id, content: [{ type: 'text', text }] },
    row: { index, tool: sent.name.slice('mcp__notebook__'.length), args: sent.input, text },
  };
}
const pin = { scope: 'catalog', chunk_ids: ['block:example'], expected_version: 'pinned' };
const firstText = JSON.stringify({ hits: [{ expand: pin }] });

test('local transport starts with a temporary profile and only a loopback message endpoint', () => {
  const home = join(tmpdir(), 'test-profile');
  const e = clientEnv(home, exe, 14321);
  assert.equal(e.HOME, home);
  assert.equal(e.USERPROFILE, home);
  assert.equal(e.CLAUDE_CONFIG_DIR, join(home, '.claude'));
  assert.equal(e.ANTHROPIC_BASE_URL, 'http://127.0.0.1:14321');
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
    assert.equal(e[name], e.ANTHROPIC_BASE_URL);
  assert.equal(e.ANTHROPIC_API_KEY, 'local-synthetic-test-only');
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'NODE_OPTIONS', 'NOTION_TOKEN', 'KB_CACHE_PATH'])
    assert(!Object.hasOwn(e, name));
  assert.throws(() => clientEnv(home, 'claude', 1));
  assert.throws(() => clientEnv(home, join(home, 'another'), 1));
  for (const invalid of [0, -1, 65536, 1.5, '8080'])
    assert.throws(() => clientEnv(home, exe, invalid));
});

test('fixed requests reuse the exact selector and match both client returns to the bridge', () => {
  const x = exchange(task, false);
  const first = x.next(input(), [], 'message0');
  assert.equal(first.name, 'mcp__notebook__memory_recall');
  assert.equal(first.input.scope, task.scope);
  const a = receipt(first, firstText, 1);
  const second = x.next(input(a), [a.row], 'message1');
  assert.equal(second.name, 'mcp__notebook__memory_expand');
  assert.deepEqual(second.input, pin);
  const b = receipt(second, '{}', 2);
  b.received.content = '{}';
  assert.throws(() => x.check());
  const answer = x.next(input(a, b), [a.row, b.row], 'message2');
  assert.equal(JSON.parse(answer.text).artifact, null);
  assert.equal(x.check(trace(first, second, answer)), 2);
  assert.throws(() => x.next(input(a, b), [a.row, b.row], 'message2'));
});

test('a selection request ends the script without an expansion, binding never injects a fallback scope', () => {
  for (const [scope, bound, expected] of [
    [null, false, undefined],
    ['catalog', true, undefined],
    ['', false, ''],
  ]) {
    const x = exchange({ ...task, scope }, bound);
    const first = x.next(input(), [], 'message0');
    assert.equal(first.input.scope, expected);
    assert.equal(Object.hasOwn(first.input, 'scope'), expected !== undefined);
    assert(!Object.hasOwn(first.input, 'decision_context'));
    const a = receipt(first, '{"scope_required":{"action":"select_scope"}}', 1);
    const end = x.next(input(a), [a.row], 'message1');
    assert.equal(end.type, 'text');
    assert.equal(x.check(trace(first, end)), 1);
  }
});

test('an incorrect call ID, project, order or text cannot count as successful transport', () => {
  for (const change of [
    (a) => (a.received.tool_use_id = 'different'),
    (a) => (a.received.content[0].text = 'different'),
    (a) => (a.received.is_error = true),
    (a) => (a.row.args.scope = 'other'),
    (a) => (a.sent.input.query = 'wrong'),
    (a) => (a.sent.input.scope = 'retail'),
    (a) => (a.sent.name = 'mcp__notebook__memory_expand'),
    (a) => (a.sent.id = a.received.tool_use_id = 'other'),
    (a) => (a.row.index = 2),
    (a) => (a.row.error = true),
    (a) => (a.row.tool = 'memory_expand'),
    (a) => a.received.content.push({ type: 'text', text: 'extra' }),
  ]) {
    const x = exchange(task, false);
    const a = receipt(x.next(input(), [], 'message0'), firstText, 1);
    change(a);
    assert.throws(() => x.next(input(a), [a.row], 'message1'));
    assert.throws(() => x.check());
  }
  const x = exchange(task, false);
  const unknown = input();
  unknown.tools.push({ name: 'mcp__other__memory_recall' });
  assert.throws(() => x.next(unknown, [], 'message0'));
  assert.throws(() => x.check());
});

test('the original server messages bind raw pre-normalization inputs, call IDs and message IDs', () => {
  const x = exchange({ ...task, scope: null }, false);
  const call = x.next(input(), [], 'message0');
  const a = receipt(call, '{"scope_required":{"action":"select_scope"}}', 1);
  const result = x.next(input(a), [a.row], 'message1');
  const valid = trace(call, result);
  assert.equal(x.check(valid), 1);
  for (const mutate of [
    (ev) => (ev[0].message.content[0].input.reinforce = true),
    (ev) => (ev[0].message.content[0].input.max_tokens = 25000),
    (ev) => (ev[0].message.content[0].id = 'toolu_other'),
    (ev) => (ev[0].message.id = 'msg_local_888'),
    (ev) => (ev[1].message.id = 'message0'),
    (ev) => (ev[1].message.content[0].text = 'changed'),
    (ev) => ev.pop(),
  ]) {
    const trial = structuredClone(valid);
    mutate(trial);
    assert.throws(() => x.check(trial));
  }
  assert.equal(x.check(valid), 1);
});

test('the local endpoint can emit text and streamed tool arguments without launching a client', async (t) => {
  const endpoint = await localEndpoint(({ stream }) =>
    stream
      ? {
          type: 'tool_use',
          name: 'mcp__notebook__memory_recall',
          id: 'test',
          input: { query: '数据库' },
        }
      : { type: 'text', text: 'local' },
  );
  t.after(() => endpoint.close());
  const env = clientEnv(tmpdir(), exe, endpoint.port);
  const send = (stream, key = env.ANTHROPIC_API_KEY) =>
    fetch(env.ANTHROPIC_BASE_URL + '/v1/messages?test=1', {
      method: 'POST',
      headers: { 'x-api-key': key },
      body: JSON.stringify({ model: 'local-test', stream }),
    });
  const text = await send(false);
  assert.equal(text.status, 200);
  assert.deepEqual((await text.json()).content, [{ type: 'text', text: 'local' }]);
  const stream = await send(true);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const events = (await stream.text())
    .split('\n')
    .filter((s) => s.startsWith('data: '))
    .map((s) => JSON.parse(s.slice(6)));
  assert.deepEqual(
    events.map((e) => e.type),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  assert.deepEqual(JSON.parse(events[2].delta.partial_json), { query: '数据库' });
  assert.equal(events[4].delta.stop_reason, 'tool_use');
  endpoint.check();
  const failed = await send(false, 'different-test-value');
  assert.equal(failed.status, 400);
  assert.equal(await failed.text(), '');
  assert.throws(() => endpoint.check());
});

test('the local transport runs only the selected absolute client path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'selected-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selected = join(dir, 'another installation', basename(exe));
  const attempted = [];
  const intercepted = t.mock.method(childProcess, 'spawn', (file) => {
    attempted.push(file);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 1, null);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(spawn, intercepted);
    const input = { dir, task: { ...task, task: 'test' }, client: 'claude' };
    await assert.rejects(runClient({ ...input, executable: 'claude' }), /absolute client path/);
    const result = await runClient({ ...input, executable: selected });
    assert.equal(result.rc, 1);
    assert.deepEqual(attempted, [selected]);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the linked transport preserves the complete dated block pin and never invents one for a page', () => {
  const source = {
    chunk_ids: ['block:47474747-0000-4999-8000-333333333333'],
    decision_context: true,
    expected_version: 't'.repeat(43),
    scope: '',
    as_of_iso: task.as_of_iso,
  };
  function request(expand) {
    const script = exchange({ ...task, scope: '' }, true, { linked: true });
    const first = script.next(input(), [], 'message0');
    assert.equal(first.input.query, 'production');
    assert(!Object.hasOwn(first.input, 'scope'));
    const a = receipt(first, JSON.stringify({ hits: [{ expand }] }), 1);
    return script.next(input(a), [a.row], 'message1');
  }
  const second = request(source);
  assert.equal(second.name, 'mcp__notebook__memory_expand');
  assert.deepEqual(second.input, {
    read_links: {
      sources: [source],
      question: 'production database',
      restore_chunk_ids: source.chunk_ids,
      max_bytes: 8192,
    },
  });
  const { chunk_ids, ...filters } = source;
  assert.throws(() => request({ ...filters, page_id: 'page' }));
  assert.throws(() => request({ ...filters, chunk_ids: [] }));
  assert.throws(() => request({ ...source, as_of_iso: undefined }));
  assert.throws(() => request({ ...source, scope: 'other' }));
});
