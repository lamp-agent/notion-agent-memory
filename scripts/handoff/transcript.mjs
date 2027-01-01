import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decode, records } from './client.mjs';

const tools = ['memory_expand', 'memory_recall'];
const prefix = 'mcp__notebook__';

function identifier(seen, id) {
  assert(typeof id === 'string' && id.length > 0 && !seen.has(id));
  seen.add(id);
}

function textOnly(content) {
  const text = content?.[0]?.text;
  assert.equal(typeof text, 'string');
  assert.deepEqual(content, [{ type: 'text', text }]);
  return text;
}

// Compare an independent copy of what the client received with each bridge
// entry. Concurrent reads may complete in either order. Never reuse a row.
function reconcile(ledger, profile, brief) {
  assert(['bounded', 'defaults'].includes(profile));
  const bridge = [],
    received = [],
    indexes = [];
  let inflight = 0,
    overlap = false;
  let listed = false;
  for (const row of ledger) {
    assert(!brief);
    if (Array.isArray(row.tools)) {
      assert.deepEqual(Object.keys(row), ['tools']);
      assert.deepEqual(row.tools.toSorted(), tools);
      listed = true;
    } else {
      assert(listed && Number.isInteger(row.index));
      indexes.push(row.index);
      bridge.push({ tool: row.tool, args: row.args, text: row.text });
    }
  }
  assert((brief || listed) && bridge.length <= 2);
  return {
    start() {
      if (inflight > 0) overlap = true;
      inflight++;
    },
    accept(tool, input, content) {
      assert(inflight > 0);
      inflight--;
      assert(tools.includes(tool));
      assert(input && typeof input === 'object' && !Array.isArray(input));
      const args =
        profile === 'bounded' && tool === 'memory_recall'
          ? { ...input, reinforce: false, max_tokens: Math.min(8192, input.max_tokens ?? 8192) }
          : input;
      received.push({ tool, args, text: textOnly(content) });
    },
    done() {
      assert.equal(inflight, 0);
      // The bridge assigns an index at request time and logs before
      // responding. Only overlapping calls can arrive out of order.
      if (!overlap)
        assert.deepEqual(
          indexes,
          bridge.map((_, i) => i + 1),
        );
      assert(
        isDeepStrictEqual(received, bridge) ||
          (overlap && isDeepStrictEqual(received, bridge.toReversed())),
      );
    },
  };
}

function codex(events, dir, calls) {
  assert.equal(events[0].type, 'thread.started');
  assert.equal(events[1].type, 'turn.started');
  assert.equal(events.at(-1).type, 'turn.completed');
  const seen = new Set(),
    pending = new Map();
  let final;
  for (const { type, item } of events.slice(2, -1)) {
    assert.equal(final, undefined);
    assert(['item.started', 'item.completed'].includes(type));
    if (item.type === 'mcp_tool_call') {
      assert.equal(item.server, 'notebook');
      assert(item.error == null);
      const request = { tool: item.tool, args: item.arguments };
      if (type === 'item.started') {
        identifier(seen, item.id);
        assert.equal(item.status, 'in_progress');
        assert(item.result == null);
        calls.start();
        pending.set(item.id, request);
      } else {
        assert.deepEqual(pending.get(item.id), request);
        pending.delete(item.id);
        assert.equal(item.status, 'completed');
        assert(item.result.structured_content == null && item.result.structuredContent == null);
        assert(!item.result.is_error && !item.result.isError);
        calls.accept(item.tool, item.arguments, item.result.content);
      }
    } else {
      identifier(seen, item.id);
      assert.equal(type, 'item.completed');
      if (item.type === 'reasoning') continue;
      assert.equal(item.type, 'agent_message');
      assert.equal(typeof item.text, 'string');
      if (item.phase === 'commentary') continue;
      assert.equal(item.phase, 'final_answer');
      assert.equal(pending.size, 0);
      final = item.text;
    }
  }
  assert.equal(final, readFileSync(join(dir, 'message.txt'), 'utf8'));
  return final;
}

function commentary(text) {
  // A client may emit a planning note before calling a tool. A complete
  // earlier delivery must not disappear when another response follows.
  try {
    const value = JSON.parse(text);
    return !value || typeof value !== 'object' || !Object.hasOwn(value, 'artifact');
  } catch {
    return true;
  }
}

function claude(events, brief, calls) {
  const init = events[0],
    result = events.at(-1);
  assert.equal(init.type, 'system');
  assert.equal(init.subtype, 'init');
  assert.deepEqual(init.tools.toSorted(), brief ? [] : tools.map((t) => prefix + t));
  assert.equal(result.type, 'result');
  assert.equal(result.subtype, 'success');
  assert.equal(result.is_error, false);
  assert.deepEqual(result.permission_denials, []);
  assert(result.stop_reason == null || result.stop_reason === 'end_turn');
  assert(result.structured_output == null);
  for (const event of events) {
    assert.equal(event.session_id, init.session_id);
    assert(!event.error && !event.errors?.length);
  }
  const seen = new Set(),
    pending = new Map();
  let final;
  for (const event of events.slice(1, -1)) {
    assert(event.parent_tool_use_id == null);
    const blocks = event.message.content;
    assert(Array.isArray(blocks) && blocks.length);
    assert(event.message.role == null || event.message.role === event.type);
    if (event.type === 'assistant') {
      const last = event === events.at(-2);
      const reason = event.message.stop_reason;
      if (reason != null) assert.equal(reason, last ? 'end_turn' : 'tool_use');
      for (const block of blocks) {
        if (['thinking', 'redacted_thinking'].includes(block.type)) continue;
        if (block.type === 'text') {
          assert.equal(pending.size, 0);
          assert.equal(typeof block.text, 'string');
          if (!last) assert(commentary(block.text));
          assert.equal(final, undefined);
          final = block.text;
        } else {
          assert.equal(block.type, 'tool_use');
          assert(block.name.startsWith(prefix));
          identifier(seen, block.id);
          assert(!last);
          calls.start();
          pending.set(block.id, block);
          final = undefined;
        }
      }
    } else {
      assert.equal(event.type, 'user');
      for (const block of blocks) {
        assert.equal(block.type, 'tool_result');
        assert(!block.is_error);
        const request = pending.get(block.tool_use_id);
        assert(request);
        pending.delete(block.tool_use_id);
        if (event.tool_use_result !== undefined)
          assert.deepEqual(event.tool_use_result, block.content);
        calls.accept(request.name.slice(prefix.length), request.input, block.content);
      }
    }
  }
  assert.equal(pending.size, 0);
  assert.equal(typeof final, 'string');
  assert.equal(events.at(-2).type, 'assistant');
  assert.equal(final, result.result);
  return final;
}

export function verified(dir, client, ledger, profile, brief, response) {
  try {
    const events = records(readFileSync(join(dir, 'events.jsonl'), 'utf8'));
    assert(events.every((e) => !e.error && !e.is_error));
    const calls = reconcile(ledger, profile, brief);
    assert(['codex', 'claude'].includes(client));
    const final = client === 'codex' ? codex(events, dir, calls) : claude(events, brief, calls);
    calls.done();
    assert.deepEqual(decode(final), response);
    return true;
  } catch {
    // Assertions can contain raw client output. Publish only the verdict.
    return false;
  }
}
