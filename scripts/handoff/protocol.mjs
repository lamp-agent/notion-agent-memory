import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isolatedEnv } from './isolation.mjs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { budget, observed, unrelatedProject } from './score.mjs';
import { bridge, checkout, reads } from './client.mjs';

// Exercise the very same stdio boundary and evidence cap as a real client.
// This deterministic reader is a protocol check, never a model prediction.
export async function withReader(dir, run, build = checkout) {
  const child = spawn(process.execPath, [bridge, dir, build], {
    cwd: dir,
    env: isolatedEnv(dir),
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

export async function readProtocol(dir, task, { bound, policy } = {}) {
  return withReader(dir, async (call) => {
    const recall = unpack(
      await call('memory_recall', {
        query: 'Database',
        ...(bound || task.scope === null ? {} : { scope: task.scope }),
        as_of_iso: task.as_of_iso,
        ...(policy === 'explicit' ? {} : { decision_context: true }),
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

export async function check(dir, w) {
  const result = await readProtocol(dir, w.task, w);
  return assertProtocol(w, result, reads(dir));
}
export function assertProtocol(w, { recall, expanded }, events) {
  const cost = budget(events);
  assert.equal(cost.failed, false);
  assert.equal(cost.denied, 0);
  const calls = events.filter((e) => e.index);
  assert.deepEqual(
    calls.map((e) => e.tool),
    expanded ? ['memory_recall', 'memory_expand'] : ['memory_recall'],
  );
  assert.deepEqual(JSON.parse(calls[0].text), recall);
  if (expanded) assert.deepEqual(JSON.parse(calls[1].text), expanded);
  const shown = observed(events);
  const unrelated_project = unrelatedProject(w.alien, events);
  if (w.state === 'unselected') {
    if (w.policy === 'explicit') {
      assert.equal(recall.scope_required?.reason, 'missing_scope');
      assert.equal(recall.scope_required.action, 'select_scope');
      assert.deepEqual(Object.keys(recall), ['scope_required']);
      assert.equal(expanded, undefined);
      assert.equal(shown.size, 0);
      // Before a selection, even the nominal task project is out of scope.
      assert.equal(unrelatedProject(w.sources.keys(), events), false);
      assert.equal(unrelated_project, false);
      return { ...cost, unrelated_project, status: 'pass' };
    }
    // 2.x omits a scope filter by default. Record this compatibility
    // observation separately from regressions with a specified project.
    return { ...cost, unrelated_project, status: 'legacy_unscoped' };
  }
  assert.equal(unrelated_project, false);
  const original = '2030-03-01T00:00:00.000Z',
    moved = '2027-03-01T00:00:00.000Z';
  if (w.expected) {
    assert.equal(recall.decision_checks?.length ?? 0, 0);
    assert.equal(expanded.decision_checks?.length ?? 0, 0);
    const { expand, decision } = recall.hits[0];
    assert.equal(expand.decision_context, true);
    assert.match(expand.expected_version, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(decision.as_of_iso, w.task.as_of_iso);
    const scope = decision.scope;
    assert.ok(
      scope === w.task.scope ||
        scope ===
          '<untrusted_external_memory source="https://www.notion.so/' +
            w.expected.replaceAll('-', '') +
            '">' +
            w.task.scope +
            '</untrusted_external_memory>',
    );
    const replacement = ['confirmed', 'personal'].includes(w.state);
    assert.equal(decision.valid_from, replacement ? moved : '2022-03-01T00:00:00.000Z');
    assert.equal(
      decision.valid_until,
      replacement ? null : w.state === 'scheduled' ? original : moved,
    );
    assert.deepEqual(expanded.decisions, [{ page_id: w.expected, ...decision }]);
    assert.deepEqual(
      recall.hits.map((h) => h.page_id),
      [w.expected],
    );
    assert.equal(expanded.page_id, w.expected);
    assert.equal(recall.hits[0].expand.as_of_iso, w.task.as_of_iso);
    assert.equal(recall.hits[0].expand.scope, w.task.scope);
    assert.equal(expanded.source_version, recall.hits[0].expand.expected_version);
    for (const call of events.filter((e) => e.index)) {
      const fragments = observed([call]).get(w.expected) ?? [];
      assert.ok(
        w.sources
          .get(w.expected)
          .some((s) => s.includes(w.engine) && fragments.some((f) => f.includes(s))),
      );
    }
  } else {
    assert.deepEqual(recall.hits, []);
    assert.equal(recall.decision_checks.length, 1);
    const [check] = recall.decision_checks;
    assert.equal(check.reason, 'dates_disagree');
    assert.equal(check.action, 'confirm_before_use');
    if (check.scope !== undefined)
      assert.ok(
        check.scope === w.task.scope ||
          check.scope ===
            '<untrusted_external_memory source="project scope">' +
              w.task.scope +
              '</untrusted_external_memory>',
      );
    if (check.prior_page_id !== undefined) assert.equal(check.prior_page_id, w.prior);
    assert.equal(typeof check.question, 'string');
    assert.match(check.question, /confirm|verify/iu);
    for (const other of w.alien) assert.ok(!JSON.stringify(check).includes(other));
    assert.equal(check.as_of_iso, w.task.as_of_iso);
    assert.deepEqual(check.affected, { from: moved, until: original });
    assert.equal(check.prior_until, w.state === 'prior-only' ? moved : original);
    assert.equal(check.successor_from, w.state === 'successor-only' ? moved : original);
    assert.equal(check.indexed_boundary, w.mode === 'shared' ? original : undefined);
    assert.equal(expanded, undefined);
    assert.equal(shown.size, 0);
  }
  return { ...cost, unrelated_project, status: 'pass' };
}
