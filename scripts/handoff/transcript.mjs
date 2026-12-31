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
  const pending = [];
  let listed = false;
  for (const row of ledger) {
    assert(!brief);
    if (Array.isArray(row.tools)) {
      assert.deepEqual(Object.keys(row), ['tools']);
      assert.deepEqual(row.tools.toSorted(), tools);
      listed = true;
    } else {
      assert(listed && Number.isInteger(row.index));
      pending.push(row);
    }
  }
  assert(brief || listed);
  return {
    accept(tool, input, content) {
      assert(tools.includes(tool));
      assert(input && typeof input === 'object' && !Array.isArray(input));
      const args =
        profile === 'bounded' && tool === 'memory_recall'
          ? { ...input, reinforce: false, max_tokens: Math.min(8192, input.max_tokens ?? 8192) }
          : input;
      const text = textOnly(content);
      const i = pending.findIndex(
        (row) => row.tool === tool && row.text === text && isDeepStrictEqual(row.args, args),
      );
      assert(i >= 0);
      pending.splice(i, 1);
    },
    done() {
      assert.equal(pending.length, 0);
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
  const seen = new Set(),
    pending = new Map();
  let final;
  for (const event of events.slice(1, -1)) {
    assert(event.parent_tool_use_id == null);
    const blocks = event.message.content;
    assert(Array.isArray(blocks) && blocks.length);
    if (event.type === 'assistant') {
      for (const block of blocks) {
        if (['thinking', 'redacted_thinking'].includes(block.type)) continue;
        if (block.type === 'text') {
          assert.equal(pending.size, 0);
          assert.equal(typeof block.text, 'string');
          assert.equal(final, undefined);
          final = block.text;
        } else {
          assert.equal(block.type, 'tool_use');
          assert(block.name.startsWith(prefix));
          identifier(seen, block.id);
          pending.set(block.id, block);
          // The text preceding a tool request is commentary.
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
  assert.equal(final, result.result);
  return final;
}

export function verified(dir, client, ledger, profile, brief, response) {
  try {
    const events = records(readFileSync(join(dir, 'events.jsonl'), 'utf8'));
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
