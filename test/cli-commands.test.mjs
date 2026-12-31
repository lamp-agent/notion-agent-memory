import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { supportsNodeVersion } from '../dist/version.js';
import { rich } from './final-runtime-fixture.mjs';
import { cliFixture as fixture } from './cli-fixture.mjs';

test('doctor checks the selected env, SQLite integrity, providers and isolated harness configs', async (t) => {
  const f = await fixture(t);
  const codexPath = join(f.home, '.codex', 'config.toml');
  await mkdir(dirname(codexPath));
  await writeFile(codexPath, '[mcp_servers.notion_agent_memory]\ncommand = "node"\n');
  const offline = await f.json('doctor', '--offline');
  assert.equal(offline.ok, true);
  assert.equal(offline.node.ok, true);
  assert.deepEqual(offline.required, { NOTION_TOKEN: true, NOTION_DATA_SOURCE_ID: true });
  assert.equal(offline.env_file.path, f.file);
  assert.equal(offline.env_file.present, true);
  if (process.platform !== 'win32') assert.equal(offline.env_file.private, true);
  assert.ok(offline.cache.schema_version > 0);
  assert.equal(offline.cache.quick_check, 'ok');
  assert.equal(offline.cache.pages, 0);
  assert.deepEqual(offline.cache.tiers, { core: 0, semantic: 0, procedural: 0, episodic: 0 });
  assert.ok(Object.hasOwn(offline.providers, 'embedding_model'));
  assert.equal(offline.notion.status, 'offline');
  assert.equal(offline.decision_schema, null);
  for (const name of ['codex', 'cursor', 'windsurf', 'antigravity', 'claude-code']) {
    const client = offline.harnesses.find((h) => h.client === name);
    assert.ok(client, name);
    assert.equal(client.connected, name === 'codex');
    assert.ok(client.path.startsWith(f.home), client.path);
    assert.match(client.command, new RegExp('connect ' + name));
  }
  const online = await f.json('doctor');
  assert.equal(online.notion.status, 'reachable');
  assert.equal(online.ok, true);
  assert.deepEqual(online.decision_schema, {
    ready: false,
    missing: ['Valid From', 'Valid Until', 'Superseded By'],
    issues: [],
  });
});

test('doctor checks decision history on the primary schema GET, including self-relation targets and native status choices', async (t) => {
  const f = await fixture(t, false);
  const id = f.sources[0];
  const relation = {
    type: 'single_property',
    data_source_id: id.replaceAll('-', '').toUpperCase(),
  };
  const options = [{ name: 'Fact' }, { name: 'Superseded' }];
  const properties = {
    Name: { type: 'title' },
    'VALID FROM': { type: 'date' },
    'Valid Until': { type: 'date' },
    'Superseded by': { type: 'relation', relation },
    'Epistemic Status': { type: 'status', status: { options } },
    Status: { type: 'select', select: { options: [{ name: 'In Progress' }] } },
  };
  const check = async (json = true) => {
    let requests = 0;
    const result = await runCommand('doctor', ['--env-file', f.file, ...(json ? ['--json'] : [])], {
      cwd: f.cwd,
      homeDir: f.home,
      env: {},
      fetch: async (url, init) => {
        requests++;
        assert.equal(init.method, 'GET');
        assert.equal(new URL(url).pathname, '/v1/data_sources/' + id);
        return Response.json({ id, object: 'data_source', properties });
      },
    });
    assert.equal(requests, 1);
    if (!json) return result;
    const report = JSON.parse(result);
    assert.equal(report.ok, true);
    return report.decision_schema;
  };
  assert.deepEqual(await check(), { ready: true, missing: [], issues: [] });
  relation.type = 'dual_property';
  assert.match(await check(false), /ready · schema only/);
  relation.data_source_id = randomUUID();
  options.pop();
  const incompatible = await check();
  assert.equal(incompatible.ready, false);
  assert.deepEqual(incompatible.missing, []);
  assert.match(incompatible.issues[0], /different data source/);
  assert.match(incompatible.issues[1], /fact and superseded/);
  delete relation.data_source_id;
  delete properties['Epistemic Status'];
  properties['VALID FROM'].type = 'rich_text';
  const limited = await check(false);
  assert.match(limited, /Check Valid From/);
  assert.match(limited, /Cannot verify the Superseded By target/);
  assert.match(limited, /Check Status/);
});

