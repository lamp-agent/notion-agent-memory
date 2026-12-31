import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { runContext } from '../dist/cli/context.js';
import { discoverEnvFile } from '../dist/cli/env.js';
import { bootstrapInput, recallInput } from '../dist/mcp/memory-tools.js';
import { scopePreview } from '../dist/cli/scope-preview.js';
import { readProjectPolicy, selectProject } from '../dist/project-policy.js';
import { projectMemory } from '../dist/mcp/project-reads.js';
import { finalFixture, rich, stdioMeta } from './final-runtime-fixture.mjs';
const query = 'Deployment';
const explicit = 'explicit';
const project = 'alpha';
const alternate = 'beta';
const request = {
  query,
  reinforce: false,
  pin_sources: 'compact',
  detail_level: 'auto_budget',
  max_tokens: 8192,
};
async function fixture(t) {
  const f = await finalFixture(t, { properties: { Tier: 'select' } });
  const page = (scope, key, tier = 'core', source = f.sources[0]) => {
    const p = f.page('Deployment ' + key, source, scope);
    p.properties.Tier = { type: 'select', select: { name: tier } };
    const block = f.append(p, {
      type: 'paragraph',
      paragraph: { rich_text: rich('Deployment uses ' + key + '.') },
    });
    return { id: p.id, block: block.id, key };
  };
  const a = page(project, 'Cobolt'),
    b = page(alternate, 'Scarlet'),
    personal = page('', 'Ivory'),
    global = page('global', 'Saffron');
  const routine = page('', 'Auburn', 'procedural');
  const hidden = page('outside', 'Invisible', 'core', f.sources[1]);
  const options = {
    cwd: dirname(f.cache),
    homeDir: dirname(f.cache),
    env: {
      KB_CACHE_PATH: f.cache,
      NOTION_DATA_SOURCE_ID: f.sources[0],
      KB_PROJECT_POLICY: explicit,
    },
  };
  return { f, a, b, personal, global, routine, hidden, options };
}
const launch = (f, options = {}) =>
  f.launch({ models: false, writes: false, projectPolicy: explicit, ...options });
async function rpc(app, method, args) {
  const res = await app.rpc(method, app.base ? args : { ...args, _meta: stdioMeta });
  assert.ok(!res.error, JSON.stringify(res.error));
  return res.result;
}
async function resource(app, uri) {
  return (await rpc(app, 'resources/read', { uri })).contents[0].text;
}
async function prompt(app, name, args) {
  return (await rpc(app, 'prompts/get', { name, arguments: args })).messages
    .map((m) => m.content.text)
    .join('\n');
}
async function rest(f, app, path, body) {
  const r = await fetch(app.base + '/api/v1/memory/' + path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + f.token },
  });
  assert.equal(r.status, 200);
  return r.json();
}
function only(v, expected) {
  const text = JSON.stringify(v);
  for (const name of ['Cobolt', 'Scarlet', 'Saffron', 'Ivory', 'Auburn', 'Invisible'])
    assert.equal(text.includes(name), expected.includes(name), name + ' in ' + text.slice(0, 300));
}
function needs(result, reason = 'missing_scope') {
  assert.equal(result.scope_required?.reason, reason);
  assert.equal(result.scope_required.action, 'select_scope');
  assert.ok(!('hits' in result));
  only(result, []);
}
function bytes(cache) {
  return ['', '-wal', '-shm', '-journal'].map((s) =>
    existsSync(cache + s) ? [statSync(cache + s).mtimeMs, readFileSync(cache + s)] : null,
  );
}
test('a project choice is explicit, exact and reversible, including personal memory', () => {
  assert.deepEqual(readProjectPolicy({ KB_PROJECT_POLICY: 'legacy' }), { mode: 'legacy' });
  for (const scope of ['', 'global', 'alpha', ' Alpha ', '团队/组']) {
    const policy = readProjectPolicy({ KB_PROJECT_SCOPE: scope });
    assert.equal(policy.mode, explicit);
    assert.deepEqual(selectProject(policy, {}), { kind: 'one', scope });
    needs(selectProject(policy, { scope: 'other' }), 'binding_conflict');
    needs(selectProject(policy, { all_scopes: true }), 'binding_conflict');
  }
  for (const label of ['   ', 'a\nb', 'x'.repeat(257)])
    assert.throws(() => readProjectPolicy({ KB_PROJECT_SCOPE: label }));
  assert.throws(() => readProjectPolicy({ KB_PROJECT_POLICY: 'legacy', KB_PROJECT_SCOPE: '' }));
  assert.throws(() => readProjectPolicy({ KB_PROJECT_POLICY: 'typo' }));
});

