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
    },
  };
  return { f, a, b, personal, global, routine, hidden, options };
}
const launch = (f, options = {}) => f.launch({ models: false, writes: false, ...options });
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
  assert.deepEqual(readProjectPolicy({}), { mode: explicit });
  assert.deepEqual(readProjectPolicy({ KB_PROJECT_POLICY: 'legacy' }), { mode: 'legacy' });
  for (const scope of ['', 'global', 'alpha', ' Alpha ', '团队/组']) {
    const policy = readProjectPolicy({ KB_PROJECT_SCOPE: scope });
    assert.equal(policy.mode, explicit);
    assert.deepEqual(selectProject(policy, {}), { kind: 'one', scope });
    needs(selectProject(policy, { scope: 'other' }), 'binding_conflict');
    needs(selectProject(policy, { all_scopes: true }), 'binding_conflict');
  }
  for (const label of ['   ', 'a\nb', '\uD800'])
    assert.throws(() => readProjectPolicy({ KB_PROJECT_SCOPE: label }));
  assert.throws(() => readProjectPolicy({ KB_PROJECT_POLICY: 'legacy', KB_PROJECT_SCOPE: '' }));
  assert.throws(() => readProjectPolicy({ KB_PROJECT_POLICY: 'typo' }));
  assert.equal(readProjectPolicy({ KB_PROJECT_SCOPE: 'x'.repeat(257) }).binding.length, 257);
  for (const scope of ['\uD800', 'a\0b'])
    needs(selectProject({ mode: explicit }, { scope }), 'invalid_scope');
});

for (const http of [false, true])
  test(
    (http ? 'HTTP' : 'stdio') + ' initialization gives static guidance without a lookup',
    async (t) => {
      const { f } = await fixture(t);
      const params = {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'project-test', version: '1' },
      };
      let guidance;
      for (const options of [{}, { binding: project }, { projectPolicy: 'legacy' }]) {
        const app = await launch(f, { http, ...options });
        const reply = await app.rpc('initialize', params);
        assert.ok(reply.result, JSON.stringify(reply.error));
        if (options.projectPolicy === 'legacy') {
          assert.equal(reply.result.instructions, undefined);
        } else {
          guidance ??= reply.result.instructions;
          assert.equal(reply.result.instructions, guidance);
          assert.match(guidance, /memory_recall/);
          assert.doesNotMatch(guidance, /alpha|Cobolt|fixture-notion/);
          assert.ok(!guidance.includes(f.sources[0]));
        }
        await app.stop();
      }
      if (!http) {
        // A stdio connection negotiates one protocol family on its first request.
        const modern = await launch(f, { binding: alternate });
        assert.equal((await rpc(modern, 'server/discover', {})).instructions, guidance);
        await modern.stop();
      }
      assert.equal(f.calls.sourceQueries, 0);
      assert.equal(f.calls.creates, 0);
    },
  );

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
        ['memory_consolidate', { scope: alternate, dry_run: true }],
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
  const configured = { ...options, cwd: dir, env: { ...options.env, KB_PROJECT_POLICY: explicit } };
  needs(await runCommand('recall', [query, '--json'], configured).then(JSON.parse));
  needs(await runContext(['--format', 'json'], configured).then(JSON.parse));
  needs((await scopePreview(['preview', '--json'], configured).then(JSON.parse)).explicit);
  writeFileSync(
    join(dir, '.env'),
    'NOTION_DATA_SOURCE_ID=' + f.sources[0] + '\nKB_CACHE_PATH=' + f.cache,
  );
  for (const scope of [project, '']) {
    const opts = { ...local, env: { KB_PROJECT_SCOPE: scope } };
    for (const flags of [[], ['--decisions']]) {
      only(await runContext(flags, opts), scope ? ['Cobolt'] : ['Ivory', 'Auburn']);
      only(
        await runCommand('recall', [query, ...flags], opts),
        scope ? ['Cobolt'] : ['Ivory', 'Auburn'],
      );
    }
  }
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