test('doctor enforces the package minimum Node release down to the patch version', () => {
  assert.equal(supportsNodeVersion('24.0.0'), false);
  assert.equal(supportsNodeVersion('24.22.0'), false);
  assert.equal(supportsNodeVersion('24.22.1-rc.1'), false);
  assert.equal(supportsNodeVersion('24.22.1'), true);
  assert.equal(supportsNodeVersion('25.0.0'), true);
});

test('doctor validates runtime settings during offline checks', async (t) => {
  const f = await fixture(t);
  const base = (await readFile(f.file, 'utf8')).replace(/^KB_ENABLE_WRITES=.*$/m, '');
  for (const [name, value] of [
    ['KB_TOOLSET', 'invalid'],
    ['KB_ENABLE_WRITES', 'yes'],
    ['KB_AUTO_SYNC_STALE_SECONDS', '-1'],
  ]) {
    await writeFile(f.file, base + '\n' + name + '=' + value);
    await assert.rejects(f.run('doctor', '--offline', '--json'), (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.notion.status, 'offline');
      assert.equal(report.cache.quick_check, 'ok');
      assert.ok(report.errors.some((message) => message.includes(name)));
      return true;
    });
  }
});

test('sync and status reflect full, incremental, single-page and tombstone inventories', async (t) => {
  const f = await fixture(t);
  const core = f.page('Shared preferences', f.sources[0], 'global');
  core.properties.Tier = { type: 'select', select: { name: 'core' } };
  f.append(core, { type: 'paragraph', paragraph: { rich_text: rich('Prefer structured logs.') } });
  const previous = f.page('Previous project', f.sources[0], 'catalog');
  previous.properties.Tier = { type: 'select', select: { name: 'episodic' } };
  const full = await f.json('sync', '--mode', 'full');
  assert.equal(full.mode, 'full');
  assert.equal(full.pagesUpdated, 2);
  const status = await f.json('status');
  assert.equal(status.pages, 2);
  assert.deepEqual(status.tiers, { core: 1, semantic: 0, procedural: 0, episodic: 1 });
  assert.ok(status.chunks >= 2);
  assert.equal(status.embeddings, 0);
  assert.ok(Number.isSafeInteger(status.pending_jobs));
  assert.ok(status.sources.some((s) => s.data_source_id === f.sources[0]));
  assert.ok(Number.isFinite(Date.parse(status.last_sync)));
  const next = f.page('Indexed incrementally', f.sources[0], 'catalog');
  assert.equal((await f.json('sync', '--mode', 'incremental')).mode, 'incremental');
  assert.equal((await f.json('status')).pages, 3);
  next.last_edited_time = f.time();
  assert.equal((await f.json('sync', '--page', next.id)).mode, 'page');
  previous.in_trash = true;
  const sweep = await f.json('sync', '--mode', 'tombstone_sweep');
  assert.equal(sweep.mode, 'tombstone_sweep');
  assert.equal(sweep.pagesArchivedTombstoned, 1);
  assert.equal((await f.json('status')).pages, 2);
});

test('doctor reports missing credentials and a corrupt cache as machine-readable diagnostics', async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.file,
    [
      'NOTION_DATA_SOURCE_ID=' + f.sources[0],
      'KB_CACHE_PATH=' + JSON.stringify(f.cache.replaceAll('\\', '/')),
    ].join('\n'),
  );
  await writeFile(f.cache, 'This is not a SQLite database.');
  await assert.rejects(f.run('doctor', '--offline', '--json'), (error) => {
    assert.ok(error.code > 0);
    const report = JSON.parse(error.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.required.NOTION_TOKEN, false);
    assert.equal(report.required.NOTION_DATA_SOURCE_ID, true);
    assert.ok(report.errors.some((message) => /cache|sqlite|database/i.test(message)));
    assert.ok(report.harnesses.length >= 5);
    return true;
  });
});