for (const http of [false, true])
  test(
    (http ? 'HTTP' : 'stdio') +
      ' prompts, resources and direct calls resolve scope before sync or lookup',
    async (t) => {
      const { f, a, b, personal } = await fixture(t);
      const app = await launch(f, { http, staleSeconds: 3600 });
      needs(await app.call('memory_bootstrap', { sync_if_stale: true, context_query: 'Deploy' }));
      needs(await app.call('memory_recall', { ...request, context_query: 'Deploy' }));
      needs(await app.call('memory_expand', { page_id: a.id }));
      needs(await app.call('kb_search', { query }));
      needs(await app.call('kb_find_similar_or_conflicts', { text: query }));
      for (const uri of ['memory://profile', 'memory://context'])
        assert.match(await resource(app, uri), /which project/i);
      for (const [name, args] of [
        ['load-user-context', { task: query }],
        ['answer-from-memory', { question: query, follow_clues: 'auto' }],
      ])
        assert.match(await prompt(app, name, args), /which project/i);
      if (http) {
        needs(await rest(f, app, 'bootstrap', { sync_if_stale: true }));
        needs(await rest(f, app, 'recall', request));
      }
      assert.equal(f.calls.sourceQueries, 0);
      only(await resource(app, 'memory://context/alpha'), ['Cobolt']);
      assert.equal(f.calls.sourceQueries, 1);
      only(await prompt(app, 'load-user-context', { scope: '', task: query }), ['Ivory', 'Auburn']);
      only(await prompt(app, 'load-user-context', { scope: project, task: query }), ['Cobolt']);
      only(await prompt(app, 'answer-from-memory', { scope: alternate, question: query }), [
        'Scarlet',
      ]);
      const one = await app.call('memory_recall', {
        ...request,
        scope: project,
        decision_context: false,
      });
      assert.deepEqual(
        one.hits.map((h) => h.page_id),
        [a.id],
      );
      assert.equal(one.hits[0].decision.scope, project);
      assert.equal(one.hits[0].expand.decision_context, true);
      only(await app.call('memory_expand', one.hits[0].expand), ['Cobolt']);
      await assert.rejects(
        app.call('memory_expand', { scope: project, page_id: b.id }),
        /unavailable/,
      );
      only(await app.call('memory_bootstrap', { scope: project }), ['Cobolt']);
      only(await app.call('memory_bootstrap', { scope: project, include_global_core: true }), [
        'Cobolt',
        'Ivory',
        'Saffron',
      ]);
      const p = await app.call('memory_recall', { ...request, scope: '' });
      assert.ok(p.hits.some((h) => h.page_id === personal.id));
      only(p, ['Ivory', 'Auburn']);
      if (http) only(await rest(f, app, 'recall', { ...request, scope: alternate }), ['Scarlet']);
      await app.stop();
      const bound = await launch(f, { http, binding: project });
      for (const text of [
        await resource(bound, 'memory://context'),
        await resource(bound, 'memory://profile'),
        await prompt(bound, 'load-user-context', { task: query }),
        await bound.call('memory_bootstrap', {}),
        await bound.call('memory_recall', request),
      ])
        only(text, ['Cobolt']);
      assert.match(await resource(bound, 'memory://context/beta'), /conflicts/);
      for (const [tool, args] of [
        ['memory_expand', { page_id: b.id, scope: alternate }],
        ['memory_recall', { ...request, all_scopes: true }],
        ['memory_bootstrap', { scope: '' }],
        ['kb_search', { query, scope: alternate }],
      ])
        needs(await bound.call(tool, args), 'binding_conflict');
      if (http)
        needs(await rest(f, bound, 'recall', { query, scope: alternate }), 'binding_conflict');
      await bound.stop();
    },
  );

test('a comparison labels and pins every hit and keeps source permissions', async (t) => {
  const { f, hidden } = await fixture(t);
  const full = await launch(f, { extras: true });
  await full.call('kb_sync', { mode: 'full' });
  await full.stop();
  const app = await launch(f);
  const result = await app.call('memory_recall', {
    ...request,
    all_scopes: true,
    context_query: 'Deployment',
  });
  assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
  assert.deepEqual(
    new Set(result.hits.map((h) => h.decision.scope)),
    new Set(['', 'global', project, alternate]),
  );
  assert.ok(!JSON.stringify(result).includes(hidden.id));
  for (const hit of result.hits) {
    assert.equal(hit.expand.scope, hit.decision.scope);
    const read = await app.call('memory_expand', hit.expand);
    assert.equal(read.decisions[0].scope, hit.decision.scope);
  }
  needs(
    await app.call('memory_recall', { ...request, scope: project, all_scopes: true }),
    'ambiguous_scope',
  );
  only(await prompt(app, 'answer-from-memory', { question: query, all_scopes: 'true' }), [
    'Cobolt',
    'Scarlet',
    'Ivory',
    'Saffron',
    'Auburn',
  ]);
  await app.stop();
});

