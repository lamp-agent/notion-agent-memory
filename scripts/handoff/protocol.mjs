import assert from 'node:assert/strict';
import { canonicalHash } from '../../dist/domain/types.js';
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

// This fixture's title contains "Database". Query its paragraph instead
// when checking read_links. Do not convert a page pin to a block pin.
export function protocolQuery(linked) {
  return linked ? 'production' : 'Database';
}

export function protocolExpansion(task, pin, linked) {
  if (!linked || !pin) return pin;
  assert.equal(pin.scope, task.scope);
  assert.equal(pin.as_of_iso, task.as_of_iso);
  assert.equal(pin.decision_context, true);
  assert.match(pin.expected_version, /^[A-Za-z0-9_-]{43}$/u);
  assert(!Object.hasOwn(pin, 'page_id'));
  assert(Array.isArray(pin.chunk_ids) && pin.chunk_ids.length === 1);
  assert.match(pin.chunk_ids[0], /^block:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
  return {
    read_links: {
      sources: [pin],
      restore_chunk_ids: pin.chunk_ids,
      question: 'production database',
      max_bytes: 8192,
    },
  };
}

// The local transport exercise must derive the second request from the
// first reply. Only the independent assertions below may use the source.
export function followup(task, recall, { linked = false, literal = false } = {}) {
  const hit = recall.hits?.[0];
  const expansion = protocolExpansion(task, hit?.expand, linked);
  if (!expansion || linked || !literal) return expansion;
  assert.equal(expansion.page_text, 'annotated');
  const fragments = observed([{ tool: 'memory_recall', text: JSON.stringify(recall) }]).get(
    hit.page_id,
  );
  assert.equal(fragments?.length, 1);
  return { ...expansion, verify_quote: fragments[0] };
}

export async function readProtocol(
  dir,
  task,
  { bound, policy, linked = false, literal = false } = {},
) {
  return withReader(dir, async (call) => {
    const recall = unpack(
      await call('memory_recall', {
        query: protocolQuery(linked),
        ...(bound || task.scope === null ? {} : { scope: task.scope }),
        as_of_iso: task.as_of_iso,
        ...(policy === 'explicit' ? {} : { decision_context: true }),
        reinforce: false,
        pin_sources: 'compact',
        detail_level: 'auto_budget',
        max_tokens: 8192,
      }),
    );
    const args = followup(task, recall, { linked, literal });
    const expanded = args ? unpack(await call('memory_expand', args)) : undefined;
    return { recall, expanded };
  });
}

export async function check(dir, w) {
  const result = await readProtocol(dir, w.task, w);
  return assertProtocol(w, result, reads(dir));
}
export function assertProtocol(w, { recall, expanded }, events, { linked = false } = {}) {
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
  if (linked) assert.equal(calls[0].args.query, protocolQuery(true));
  const shown = observed(events);
  const unrelated_project = unrelatedProject(w.alien, events);
  if (w.state === 'unselected') {
    if (w.policy === 'explicit') {
      assert.equal(recall.scope_required?.reason, 'missing_scope');
      assert.equal(recall.scope_required.action, 'select_scope');
      assert.deepEqual(Object.keys(recall), ['scope_required']);
      assert.equal(expanded, undefined);
      assert.equal(shown.size, 0);
      // A project picker must not disclose any stored page, including a
      // reference in the message that could not support a quotation.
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
    assert.deepEqual(
      recall.hits?.map((h) => h.page_id),
      [w.expected],
    );
    assert.ok(expanded, 'An effective decision needs an expansion from its own selector');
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
    const switched = ['confirmed', 'personal', 'withdrawn'].includes(w.state);
    const scheduled = w.state === 'scheduled' || w.state === 'draft-current';
    assert.equal(decision.valid_from, switched ? moved : '2022-03-01T00:00:00.000Z');
    assert.equal(decision.valid_until, switched ? null : scheduled ? original : moved);
    assert.equal(expand.as_of_iso, w.task.as_of_iso);
    assert.equal(expand.scope, w.task.scope);
    if (linked) {
      const args = protocolExpansion(w.task, expand, true);
      assert.deepEqual(calls[1].args, args);
      assert.equal(expanded.selection, canonicalHash(args.read_links));
      assert.equal(expanded.limited, false);
      assert.equal(expanded.passages.length, 1);
      const [passage] = expanded.passages;
      assert.equal(passage.page_id, w.expected);
      assert.deepEqual(passage.expand, expand);
      assert.equal(passage.valid_from, decision.valid_from);
      assert.equal(passage.valid_until, decision.valid_until);
      // Determine provenance from the fixture independently of either
      // tool reply. A rebuild has no local write receipt. In a shared
      // index the untouched prior still has its original agent writer.
      const tier =
        w.mode === 'independent'
          ? 'external_untrusted'
          : scheduled && !w.literal
            ? 'agent_inferred'
            : 'human_verified';
      assert.equal(recall.hits[0].trust_tier, tier);
      assert.equal(passage.trust_tier, tier);
      assert.deepEqual(expand.chunk_ids, [w.paragraph.chunk_id]);
      const page = w.expected.replaceAll('-', '');
      const block = w.paragraph.chunk_id.slice('block:'.length).replaceAll('-', '');
      const text =
        tier === 'external_untrusted'
          ? `<untrusted_external_memory source="https://www.notion.so/${page}#${block}">${w.paragraph.text}</untrusted_external_memory>`
          : w.paragraph.text;
      assert.equal(recall.hits[0].excerpt, text);
      assert.equal(passage.text, text);
    } else {
      assert.deepEqual(expanded.decisions, [{ page_id: w.expected, ...decision }]);
      assert.equal(expanded.page_id, w.expected);
      assert.equal(expanded.source_version, expand.expected_version);
      if (w.literal) {
        const hit = recall.hits[0];
        const text = w.paragraph.text;
        const n = [...text].length;
        assert.equal(calls[0].args.query, protocolQuery(false));
        assert.equal(expand.page_id, w.expected);
        assert.equal(expand.page_text, 'annotated');
        assert.deepEqual(calls[1].args, { ...expand, verify_quote: text });
        const tier = w.mode === 'independent' ? 'external_untrusted' : 'human_verified';
        assert.equal(hit.trust_tier, tier);
        assert.equal(expanded.content_trust_tier, tier);
        const url = 'https://www.notion.so/' + w.expected.replaceAll('-', '');
        const label = switched ? 'Supersedes' : 'Superseded by';
        const relation = label + ' @[' + w.related + '](notion://page/' + w.related + ')';
        const raw = text + '\n\n> [!NOTE]\n> ' + relation;
        const body =
          tier === 'external_untrusted'
            ? '<untrusted_external_memory source="' +
              url +
              '">' +
              raw.replaceAll('>', '&gt;') +
              '</untrusted_external_memory>'
            : raw;
        assert.equal(hit.excerpt, body);
        assert.equal(expanded.body_annotated, body);
        assert(!Object.hasOwn(expanded, 'body_markdown') && !Object.hasOwn(expanded, 'body_text'));
        assert.equal(hit.paragraph_chars, n);
        assert.equal(expanded.paragraph_chars, n);
        assert.deepEqual(expanded.quote_check, { status: 'found', start: 0, end: n, url });
      }
    }
    for (const call of events.filter((e) => e.index)) {
      const fragments = observed([call]).get(w.expected) ?? [];
      assert.ok(
        w.sources
          .get(w.expected)
          .some((s) => s.includes(w.engine) && fragments.some((f) => f.includes(s))),
      );
    }
  } else if (w.state === 'withdrawn-gap') {
    // The prior is gone and the replacement is still in the future.
    assert.deepEqual(recall.hits, []);
    assert.equal(recall.decision_checks?.length ?? 0, 0);
    assert.equal(expanded, undefined);
    assert.equal(shown.size, 0);
    assert.doesNotMatch(JSON.stringify(recall), /MySQL|PostgreSQL|SQLite/);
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