test('remember captures typed properties under auto-scope and recall returns scoped block citations', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, '.notion-memory.json'), JSON.stringify({ scope: 'build' }));
  const text = 'Persist the periwinkle checkpoint after every stage.';
  const receipt = await f.json(
    'remember',
    text,
    '--title',
    'Build checkpoints',
    '--auto-scope',
    '--tier',
    'procedural',
    '--status',
    'fact',
    '--importance',
    '0.8',
  );
  assert.equal(receipt.action, 'ADD');
  assert.equal(f.calls.creates, 1);
  const p = f.pages.get(receipt.page_id);
  assert.equal(p.properties.Name.title[0].text.content, 'Build checkpoints');
  assert.equal(p.properties.Scope.rich_text[0].text.content, 'build');
  assert.equal(p.properties.Tier.select.name, 'procedural');
  assert.equal(p.properties.Status.select.name, 'fact');
  assert.equal(p.properties.Importance.number, 0.8);
  const block = [...f.blocks.values()].find((b) =>
    b.paragraph?.rich_text.some((r) => r.text.content.includes('periwinkle')),
  );
  assert.ok(block);
  const result = await f.json('recall', 'periwinkle', '--auto-scope', '--limit', '1');
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0];
  assert.equal(hit.page_id, p.id);
  assert.ok(Number.isFinite(hit.memory_score));
  const anchor = '#' + block.id.replaceAll('-', '');
  assert.ok([hit, ...hit.additional_citations].some((c) => c.url.endsWith(anchor)));
  const human = await f.run('recall', 'periwinkle', '--scope', 'build');
  assert.ok(human.stdout.includes(anchor));
  assert.match(human.stdout, /score/i);
  assert.equal((await f.json('recall', 'periwinkle', '--scope', 'elsewhere')).hits.length, 0);
  const earlier = await f.json(
    'recall',
    'periwinkle',
    '--auto-scope',
    '--as-of',
    '2000-01-01T00:00:00Z',
  );
  assert.equal(earlier.hits.length, 0);
  const compact = await f.json(
    'recall',
    'periwinkle',
    '--auto-scope',
    '--history',
    '--detail',
    'l0',
    '--max-tokens',
    '1500',
  );
  assert.equal(compact.hits[0].detail_level, 'l0');
  assert.ok(compact.tokens_used <= 1500);
});

test('an explicit CLI write and its reads preserve spaces in a project name across a full sync', async (t) => {
  const f = await fixture(t);
  const scope = '  Build α　';
  await writeFile(join(f.cwd, '.notion-memory.json'), JSON.stringify({ scope }));
  const receipt = await f.json('remember', 'Preserve the periwinkle checkpoint.', '--scope', scope);
  const next = await f.json('remember', 'Review the periwinkle license.', '--auto-scope');
  for (const id of [receipt.page_id, next.page_id]) {
    assert.equal(f.pages.get(id).properties.Scope.rich_text[0].text.content, scope);
  }
  await f.json('sync', '--mode', 'full');
  for (const selection of [['--scope', scope], ['--auto-scope']]) {
    const hits = (await f.json('recall', 'periwinkle', ...selection)).hits;
    assert.deepEqual(new Set(hits.map((h) => h.page_id)), new Set([receipt.page_id, next.page_id]));
    assert.ok(hits.every((h) => h.expand.scope === scope && h.decision.scope === scope));
  }
  assert.equal((await f.json('recall', 'periwinkle', '--scope', scope.trim())).hits.length, 0);
  assert.equal(f.calls.creates, 2);
});

test('a legacy CLI write retains its original operation ID and trimmed request after upgrade', async (t) => {
  const f = await fixture(t);
  const settings = await readFile(f.file, 'utf8');
  const scope = '  catalog  ';
  const id = randomUUID();
  const args = ['remember', 'Save the pelican review order.', '--operation-id', id, '--scope'];
  await writeFile(f.file, settings + '\nKB_PROJECT_POLICY=legacy\n');
  const legacy = await f.json(...args, scope);
  assert.equal(
    f.pages.get(legacy.page_id).properties.Scope.rich_text[0].text.content,
    scope.trim(),
  );
  await writeFile(f.file, settings);
  const originalWrites = f.calls.writes.length;
  await assert.rejects(f.run(...args, scope), (error) => {
    assert.ok(error.stderr.includes(id));
    assert.match(error.stderr, /different memory request/);
    return true;
  });
  assert.equal(f.calls.writes.length, originalWrites);
  assert.deepEqual(await f.json(...args, scope.trim()), legacy);
  await writeFile(f.file, settings + '\nKB_PROJECT_POLICY=legacy\n');
  assert.deepEqual(await f.json(...args, scope), legacy);
  assert.equal(f.calls.creates, 1);
});