test('offline preview, CLI reads and opt-out agree without touching receipts or cache files', async (t) => {
  const { f, options } = await fixture(t);
  const app = await launch(f, { extras: true });
  await app.call('kb_sync', { mode: 'full' });
  await app.stop();
  const snapshot = bytes(f.cache);
  const preview = (flags = [], o = options) =>
    scopePreview(['preview', ...flags, '--json'], o).then(JSON.parse);
  const omitted = await preview();
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  assert.deepEqual(omitted.legacy.recall, ['', project, alternate, 'global']);
  assert.deepEqual(omitted.legacy.context, ['', 'global']);
  needs(omitted.explicit);
  const selected = await preview(['--scope', project]);
  assert.deepEqual(selected.explicit.recall, [project]);
  assert.deepEqual(selected.legacy.context, ['', project, 'global']);
  assert.deepEqual(selected.explicit.context, [project]);
  assert.deepEqual(
    (await preview(['--scope', project, '--include-global-core'])).explicit.context,
    ['', project, 'global'],
  );
  assert.deepEqual((await preview(['--scope', project, '--no-global'])).legacy.context, [project]);
  assert.deepEqual((await preview(['--personal'])).explicit.context, ['']);
  assert.deepEqual((await preview(['--all-scopes'])).explicit.recall, omitted.legacy.recall);
  only([selected, omitted], []);
  assert.ok(!JSON.stringify(selected).includes('outside'));
  const read = (args = [], o = options) =>
    runCommand('recall', [query, ...args, '--json'], o).then(JSON.parse);
  const context = (args = [], o = options) =>
    runContext(['--query', query, ...args, '--format', 'json'], o).then(JSON.parse);
  needs(await read());
  needs(await context(['--sync-if-stale', '--context-query', 'Deploy']));
  const bound = { ...options, env: { ...options.env, KB_PROJECT_SCOPE: project } };
  needs(await read(['--scope', alternate], bound), 'binding_conflict');
  needs(await context(['--personal'], bound), 'binding_conflict');
  needs((await preview(['--scope', alternate], bound)).explicit, 'binding_conflict');
  assert.match(await runContext(['--format', 'xml'], options), /<scope_required>/);
  assert.match(await runContext(['--format', 'claude-hook'], options), /which project/);
  assert.deepEqual(bytes(f.cache), snapshot);
  await assert.rejects(read(['--personal', '--scope', alternate]), /one project/);
  only(await read(['--personal']), ['Ivory', 'Auburn']);
  only(await context(['--personal']), ['Ivory', 'Auburn']);
  only(await read([], bound), ['Cobolt']);
  only(await context([], bound), ['Cobolt']);
  only(await context(['--include-global-core'], bound), ['Cobolt', 'Saffron', 'Ivory']);
  const legacy = { ...options, env: { ...options.env, KB_PROJECT_POLICY: 'legacy' } };
  only(await read([], legacy), ['Ivory', 'Auburn', 'Cobolt', 'Scarlet', 'Saffron']);
  only(await context([], legacy), ['Ivory', 'Auburn', 'Saffron']);
  only(await read(['--all-scopes']), ['Ivory', 'Auburn', 'Cobolt', 'Scarlet', 'Saffron']);
});
test('a personal binding in the environment survives project env discovery and no-token defaults', async (t) => {
  const { f, options } = await fixture(t);
  const writer = await launch(f);
  await writer.call('kb_sync', { mode: 'full' });
  await writer.stop();
  const dir = join(options.cwd, 'repo');
  mkdirSync(dir);
  const local = { ...options, cwd: dir, env: {} };
  mkdirSync(join(options.homeDir, '.notion-agent-memory'));
  writeFileSync(
    join(options.homeDir, '.notion-agent-memory', '.env'),
    'NOTION_TOKEN=fixture-home\nNOTION_DATA_SOURCE_ID=' +
      f.sources[1] +
      '\nKB_CACHE_PATH=wrong.sqlite',
  );
  writeFileSync(
    join(dir, '.env'),
    'KB_PROJECT_SCOPE=alpha\nKB_PROJECT_POLICY=explicit\nNOTION_DATA_SOURCE_ID=' +
      f.sources[0] +
      '\nKB_CACHE_PATH=' +
      f.cache,
  );
  only(await runContext([], local), ['Cobolt']);
  only(await runCommand('recall', [query], local), ['Cobolt']);
  local.env.KB_PROJECT_SCOPE = '';
  only(await runContext([], local), ['Ivory', 'Auburn']);
  only(await runCommand('recall', [query], local), ['Ivory', 'Auburn']);
  assert.equal(discoverEnvFile(local), join(options.homeDir, '.notion-agent-memory', '.env'));
  assert.equal(
    discoverEnvFile({ ...local, fallback: 'missing-token' }),
    join(options.homeDir, '.notion-agent-memory', '.env'),
  );
  const configured = { ...options, cwd: dir };
  needs(await runCommand('recall', [query, '--json'], configured).then(JSON.parse));
  needs(await runContext(['--format', 'json'], configured).then(JSON.parse));
  needs((await scopePreview(['preview', '--json'], configured).then(JSON.parse)).explicit);
  assert.ok(!existsSync(join(dir, 'wrong.sqlite')));
});

