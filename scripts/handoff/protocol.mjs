import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { bridge, checkout } from './client.mjs';

// Exercise the very same stdio boundary and evidence cap as a real client.
// This deterministic reader is a protocol check, never a model prediction.
export async function withReader(dir, run, build = checkout) {
  const child = spawn(process.execPath, [bridge, dir, build], {
    cwd: dir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.resume();
  const timeout = setTimeout(() => child.kill(), 20000);
  let id = 0;
  async function rpc(method, params = {}, notify = false) {
    const request = { jsonrpc: '2.0', method, params, ...(notify ? {} : { id: ++id }) };
    child.stdin.write(JSON.stringify(request) + '\n');
    if (notify) return;
    for (;;) {
      const msg = await lines.next();
      if (msg.done) throw new Error('Handoff reader exited early.');
      const response = JSON.parse(msg.value);
      if (response.id !== id) continue;
      if (response.error) throw new Error('Handoff RPC failed.');
      return response.result;
    }
  }
  try {
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'handoff-protocol', version: '1.0.0' },
    });
    await rpc('notifications/initialized', {}, true);
    const tools = await rpc('tools/list');
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['memory_expand', 'memory_recall']);
    return await run((name, args) => rpc('tools/call', { name, arguments: args }));
  } finally {
    child.stdin.end();
    try {
      const [code] = await closed;
      assert.equal(code, 0, 'Handoff reader failed.');
    } finally {
      clearTimeout(timeout);
    }
  }
}
export function unpack(result) {
  assert.ok(!result.isError, 'Handoff tool rejected the request.');
  assert.equal(result.content.length, 1);
  return JSON.parse(result.content[0].text);
}

export async function readProtocol(dir, task) {
  return withReader(dir, async (call) => {
    const recall = unpack(
      await call('memory_recall', {
        query: 'Database',
        ...(task.scope === null ? {} : { scope: task.scope }),
        as_of_iso: task.as_of_iso,
        decision_context: true,
        reinforce: false,
        pin_sources: 'compact',
        detail_level: 'auto_budget',
        max_tokens: 8192,
      }),
    );
    const pin = recall.hits?.[0]?.expand;
    const expanded = pin ? unpack(await call('memory_expand', pin)) : undefined;
    return { recall, expanded };
  });
}