test('a read binding never redirects an explicitly personal or unscoped CLI write', async (t) => {
  const f = await fixture(t);
  const settings = await readFile(f.file, 'utf8');
  await writeFile(f.file, settings + '\nKB_PROJECT_SCOPE=catalog\n');
  const id = randomUUID();
  const args = [
    'remember',
    'Store the personal chartreuse reminder.',
    '--operation-id',
    id,
    '--personal',
  ];
  const first = await f.json(...args);
  assert.deepEqual(await f.json(...args), first);
  const second = await f.json('remember', 'Store the personal chartreuse instruction.');
  const bound = await f.json('recall', 'chartreuse');
  assert.equal(bound.hits.length, 0);
  await writeFile(f.file, settings);
  const hits = (await f.json('recall', 'chartreuse', '--personal')).hits;
  assert.deepEqual(new Set(hits.map((h) => h.page_id)), new Set([first.page_id, second.page_id]));
  assert.equal(f.calls.creates, 2);
});

test('ambiguous selectors and malformed local project names stop before a CLI write', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.run('remember', 'Check selection', '--scope', 'catalog', '--personal'),
    /one project selection/,
  );
  for (const scope of ['cat\0alog', 'cat\uD800alog']) {
    await writeFile(join(f.cwd, '.notion-memory.json'), JSON.stringify({ scope }));
    await assert.rejects(
      f.run('remember', 'Check selection', '--auto-scope'),
      /Unicode project name/,
    );
  }
  assert.equal(f.calls.writes.length, 0);
});

test('guarded CLI recall checks the same launch profile as context and serve', async (t) => {
  const f = await fixture(t);
  const text = 'The gentian checkpoint is here.';
  const receipt = await f.json('remember', text, '--scope', 'catalog');
  await writeFile(f.file, (await readFile(f.file, 'utf8')) + '\nKB_PROJECT_SCOPE=catalog\n');
  const guarded = await f.json('recall', 'gentian', '--guard-profile');
  assert.equal(guarded.hits[0].page_id, receipt.page_id);
  assert.equal(guarded.hits[0].expand.scope, 'catalog');
  const options = { cwd: f.cwd, homeDir: f.home, env: { KB_PROJECT_SCOPE: 'billing' } };
  const args = ['gentian', '--guard-profile'];
  await assert.rejects(runCommand('recall', args, options), /requires --env-file/);
  await assert.rejects(runCommand('recall', [...args, '--env-file', f.file], options), /conflicts/);
  assert.equal(f.calls.creates, 1);
});

test('remember replays a supplied operation ID across CLI sessions', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  const args = ['remember', 'Save the agreed review order.', '--operation-id', id];
  const original = await f.json(...args);
  assert.equal(original.operation_id, id);
  assert.deepEqual(await f.json(...args), original);
  assert.ok((await f.run(...args)).stdout.includes(id));
  await assert.rejects(f.run('remember', 'A different request', '--operation-id', id), (error) => {
    assert.ok(error.stderr.includes(id));
    return true;
  });
  await assert.rejects(
    f.run('remember', 'Invalid request', '--operation-id', 'bad-id'),
    /must be a UUID/,
  );
  assert.equal(f.calls.creates, 1);
});