test('retrieval flags cannot drop a token-free local binding on a partially configured client', async (t) => {
  const { f, options } = await fixture(t);
  const app = await launch(f);
  await app.call('kb_sync', { mode: 'full' });
  await app.stop();
  const env = { NOTION_DATA_SOURCE_ID: f.sources[0], KB_CACHE_PATH: f.cache };
  const home = join(options.homeDir, '.notion-agent-memory');
  mkdirSync(home, { recursive: true });
  const dir = join(options.cwd, 'sub');
  mkdirSync(dir);
  const profile =
    'KB_PROJECT_SCOPE=alpha\nNOTION_DATA_SOURCE_ID=' + f.sources[0] + '\nKB_CACHE_PATH=' + f.cache;
  const homeFile = join(home, '.env');
  const localFile = join(dir, '.env');
  const withoutId = 'NOTION_TOKEN=fixture-home\nKB_PROJECT_SCOPE=alpha';
  const other = 'NOTION_DATA_SOURCE_ID=' + f.sources[1] + '\nKB_PROJECT_SCOPE=beta';
  for (const [user, local, path] of [
    [profile, undefined, homeFile],
    [profile, other, homeFile],
    [withoutId, other, homeFile],
    [other, withoutId, localFile],
    [other, profile, localFile],
    [
      other,
      profile.replace(f.sources[0], f.sources[0].replaceAll('-', '').toUpperCase()),
      localFile,
    ],
  ]) {
    writeFileSync(homeFile, user);
    if (local !== undefined) writeFileSync(localFile, local);
    assert.equal(discoverEnvFile({ ...options, env, cwd: dir, fallback: 'retrieval' }), path);
    const opts = { ...options, env, cwd: dir };
    for (const flags of [[], ['--decisions'], ['--personal'], ['--all-scopes']]) {
      const compare = flags[0] === '--all-scopes';
      const incompatible = compare || flags[0] === '--personal';
      const preview = await scopePreview(['preview', ...flags, '--json'], opts).then(JSON.parse);
      assert.equal(preview.configured_policy, explicit);
      const recall = await runCommand('recall', [query, ...flags, '--json'], opts).then(JSON.parse);
      const results = [recall];
      if (!compare)
        results.push(await runContext(['--format', 'json', ...flags], opts).then(JSON.parse));
      if (incompatible) {
        needs(preview.explicit, 'binding_conflict');
        for (const result of results) needs(result, 'binding_conflict');
      } else {
        assert.deepEqual(preview.explicit.recall, [project]);
        for (const result of results) only(result, ['Cobolt']);
      }
    }
  }
});

test('every existing exact project name in a grouped comparison has a usable expansion', async (t) => {
  const { f } = await fixture(t);
  const names = ['x'.repeat(257), 'p\nq', '  '];
  for (const name of names) {
    const p = f.page('Deployment record', f.sources[0], name);
    f.append(p, { type: 'paragraph', paragraph: { rich_text: rich('Deployment record.') } });
  }
  const app = await launch(f);
  await app.call('kb_sync', { mode: 'full' });
  const comparison = await app.call('memory_recall', {
    ...request,
    all_scopes: true,
    pin_sources: 'grouped',
    max_tokens: 32768,
  });
  for (const name of names) {
    const hit = comparison.hits.find((h) => h.expand.scope === name);
    assert.ok(hit, JSON.stringify(name));
    const read = await app.call('memory_expand', hit.expand);
    assert.equal(read.scope_required, undefined);
    assert.equal(read.decisions[0].scope, name);
  }
  await app.stop();
});

