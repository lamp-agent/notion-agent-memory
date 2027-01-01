// Manual integration check. The installed client talks to a loopback fixture.
// No model answers are requested or scored. Never launch a client on import.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker, workerData } from 'node:worker_threads';
import { decode, reads, records, runClient } from './handoff/client.mjs';
import { isolatedEnv } from './handoff/isolation.mjs';
import { assertProtocol, protocolQuery, followup } from './handoff/protocol.mjs';
import { evaluate } from './handoff/score.mjs';
import { allStates, modes, states, world } from './handoff/world.mjs';

const tools = ['mcp__notebook__memory_expand', 'mcp__notebook__memory_recall'];
const placeholder = { artifact: null, citations: [], clarification: 'Transport check only.' };
const dummy = 'local-synthetic-test-only';

export function clientEnv(home, executable, port) {
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const endpoint = 'http://127.0.0.1:' + port;
  assert(isAbsolute(executable) && !executable.includes(delimiter));
  assert.equal(basename(executable), process.platform === 'win32' ? 'claude.exe' : 'claude');
  return {
    ...isolatedEnv(home),
    PATH: [dirname(executable), dirname(process.execPath)].join(delimiter),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    ANTHROPIC_API_KEY: dummy,
    ANTHROPIC_BASE_URL: endpoint,
    HTTP_PROXY: endpoint,
    HTTPS_PROXY: endpoint,
    ALL_PROXY: endpoint,
    NO_PROXY: '127.0.0.1,localhost',
  };
}

// Check what the client actually sends back to the message endpoint, not just
// the bridge log. Auxiliary CLI requests never receive memory or tool calls.
export function exchange(task, bound, { linked = false, literal = false } = {}) {
  const sent = [],
    replies = [];
  let finished = false;
  const end = { type: 'text', text: JSON.stringify(placeholder) };
  return {
    next(input, ledger, id) {
      const offered = (input.tools ?? []).map((t) => t.name).filter((n) => n.startsWith('mcp__'));
      if (!offered.length) return end;
      assert(
        input.tools.every((t) => tools.includes(t.name) || t.name === 'DeferredToolPlaceholder'),
      );
      assert(!finished);
      assert.deepEqual(offered.sort(), tools);
      assert(typeof id === 'string' && id.length && !replies.some((r) => r.id === id));
      function send(block) {
        replies.push({ id, content: [block] });
        return structuredClone(block);
      }
      const history = input.messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content
              .filter((b) => b.type === 'tool_use' || b.type === 'tool_result')
              .map((b) => ({ role: m.role, block: b }))
          : [],
      );
      assert.equal(history.length, 2 * sent.length);
      const results = sent.map((request, i) => {
        const previous = history[i * 2];
        const result = history[i * 2 + 1];
        assert.equal(previous.role, 'assistant');
        const { type, id, name, input } = previous.block;
        assert.deepEqual({ type, id, name, input }, request);
        assert.equal(result.role, 'user');
        assert.equal(result.block.type, 'tool_result');
        return result.block;
      });
      const rows = ledger.filter((e) => e.index);
      assert.equal(results.length, sent.length);
      assert.equal(rows.length, sent.length);
      for (const [i, r] of results.entries()) {
        assert.equal(r.tool_use_id, sent[i].id);
        assert(!r.is_error && !rows[i].error);
        assert.equal('mcp__notebook__' + rows[i].tool, sent[i].name);
        assert.equal(rows[i].index, i + 1);
        assert.deepEqual(rows[i].args, sent[i].input);
        if (typeof r.content === 'string') assert.equal(r.content, rows[i].text);
        else assert.deepEqual(r.content, [{ type: 'text', text: rows[i].text }]);
      }
      const args =
        rows.length === 0
          ? {
              query: protocolQuery(linked),
              ...(bound || task.scope === null ? {} : { scope: task.scope }),
              as_of_iso: task.as_of_iso,
              pin_sources: 'compact',
              detail_level: 'auto_budget',
              reinforce: false,
              max_tokens: 8192,
            }
          : rows.length === 1
            ? followup(task, decode(rows[0].text), { linked, literal })
            : undefined;
      if (!args) {
        finished = true;
        return send(end);
      }
      const request = {
        type: 'tool_use',
        id: 'toolu_local_' + (sent.length + 1),
        name: tools[1 - sent.length],
        input: args,
      };
      sent.push(request);
      return send(request);
    },
    check(stream) {
      assert(finished && sent.length > 0);
      // Compare raw inputs before the bounded bridge normalizes them. Matching
      // IDs in the two client events alone do not bind either one to a reply.
      const recorded = stream
        .filter((e) => e.type === 'assistant')
        .map(({ message: { id, content } }) => ({ id, content }));
      assert.deepEqual(recorded, replies);
      return sent.length;
    },
  };
}