test('disabled writes and invalid options fail cleanly before any remote mutation', async (t) => {
  const f = await fixture(t, false);
  for (const [args, hint] of [
    [['remember', 'Retain my preference'], /KB_ENABLE_WRITES=true/],
    [['sync', '--mode', 'purge'], /mode/i],
    [['recall', 'query', '--limit', '0'], /limit|integer/i],
    [['recall', 'query', '--compact', '--grouped'], /--compact.*--grouped/],
    [['recall', 'query', '--grouped', '--detail', 'l1'], /--grouped.*auto_budget/],
    [['recall', 'query', '--grouped', '--follow-clues', '--history'], /--follow-clues.*--history/],
    [['recall', 'query', '--follow-clues', '--detail', 'l2'], /--follow-clues.*auto_budget/],
    [['recall', 'query', '--follow-clues', '--history'], /--follow-clues.*--history/],
    [['recall', 'query', '--follow-clues', '--as-of', '2025-02-01'], /--follow-clues.*--as-of/],
  ]) {
    await assert.rejects(f.run(...args), (error) => {
      assert.ok(error.code > 0);
      assert.match(error.stderr, hint);
      assert.doesNotMatch(error.stderr + error.stdout, /fixture-notion/);
      return true;
    });
  }
  assert.equal(f.calls.writes.length, 0);
});

test('supplementary answers keep the same block anchor through the CLI, MCP and expansion', async (t) => {
  const f = await fixture(t, false);
  const page = f.page('Schedule');
  const add = (content) =>
    f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(content) } });
  add('Where is the Bleuet workshop?');
  const answer = add('Room 704 in the west wing.');
  const anchor = '#' + answer.id.replaceAll('-', '');
  await f.json('sync', '--mode', 'full');
  const args = [
    'recall',
    'Bleuet',
    '--scope',
    'project',
    '--detail',
    'auto_budget',
    '--max-tokens',
    '2500',
  ];
  const { stdout } = await f.run(...args);
  assert.match(stdout, /Room 704/);
  assert.ok(stdout.includes(anchor));
  const compact = await f.run(...args, '--compact');
  assert.ok(compact.stdout.includes(anchor));
  assert.doesNotMatch(compact.stdout, /undefined/);
  const json = await f.json(...args);
  const app = await f.launch({ models: false, writes: false, toolset: 'memory' });
  const result = await app.call('memory_recall', {
    query: 'Bleuet',
    scope: 'project',
    detail_level: 'auto_budget',
    max_tokens: 2500,
    reinforce: false,
  });
  const [item] = result.hits[0].supporting_passages;
  assert.deepEqual(item, json.hits[0].supporting_passages[0]);
  assert.equal(item.block_id, answer.id);
  assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
  assert.ok(result.tokens_used <= 2500);
  const full = await app.call('memory_expand', {
    page_id: item.page_id,
    scope: 'project',
    chunk_ids: [item.chunk_id],
  });
  assert.match(JSON.stringify(full), /Room 704/);
});

// Current reads take their timestamp inside separate SQLite snapshots.
// Compare every other field, including the edition pins and exact wire sizes.
function sameCurrent(actual, expected) {
  const normalized = (value) => {
    const copy = structuredClone(value);
    const hits = copy.hits ?? [copy];
    const time = hits[0].decision.as_of_iso;
    assert.equal(new Date(time).toISOString(), time);
    for (const hit of hits) {
      assert.equal(hit.decision.as_of_iso, time);
      hit.decision.as_of_iso = 'current';
    }
    return copy;
  };
  assert.deepEqual(normalized(actual), normalized(expected));
}