test('preview separates bootstrap tiers from query-only semantic memory', async (t) => {
  const { f, options } = await fixture(t);
  const p = f.page('Deployment memo', f.sources[0], 'notes');
  f.append(p, { type: 'paragraph', paragraph: { rich_text: rich('Deployment memo.') } });
  const app = await launch(f);
  await app.call('kb_sync', { mode: 'full' });
  assert.equal((await app.call('memory_bootstrap', { scope: 'notes' })).context, '');
  assert.equal((await app.call('memory_recall', { ...request, scope: 'notes' })).hits.length, 1);
  await app.stop();
  const report = await scopePreview(['preview', '--scope', 'notes', '--json'], options).then(
    JSON.parse,
  );
  for (const row of [report.legacy, report.explicit]) {
    assert.deepEqual(row.recall, ['notes']);
    assert.deepEqual(row.bootstrap, []);
    assert.ok(!row.context.includes('notes'));
    assert.ok(row.context_with_query.includes('notes'));
  }
});

test('consolidation previews select one scope without changing commit or retry input', () => {
  const seen = [];
  const adapter = {
    consolidateMemories(input) {
      seen.push(input);
      return input;
    },
  };
  const unbound = projectMemory(adapter, { mode: explicit });
  const bound = projectMemory(adapter, { mode: explicit, binding: project });
  needs(unbound.consolidateMemories({}));
  needs(bound.consolidateMemories({ scope: alternate, dry_run: true }), 'binding_conflict');
  assert.equal(seen.length, 0);
  assert.deepEqual(bound.consolidateMemories({}), { scope: project });
  assert.deepEqual(unbound.consolidateMemories({ scope: '', dry_run: true }), {
    scope: '',
    dry_run: true,
  });
  const receipt = { dry_run: false, operation_id: '280febbe-de11-40fd-9325-a114fe07d34b' };
  assert.equal(bound.consolidateMemories(receipt), receipt);
  assert.equal(unbound.consolidateMemories(receipt), receipt);
});

test('the default reader retains a single project on every supplemental MCP read', async (t) => {
  const { f } = await fixture(t);
  const paragraph = (p, text) =>
    f.append(p, { type: 'paragraph', paragraph: { rich_text: rich(text) } });
  const ids = [];
  for (const scope of [project, alternate]) {
    const p = f.page('Rollout', f.sources[0], scope);
    const label = scope === project ? 'Emerald' : 'Forbidden';
    ids.push(paragraph(p, 'Orchid migration uses ' + label + ' storage.').id);
    paragraph(p, 'The release window for Orchid is Tuesday in ' + label + '.');
    const extra = f.page('Operations', f.sources[0], scope);
    paragraph(extra, label + ' handles the Orchid cutover.');
  }
  const app = await launch(f);
  await app.call('kb_sync', { mode: 'full' });
  const read = async (scope, index) => {
    const result = await app.call('memory_recall', {
      ...request,
      query: 'Orchid migration',
      scope,
      follow_clues: true,
    });
    const pin = result.hits
      .map((h) => h.expand)
      .find((e) => e.chunk_ids?.includes('block:' + ids[index]));
    assert.ok(pin, JSON.stringify(result));
    assert.equal(pin.scope, scope);
    assert.equal(pin.decision_context, true);
    if (!index) assert.doesNotMatch(JSON.stringify(result), /Forbidden/);
    return pin;
  };
  const source = await read(project, 0),
    other = await read(alternate, 1);
  const quote = (expand, index) => ({
    expand,
    quotes: [{ chunk_id: 'block:' + ids[index], quote: 'Orchid migration' }],
  });
  const requests = (expand) => [
    { read_around: { expand } },
    { find_mentions: { expand, find: 'Orchid' } },
    { read_links: { sources: [expand], question: 'When is the Orchid migration?' } },
    { verify_quotes: [quote(expand, 0)] },
  ];
  const expand = (args) => app.call('memory_expand', args);
  for (const args of requests(source)) {
    const result = await expand(args);
    assert.ok(!result.scope_required && !result.decision_checks?.length, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /Forbidden/);
    assert.match(JSON.stringify(result), /Orchid|matched|passages/);
  }
  const as_of_iso = '2032-03-01T00:00:00.000Z';
  const dated = await app.call('memory_recall', {
    ...request,
    query: 'Orchid migration',
    scope: project,
    as_of_iso,
  });
  const selected = dated.hits.find((h) => h.expand.chunk_ids?.includes('block:' + ids[0])).expand;
  assert.equal(selected.as_of_iso, as_of_iso);
  const linked = await expand({
    read_links: { sources: [selected], question: 'When is the Orchid migration?' },
  });
  assert.match(JSON.stringify(linked.passages), /Tuesday/);
  assert.doesNotMatch(JSON.stringify(linked), /Forbidden/);
  for (const { expand: pin } of linked.passages) {
    assert.equal(pin.as_of_iso, as_of_iso);
    assert.equal(pin.scope, project);
    assert.equal(pin.decision_context, true);
    assert.equal((await expand(pin)).source_version, pin.expected_version);
  }
  const { scope: _, ...unscoped } = source;
  for (const args of requests(unscoped)) needs(await expand(args));
  needs(await expand({ verify_quotes: [quote(source, 0), quote(other, 1)] }), 'mixed_scopes');
  await app.stop();
  const bound = await launch(f, { binding: alternate });
  for (const args of requests(source))
    needs(await bound.call('memory_expand', args), 'binding_conflict');
  await bound.stop();
});