function reply(res, input, block, id) {
  const message = {
    id,
    type: 'message',
    model: input.model,
    role: 'assistant',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const tool = block.type === 'tool_use';
  const stop_reason = tool ? 'tool_use' : 'end_turn';
  if (!input.stream)
    return res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ ...message, content: [block], stop_reason }));
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  const send = (type, fields = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('message_start', { message });
  send('content_block_start', {
    index: 0,
    content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' },
  });
  send('content_block_delta', {
    index: 0,
    delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text },
  });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason, stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  send('message_stop');
  res.end();
}

export async function localEndpoint(next) {
  let rejected = false,
    serial = 0;
  const server = createServer(async (req, res) => {
    try {
      const path = req.url.split('?')[0];
      if (req.method !== 'POST') return res.writeHead(405).end();
      if (path === '/v1/messages/count_tokens')
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
      if (path !== '/v1/messages') return res.writeHead(404).end();
      assert(req.headers['x-api-key'] === dummy);
      assert(++serial <= 12);
      const id = 'msg_local_' + serial;
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        assert(size <= 2 * 1024 * 1024);
        parts.push(part);
      }
      const input = decode(Buffer.concat(parts).toString('utf8'));
      reply(res, input, next(input, id), id);
    } catch {
      rejected = true;
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    check() {
      assert(!rejected && serial > 0);
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function exercise(executable, dir, state, mode, policy, linked, literal) {
  const fixture = await world(dir, state, mode, { policy, literal });
  const { task, bound } = fixture;
  const dialogue = exchange(task, bound, { linked, literal });
  const endpoint = await localEndpoint((input, id) => dialogue.next(input, reads(dir), id));
  try {
    const home = mkdtempSync(join(dir, 'client-'));
    const worker = new Worker(new URL(import.meta.url), {
      env: clientEnv(home, executable, endpoint.port),
      execArgv: [],
      workerData: { entry: 'loopback-client', dir, task, executable },
    });
    const [code] = await once(worker, 'exit');
    assert.equal(code, 0);
    endpoint.check();
    const verdict = evaluate(dir, fixture, 'bounded');
    assert(verdict.transcript_verified && !verdict.passed && !verdict.unrelated_project);
    assert.deepEqual(decode(readFileSync(join(dir, 'response.json'), 'utf8')), placeholder);
    const stream = records(readFileSync(join(dir, 'events.jsonl'), 'utf8'));
    const count = dialogue.check(stream);
    const version = stream[0].claude_code_version;
    assert.match(version, /^\d+\.\d+\.\d+$/u);
    const ledger = reads(dir);
    const [recall, expanded] = ledger.filter((e) => e.index).map((e) => decode(e.text));
    const protocol = assertProtocol(fixture, { recall, expanded }, ledger, { linked });
    assert.equal(protocol.status, 'pass');
    assert.equal(protocol.reads.length, count);
    return { version, bound, reads: count, transcript_verified: true, placeholder_rejected: true };
  } finally {
    endpoint.close();
  }
}

const usage =
  'node scripts/check-claude-transport.mjs --claude ABSOLUTE_PATH_TO_CLAUDE [--case confirmed] [--mode independent] [--policy explicit] [--linked] [--literal]';
async function main() {
  const { values: v } = parseArgs({
    options: {
      claude: { type: 'string' },
      case: { type: 'string' },
      mode: { type: 'string' },
      policy: { type: 'string' },
      linked: { type: 'boolean', default: false },
      literal: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
  });
  if (v.help) return console.log(usage);
  if (
    !v.claude ||
    (v.mode !== undefined && !modes.includes(v.mode)) ||
    (v.case !== undefined && !allStates.includes(v.case)) ||
    (v.policy !== undefined && v.policy !== 'explicit')
  )
    throw new Error(usage);
  if (!isAbsolute(v.claude) || !statSync(v.claude, { throwIfNoEntry: false })?.isFile())
    throw new Error(usage);
  for (const mode of v.mode ? [v.mode] : modes)
    for (const state of v.case ? [v.case] : states) {
      const dir = mkdtempSync(join(tmpdir(), 'local-transport-'));
      const report = {
        client: 'claude',
        fixture: 'loopback',
        model_score: null,
        case: state,
        mode,
        policy: v.policy ?? 'default',
        ...(v.linked ? { linked: true } : {}),
        ...(v.literal ? { literal: true } : {}),
      };
      try {
        const outcome = await exercise(v.claude, dir, state, mode, v.policy, v.linked, v.literal);
        console.log(JSON.stringify({ ...report, ...outcome, transport_ok: true }));
      } catch {
        console.log(JSON.stringify({ ...report, transport_ok: false }));
        process.exitCode = 1;
        return;
      } finally {
        rmSync(dir, { recursive: true, maxRetries: 3 });
      }
    }
}

if (workerData?.entry === 'loopback-client') {
  const { dir, task, executable } = workerData;
  assert(process.env.ANTHROPIC_API_KEY === dummy);
  assert.match(process.env.ANTHROPIC_BASE_URL ?? '', /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  const run = await runClient({ dir, task, client: 'claude', executable, timeout: 45000 });
  assert(run.rc === 0 && run.delivered);
} else if (import.meta.main) await main();