test('blocked selection and passive comparison cannot consume a reminder or replay a new write', async (t) => {
  const { f, a, options } = await fixture(t);
  const app = await launch(f, { writes: true });
  await app.call('kb_sync', { mode: 'full' });
  const data = {
    scope: project,
    page_id: a.id,
    trigger_kind: 'time_window',
    trigger_after_iso: '2000-01-01T00:00:00Z',
    action_payload: 'Confirm the ship time.',
  };
  const receipt = await app.call('memory_arm_trigger', data);
  const input = { ...data, operation_id: receipt.operation_id };
  assert.equal(f.calls.creates, 1);
  needs(await app.call('memory_bootstrap', { context_query: query }));
  needs(await app.call('memory_recall', { query, context_query: query }));
  const all = await app.call('memory_recall', { query, all_scopes: true, context_query: query });
  assert.deepEqual(all.triggered_prospective_memories, []);
  await app.stop();
  const report = JSON.parse(await scopePreview(['preview', '--json'], options));
  assert.ok(report.ok);
  assert.ok(!JSON.stringify(report).includes(data.action_payload));
  const bound = await launch(f, { binding: project, writes: true });
  assert.deepEqual(await bound.call('memory_arm_trigger', input), receipt);
  assert.equal(f.calls.creates, 1);
  const first = await bound.call('memory_bootstrap', { context_query: query });
  assert.ok(JSON.stringify(first.triggered_prospective_memories).includes(data.action_payload));
  assert.deepEqual(
    (await bound.call('memory_bootstrap', { context_query: query })).triggered_prospective_memories,
    [],
  );
  await bound.stop();
});

test('guarded expansion selects all nested selectors before invoking the underlying reader', () => {
  const calls = [];
  const adapter = {
    expand(input) {
      calls.push(input);
      return { content: [] };
    },
  };
  const unbound = projectMemory(adapter, { mode: explicit });
  const bound = projectMemory(adapter, { mode: explicit, binding: project });
  const fail = (reader, input, reason) =>
    needs(JSON.parse(reader.expand(input).content[0].text), reason);
  const pin = (scope) => ({
    ...(scope === undefined ? {} : { scope }),
    chunk_ids: ['block:test'],
    expected_version: 'x'.repeat(43),
  });
  for (const selection of [
    { find_mentions: { expand: pin(alternate) } },
    { read_around: { expand: pin(project), secondary: pin(alternate) } },
    { read_links: { sources: [pin(project), pin(alternate)] } },
    {
      verify_quotes: [
        { expand: pin(project), quotes: [] },
        { expand: pin(alternate), quotes: [] },
      ],
    },
  ])
    fail(bound, selection, 'binding_conflict');
  fail(
    unbound,
    { verify_quotes: [{ expand: pin(project) }, { expand: pin(alternate) }] },
    'mixed_scopes',
  );
  fail(unbound, { read_around: { expand: pin(project), secondary: pin() } }, 'missing_scope');
  assert.equal(calls.length, 0);
  const input = { read_links: { sources: [pin(), pin(project)] } };
  bound.expand(input);
  assert.ok(calls[0].read_links.sources.every((p) => p.scope === project && p.decision_context));
  assert.equal(input.read_links.sources[0].scope, undefined);
});

test('a strict MCP adapter receives only public schema fields after project selection', () => {
  class Adapter {
    selected = project;
    recall(input) {
      assert.equal(this.selected, input.scope);
      return recallInput.parse(input);
    }
    bootstrap(input) {
      assert.equal(this.selected, input.scope);
      return bootstrapInput.parse(input);
    }
  }
  const reader = projectMemory(new Adapter(), { mode: explicit, binding: project });
  assert.deepEqual(reader.recall({ query, decision_context: false }), {
    query,
    scope: project,
    decision_context: true,
  });
  assert.deepEqual(reader.bootstrap({}), { scope: project, decision_context: true });
});
