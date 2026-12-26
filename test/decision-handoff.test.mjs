import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { ensureLayout } from '../dist/notion/bootstrap-layout.js';
import { bootstrapFixture } from './bootstrap-fresh-fixture.mjs';
import { finalFixture } from './final-runtime-fixture.mjs';

// Read the actual provisioned schema, including any post-creation relation.
// Hand-picking the fields here would mask a regression in the default layout.
async function provision(t) {
  const f = await bootstrapFixture(t);
  const request = async (method, path, body) => {
    const response = await fetch(f.origin + '/v1/' + path, {
      method,
      headers: { authorization: 'Bearer fixture-bootstrap', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { primary } = await ensureLayout(request, f.root.id, [], true);
  const source = f.sources.get(primary.dataSourceId);
  return finalFixture(t, { source });
}

async function replace(app, scope, cutover, engine) {
  const fields = {
    scope,
    memory_tier: 'semantic',
    epistemic_status: 'fact',
    title: 'Database engine',
  };
  const old = await app.call('memory_remember', {
    ...fields,
    operation_id: randomUUID(),
    text: 'The production database uses MySQL.',
    valid_from: '2022-03-01T00:00:00Z',
    resolution: 'create',
  });
  const text = 'The production database uses ' + engine + '.';
  const next = await app.call('memory_supersede', {
    ...fields,
    operation_id: randomUUID(),
    old_page_id: old.page_id,
    text,
    valid_from: cutover,
  });
  assert.equal(next.action, 'SUPERSEDE');
  assert.notEqual(next.page_id, old.page_id);
  return { scope, old: old.page_id, next: next.page_id, cutover, text };
}

test('a separate read-only MCP cache recovers effective dates, scoped replacements and pinned evidence from a new notebook', async (t) => {
  const f = await provision(t);
  const writer = await f.launch({ models: false });
  // Both projects start with the same title and text but disagree in 2028.
  const past = await replace(writer, 'catalog', '2024-03-01T00:00:00Z', 'PostgreSQL');
  const scheduled = await replace(writer, 'billing', '2030-03-01T00:00:00Z', 'SQLite');
  const writes = f.calls.writes.length;

  async function check(app) {
    await app.call('kb_sync', { mode: 'full' });
    assert.equal((await app.call('kb_status')).counts.sources, 4);
    const recall = async (scope, as_of_iso, options = {}) =>
      (
        await app.call('memory_recall', {
          scope,
          as_of_iso,
          query: 'Database',
          reinforce: false,
          ...options,
        })
      ).hits;
    const between = '2028-01-01T00:00:00Z';
    for (const { scope, old, next, cutover } of [past, scheduled]) {
      const before = new Date(Date.parse(cutover) - 1).toISOString();
      for (const [at, expected] of [
        [before, old],
        [cutover, next],
        [between, scope === past.scope ? next : old],
      ]) {
        const hits = await recall(scope, at);
        assert.deepEqual(
          hits.map((hit) => hit.page_id),
          [expected],
          scope + ' at ' + at,
        );
      }
    }
    assert.deepEqual(await recall('unrelated', between), []);
    const hits = await recall(past.scope, between, { query: 'MySQL', pin_sources: true });
    assert.deepEqual(
      hits.map((h) => [h.page_id, h.matched_via]),
      [[past.next, 'supersedes']],
    );
    const { expand } = hits[0];
    assert.equal(expand.scope, past.scope);
    assert.ok(expand.expected_version);
    const evidence = await app.call('memory_expand', { ...expand, verify_quote: past.text });
    assert.equal(evidence.source_version, expand.expected_version);
    assert.equal(evidence.quote_check.status, 'found');
    assert.ok(evidence.quote_check.url.includes(past.next.replaceAll('-', '')));
  }

  await check(writer);
  await writer.stop();
  const reader = await f.launch({ models: false, writes: false, freshCache: true });
  assert.equal((await reader.call('kb_status')).counts.sources, 0);
  await check(reader);
  await reader.stop();
  assert.equal(f.calls.writes.length, writes);
});

test('offline doctor distinguishes a manually rescheduled decision from missing history without changing either page', async (t) => {
  const f = await provision(t);
  const dir = dirname(f.cache);
  const diagnose = async (json = true) => {
    const report = await runCommand('doctor', ['--offline', ...(json ? ['--json'] : [])], {
      cwd: dir,
      homeDir: dir,
      env: {
        NOTION_TOKEN: 'fixture-notion',
        NOTION_DATA_SOURCE_ID: f.sources[0],
        KB_CACHE_PATH: f.cache,
      },
      fetch: () => assert.fail('offline diagnostics must not reach Notion'),
    });
    assert.ok(!report.includes('PRIVATE-CATALOG'));
    return json ? JSON.parse(report).cache.decision_history : report;
  };
  const app = await f.launch({ models: false });
  const { old, next } = await replace(app, 'catalog', '2030-03-01T00:00:00Z', 'PostgreSQL');
  const writes = f.calls.writes.length;
  await app.call('kb_sync', { mode: 'full' });
  assert.deepEqual(await diagnose(), { checked: 1, incomplete: 0, conflicting: 0 });
  // A human moves the cutover on both pages. A confirmed local link
  // still retains the original end date after a sync.
  function edit(id, field, value) {
    const p = f.pages.get(id);
    p.properties[field].date = value;
    p.last_edited_time = f.time();
    p.last_edited_by = f.actors.person;
  }
  edit(old, 'Valid From', { start: '2031-03-01T00:00:00Z' });
  await app.call('kb_sync', { mode: 'full' });
  assert.deepEqual(await diagnose(), { checked: 1, incomplete: 0, conflicting: 1 });
  edit(old, 'Valid From', { start: '2022-03-01T00:00:00Z' });
  edit(old, 'Valid Until', { start: '2027-03-01T00:00:00Z' });
  edit(next, 'Valid From', { start: '2027-03-01T00:00:00Z' });
  await app.call('kb_sync', { mode: 'full' });
  assert.deepEqual(await diagnose(), { checked: 1, incomplete: 0, conflicting: 1 });
  const warning = await diagnose(false);
  assert.match(warning, /1 conflicting/);
  assert.match(warning, /Keep the original cache/);
  for (const text of [old, next, 'PostgreSQL', 'MySQL']) assert.ok(!warning.includes(text));
  edit(old, 'Valid Until', null);
  await app.call('kb_sync', { mode: 'full' });
  assert.deepEqual(await diagnose(), { checked: 1, incomplete: 1, conflicting: 0 });
  await app.stop();
  // A corrupt property blob must not leak through a JSON parser's error message.
  const db = new DatabaseSync(f.cache);
  try {
    db.prepare('UPDATE sources SET raw_properties_json=? WHERE page_id=?').run(
      'PRIVATE-CATALOG',
      old,
    );
  } finally {
    db.close();
  }
  assert.deepEqual(await diagnose(), { checked: 1, incomplete: 1, conflicting: 0 });
  await diagnose(false);
  assert.equal(f.calls.writes.length, writes);
});