test('grouped recall shares CLI and MCP selectors and verifies quotes with per-block versions', async (t) => {
  const f = await fixture(t, false);
  const page = f.page('Itinerary');
  const quotes = ['Where is the Vesper workshop?', 'Room 805 in the east wing.'];
  const blocks = quotes.map((text) =>
    f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(text) } }),
  );
  await f.json('sync', '--mode', 'full');
  const args = ['recall', 'Vesper', '--scope', 'project', '--max-tokens', '4096'];
  const compact = await f.json(...args, '--compact', '--detail', 'auto_budget');
  const grouped = await f.json(...args, '--grouped');
  const [hit] = grouped.hits;
  assert.deepEqual(
    hit.expand.chunk_ids,
    blocks.map((block) => 'block:' + block.id),
  );
  assert.equal(hit.expand.scope, 'project');
  assert.equal(hit.supporting_passages, undefined);
  assert.equal(hit.grouped_passages.length, 1);
  const [answer] = hit.grouped_passages;
  assert.match(answer.excerpt, /Room 805/);
  assert.deepEqual(Object.keys(answer).sort(), ['detail_level', 'excerpt', 'matched_via']);
  assert.equal(answer.matched_via, 'adjacent');
  assert.ok(grouped.tokens_used < compact.tokens_used);
  assert.equal(grouped.tokens_used, Buffer.byteLength(JSON.stringify(grouped)));
  sameCurrent(await f.json(...args, '--grouped', '--follow-clues'), grouped);
  const { stdout } = await f.run(...args, '--grouped');
  for (const [i, block] of blocks.entries()) {
    assert.ok(stdout.includes(quotes[i]));
    assert.ok(stdout.includes(page.url + '#' + block.id.replaceAll('-', '')));
  }
  assert.doesNotMatch(stdout, /undefined|NaN/);

  const app = await f.launch({ models: false, writes: false, toolset: 'memory' });
  const recall = (options) =>
    app.call('memory_recall', {
      query: 'Vesper',
      scope: 'project',
      max_tokens: 4096,
      pin_sources: 'grouped',
      reinforce: false,
      ...options,
    });
  await assert.rejects(recall(), /grouped.*auto_budget/);
  await assert.rejects(recall({ detail_level: 'l1' }), /grouped.*auto_budget/);
  sameCurrent(await recall({ detail_level: 'auto_budget' }), grouped);
  await assert.rejects(
    app.call('memory_expand', { ...hit.expand, chunk_ids: [hit.expand.chunk_ids[0]] }),
    /selection changed/,
  );
  const full = await app.call('memory_expand', hit.expand);
  assert.equal(full.source_version, hit.expand.expected_version);
  assert.deepEqual(
    full.chunks.map((chunk) => chunk.chunk_id),
    hit.expand.chunk_ids,
  );
  for (const [i, chunk] of full.chunks.entries()) {
    assert.notEqual(chunk.expand.expected_version, hit.expand.expected_version);
    const check = await app.call('memory_expand', { ...chunk.expand, verify_quote: quotes[i] });
    assert.equal(check.quote_check.status, 'found');
    assert.equal(check.quote_check.url, chunk.url);
  }
  const at = '2099-01-01T00:00:00.000Z';
  const history = await f.json(...args, '--grouped', '--history', '--as-of', at);
  assert.equal(history.hits[0].expand.include_history, true);
  assert.equal(history.hits[0].expand.as_of_iso, at);
  assert.deepEqual(
    await recall({ detail_level: 'auto_budget', include_history: true, as_of_iso: at }),
    history,
  );
  assert.equal(f.calls.writes.length, 0);
});

test('MCP checks selected quotes in request order across grouped CLI results', async (t) => {
  const f = await fixture(t, false);
  function pair(title, question, answer) {
    const page = f.page(title);
    return [question, answer].map((text) =>
      f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(text) } }),
    );
  }
  const [where, room] = pair('Itinerary', 'Where is the Vesper workshop?', 'Room 805.');
  const [when, time] = pair('Calendar', 'When is the Vesper workshop?', 'Tuesday at noon.');
  await f.json('sync', '--mode', 'full');
  const { hits } = await f.json(
    'recall',
    'Vesper',
    '--scope',
    'project',
    '--grouped',
    '--max-tokens',
    '8192',
  );
  const id = (block) => 'block:' + block.id;
  const group = (block) => hits.find((h) => h.expand.chunk_ids?.includes(id(block))).expand;
  const place = group(room);
  const schedule = group(time);
  assert.deepEqual(place.chunk_ids, [id(where), id(room)]);
  assert.deepEqual(schedule.chunk_ids, [id(when), id(time)]);

  const app = await f.launch({ models: false, writes: false, toolset: 'memory' });
  const verify_quotes = [
    {
      expand: place,
      quotes: [
        { chunk_id: id(room), quote: '805' },
        { chunk_id: id(where), quote: 'Room 805.' },
      ],
    },
    { expand: schedule, quotes: [{ chunk_id: id(time), quote: 'Tuesday' }] },
  ];
  const result = await app.call('memory_expand', { verify_quotes });
  assert.deepEqual(
    result.quote_checks.map(({ source_version, chunk, quote_check }) => [
      source_version,
      chunk.chunk_id,
      quote_check.status,
    ]),
    [
      [place.expected_version, id(room), 'found'],
      [place.expected_version, id(where), 'not_found_in_window'],
      [schedule.expected_version, id(time), 'found'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(result), /When is the Vesper workshop/);
  const requests = verify_quotes.flatMap((group) => group.quotes);
  for (const [
    i,
    { chunk, quote_check, warning_flags, text_offset },
  ] of result.quote_checks.entries()) {
    assert.deepEqual(chunk.expand.chunk_ids, [requests[i].chunk_id]);
    assert.equal(chunk.expand.scope, 'project');
    const single = await app.call('memory_expand', {
      ...chunk.expand,
      verify_quote: requests[i].quote,
    });
    assert.deepEqual(quote_check, single.quote_check);
    assert.deepEqual(warning_flags, single.warning_flags);
    assert.equal(text_offset, 0);
  }
  assert.equal(f.calls.writes.length, 0);
});