test('a scoped miss can suggest one bilingual query without revealing evidence or changing the budget', async (t) => {
  const { f, options } = await fixture(t);
  const tasks = [
    ['航班', 'flight', 'Flight schedules arrive on Friday.'],
    ['陶瓷', 'ceramics', 'Ceramics are packaged on Monday.'],
    ['蜂蜜', 'honey', 'Honey orders are delivered on Sunday.'],
  ];
  for (const [cn, en, body] of tasks) {
    for (const scope of [project, alternate]) {
      const p = f.page(en, f.sources[0], scope);
      const text = scope === project ? body : cn + ' must not show up in project alpha.';
      f.append(p, { type: 'paragraph', paragraph: { rich_text: rich(text) } });
    }
  }
  const app = await launch(f);
  await app.call('kb_sync', { mode: 'full' });
  const at = '2028-02-01T00:00:00.000Z';
  const lookup = (query, opts = {}) =>
    app.call('memory_recall', { ...request, scope: project, as_of_iso: at, query, ...opts });
  for (const [cn, en, body] of tasks) {
    const empty = await lookup(cn);
    assert.deepEqual(empty.hits, []);
    assert.equal(empty.omitted_hits, 0);
    assert.match(empty.retry_hint, /英文译词/);
    assert.match(empty.retry_hint, /暂停.*询问.*项目.*日期/);
    assert.match(empty.retry_hint, /仅在有新线索/);
    assert.ok(!JSON.stringify(empty).includes(en));
    const size = Buffer.byteLength(JSON.stringify(empty));
    assert.equal(empty.tokens_used, size);
    const small = await lookup(cn, { max_tokens: size - 1 });
    const { retry_hint, tokens_used, ...rest } = empty;
    assert.deepEqual(small, { ...rest, tokens_used: small.tokens_used });
    assert.equal(small.tokens_used, Buffer.byteLength(JSON.stringify(small)));
    assert.deepEqual(await lookup(cn, { max_tokens: size }), empty);
    const found = await lookup(cn + ' ' + en);
    assert.equal(found.retry_hint, undefined);
    assert.ok(found.hits.length);
    assert.ok(found.hits.every((h) => h.decision.scope === project && h.decision.as_of_iso === at));
    assert.doesNotMatch(JSON.stringify(found), /must not show/);
    assert.ok(JSON.stringify(found).includes(body));
  }
  const english = (await lookup('unrecordedtopic')).retry_hint;
  assert.match(english, /translations/);
  assert.match(english, /Pause.*ask which rule or value.*project/);
  assert.match(english, /Retry only for a new lead/);
  const all = await app.call('memory_recall', { query: 'unrecordedtopic', all_scopes: true });
  assert.equal(all.retry_hint, undefined);
  assert.match(await runCommand('recall', ['航班', '--scope', project], options), /英文译词/);
  await app.stop();
});