test('CLI and MCP follow local clues only on request and return the same related citation', async (t) => {
  const f = await fixture(t, false);
  const add = (title, text) =>
    f.append(f.page(title), { type: 'paragraph', paragraph: { rich_text: rich(text) } });
  add('Estimate', 'The signed contract courier works with Birch River Logistics.');
  add('Workshop', 'The framed artwork goes to the Ivory Lantern workshop.');
  const dock = add('Directions', 'Birch River Logistics drops off at Ivory Lantern, Dock 17.');
  await f.json('sync', '--mode', 'full');
  const query =
    'Which courier handles the signed contract, and where should the framed artwork be delivered?';
  const args = ['recall', query, '--scope', 'project', '--max-tokens', '8192'];
  const direct = await f.json(...args, '--compact', '--detail', 'auto_budget');
  assert.equal(direct.hits.length, 2);
  assert.ok(direct.hits.every((h) => h.expand.expected_version));
  assert.doesNotMatch(JSON.stringify(direct), /Dock 17/);

  const result = await f.json(...args, '--follow-clues');
  sameCurrent(await f.json(...args, '--follow-clues', '--grouped'), result);
  const related = result.hits.find((h) => h.matched_via === 'related');
  assert.ok(related);
  assert.deepEqual(related.expand.chunk_ids, ['block:' + dock.id]);
  assert.equal(related.expand.scope, 'project');
  assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
  assert.ok(result.tokens_used <= 8192);
  const { stdout } = await f.run(...args, '--follow-clues');
  assert.match(stdout, /related/);
  assert.match(stdout, /Dock 17/);
  assert.ok(stdout.includes('#' + dock.id.replaceAll('-', '')));
  assert.doesNotMatch(stdout, /undefined|NaN/);

  const app = await f.launch({ models: false, writes: false, toolset: 'memory' });
  const recall = (overrides) =>
    app.call('memory_recall', {
      query,
      scope: 'project',
      max_tokens: 8192,
      pin_sources: 'compact',
      detail_level: 'auto_budget',
      reinforce: false,
      ...overrides,
    });
  const original = await recall();
  assert.doesNotMatch(JSON.stringify(original), /Dock 17/);
  sameCurrent(await recall({ follow_clues: false }), original);
  const extended = await recall({ follow_clues: true });
  sameCurrent(await recall({ follow_clues: true, pin_sources: 'grouped' }), extended);
  sameCurrent(
    extended.hits.find((h) => h.matched_via === 'related'),
    related,
  );
  const expanded = await app.call('memory_expand', { ...related.expand, verify_quote: 'Dock 17' });
  assert.equal(expanded.quote_check.status, 'found');
  await assert.rejects(recall({ follow_clues: 'true' }), /follow_clues|boolean/);
  await assert.rejects(recall({ follow_clues: true, pin_sources: true }), /follow_clues/);
  await assert.rejects(recall({ follow_clues: true, include_history: true }), /follow_clues/);
  assert.equal(f.calls.writes.length, 0);
});
