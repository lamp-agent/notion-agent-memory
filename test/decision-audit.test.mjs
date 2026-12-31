import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { provision, replace } from './decision-fixture.mjs';

const flags = ['--offline', '--decisions', '--scope', 'catalog'];
const end = '2030-03-01T00:00:00.000Z';
const earlier = '2027-03-01T00:00:00.000Z';
const url = (id) => 'https://www.notion.so/' + id.replaceAll('-', '');

function inspection(f) {
  const cwd = dirname(f.cache);
  const options = {
    cwd,
    homeDir: cwd,
    env: { NOTION_DATA_SOURCE_ID: f.sources[0], KB_CACHE_PATH: f.cache },
    fetch: () => assert.fail('offline inspection cannot use the network'),
  };
  function files() {
    return readdirSync(cwd)
      .filter((name) => join(cwd, name).startsWith(f.cache))
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(cwd, name)))
          .digest('hex'),
      ]);
  }
  const audit = async (args = [...flags, '--json']) => {
    const before = files();
    let unhealthy = 0;
    const raw = await runCommand('doctor', args, { ...options, onUnhealthy: () => unhealthy++ });
    assert.deepEqual(files(), before, 'do not alter the cache, ledger or journal sidecars');
    assert.doesNotMatch(raw, /PRIVATE|billing|MySQL|PostgreSQL|SQLite|Database engine/);
    if (!args.includes('--json')) return raw;
    const data = JSON.parse(raw);
    assert.equal(unhealthy, Number(!data.ok));
    return data;
  };
  return audit;
}

test('explicit project inspection of live and closed caches requires a real matching receipt for a candidate', async (t) => {
  const f = await provision(t);
  const audit = inspection(f);
  const app = await f.launch({ models: false });
  const { old, next } = await replace(app, 'catalog', end, 'PostgreSQL');
  const other = await replace(app, 'billing', end, 'SQLite');
  await app.call('kb_sync', { mode: 'full' });
  assert.equal((await audit()).status, 'checked');
  const writes = f.calls.writes.length;
  for (const id of [old, other.old]) {
    const p = f.pages.get(id);
    p.properties['Valid Until'].date = null;
    p.last_edited_time = f.time();
    p.last_edited_by = f.actors.person;
  }
  await app.call('kb_sync', { mode: 'full' });
  const result = await audit();
  assert.equal(result.checked, 1);
  assert.equal(result.items.length, 1);
  assert.ok(Number.isFinite(Date.parse(result.snapshot_at)));
  const item = result.items[0];
  assert.equal(item.state, 'incomplete');
  assert.deepEqual(item.issues, [{ side: 'prior', field: 'valid_until', reason: 'missing_value' }]);
  assert.deepEqual(item.candidate, {
    field: 'valid_until',
    value: end,
    source: 'successor.valid_from',
    relationship: 'completed_supersede',
  });
  assert.equal(item.pages, undefined);
  assert.equal(
    (await audit([...flags.slice(0, -1), ' catalog ', '--show-pages', '--json'])).status,
    'empty_scope',
  );
  const plain = await audit(flags);
  assert.match(plain, /Candidate end 2030/);
  for (const id of [old, next, other.old, other.next, f.sources[0]]) {
    for (const value of [id, id.replaceAll('-', '')])
      assert.ok(!(plain + JSON.stringify(result)).includes(value));
  }
  const expanded = await audit([...flags, '--show-pages', '--json']);
  assert.deepEqual(expanded.items[0].pages, { prior: url(old), successor: url(next) });
  assert.ok(!(await audit([...flags, '--show-pages'])).includes(url(other.old)));
  await app.stop();
  assert.deepEqual(await audit(), result);
  const db = new DatabaseSync(f.cache);
  try {
    for (const stmt of [
      "SET state='review'",
      "SET result_json='PRIVATE'",
      "SET result_json=json_set(result_json,'$.receipt.page_id',?)",
      "SET result_json=json_set(result_json,'$.scope','billing')",
      "SET result_json=json_set(result_json,'$.receipt.operation_id','PRIVATE')",
    ]) {
      const record = db
        .prepare('SELECT result_json FROM memory_operations WHERE target_page_id=?')
        .get(old);
      db.prepare('UPDATE memory_operations ' + stmt + ' WHERE target_page_id=?').run(
        ...(stmt.includes('?') ? [other.next] : []),
        old,
      );
      assert.equal((await audit()).items[0].candidate, undefined);
      db.prepare(
        "UPDATE memory_operations SET result_json=?,state='completed' WHERE target_page_id=?",
      ).run(record.result_json, old);
    }
    db.prepare('DELETE FROM memory_operations WHERE target_page_id=?').run(old);
    assert.equal((await audit()).items[0].candidate, undefined);
  } finally {
    db.close();
  }
  assert.equal(f.calls.writes.length, writes);
});

test('mismatched dates, ambiguous properties, hidden successors and malformed snapshots stay scoped', async (t) => {
  const f = await provision(t),
    audit = inspection(f);
  const app = await f.launch({ models: false });
  const { old, next } = await replace(app, 'catalog', end, 'PostgreSQL');
  const other = await replace(app, 'billing', end, 'SQLite');
  await app.call('kb_sync', { mode: 'full' });
  await app.stop();
  const db = new DatabaseSync(f.cache);
  const visible = async () => {
    const result = await audit([...flags, '--json', '--show-pages']);
    assert.ok(!JSON.stringify(result).includes(url(other.next)));
    return result.items[0];
  };
  try {
    const original = db
      .prepare('SELECT raw_properties_json AS raw FROM sources WHERE page_id=?')
      .get(old).raw;
    const change = (value) =>
      db.prepare('UPDATE sources SET raw_properties_json=? WHERE page_id=?').run(value, old);
    for (const [field, value, reason] of [
      ['Valid Until', { type: 'date', date: { start: earlier } }, 'disagreement'],
      ['Valid Until', { type: 'date', date: { start: earlier, end } }, 'ambiguous'],
      ['Valid Until', { type: 'date', date: { start: '2027-02-30' } }, 'ambiguous'],
      ['Valid Until', { type: 'date', date: { start: '2027-01-01T24:00:00Z' } }, 'ambiguous'],
      ['Valid Until', { type: 'rich_text', rich_text: [] }, 'ambiguous'],
      ['Valid Until', { type: 'date', date: [] }, 'ambiguous'],
      ['Valid Until', { type: 'date', date: { start: '2027-01-01T00:00:00.0009Z' } }, 'ambiguous'],
      ['Valid From', undefined, 'missing_column'],
      ['Valid From', { type: 'date', date: { start: '2034-01-01' } }, 'inverted'],
      ['Superseded By', { type: 'relation', relation: [{ id: other.next }] }, 'changed'],
      [
        'Superseded By',
        { type: 'relation', relation: [{ id: next }], has_more: true },
        'ambiguous',
      ],
      [
        'Superseded By',
        { type: 'relation', relation: [{ id: next }, { id: other.next }] },
        'ambiguous',
      ],
    ]) {
      change(JSON.stringify({ ...JSON.parse(original), [field]: value }));
      const item = await visible();
      assert.ok(
        item.issues.some((x) => x.reason === reason),
        JSON.stringify(item),
      );
      if (reason === 'disagreement') assert.deepEqual(item.affected, { from: earlier, until: end });
      assert.equal(item.candidate, undefined);
    }
    // Two different proposals may both have moved away from the last
    // paired boundary. The period until that boundary also needs review.
    const newProperties = db
      .prepare('SELECT raw_properties_json AS raw FROM sources WHERE page_id=?')
      .get(next).raw;
    const changeNext = db.prepare('UPDATE sources SET raw_properties_json=? WHERE page_id=?');
    change(
      JSON.stringify({
        ...JSON.parse(original),
        'Valid Until': { type: 'date', date: { start: earlier } },
      }),
    );
    changeNext.run(
      JSON.stringify({
        ...JSON.parse(newProperties),
        'Valid From': { type: 'date', date: { start: '2028-01-01' } },
      }),
      next,
    );
    const divergent = await visible();
    assert.deepEqual(divergent.affected, { from: earlier, until: end });
    assert.equal(divergent.indexed_boundary, end);
    changeNext.run(newProperties, next);
    change('PRIVATE invalid JSON');
    assert.equal((await visible()).issues[0].reason, 'invalid_snapshot');
    change(original);
    for (const fragment of [
      "status='archived'",
      "epistemic_status='archived'",
      "scope='billing'",
      'data_source_id=?',
    ]) {
      db.prepare('UPDATE sources SET ' + fragment + ' WHERE page_id=?').run(
        ...(fragment.includes('?') ? [f.sources[1]] : []),
        next,
      );
      const item = await visible();
      assert.deepEqual(item.pages, { prior: url(old) });
      assert.equal(item.issues[0].reason, 'unavailable');
      assert.equal(item.successor_from, undefined);
      db.prepare(
        "UPDATE sources SET status='active',epistemic_status='fact',scope='catalog',data_source_id=? WHERE page_id=?",
      ).run(f.sources[0], next);
    }
    db.prepare('INSERT INTO prospective_control_pages(page_id) VALUES(?)').run(next);
    assert.deepEqual((await visible()).pages, { prior: url(old) });
    db.prepare('INSERT INTO prospective_control_pages(page_id) VALUES(?)').run(old);
    assert.equal((await audit()).status, 'empty_scope');
  } finally {
    db.close();
  }
});

test('an empty, excluded, unsynced, damaged or incompatible cache never receives a healthy report', async (t) => {
  const f = await provision(t),
    audit = inspection(f);
  for (const args of [
    ['--decisions', '--scope', 'catalog'],
    ['--offline', '--decisions'],
    ['--offline', '--show-pages'],
    [...flags.slice(0, -1), ' '],
  ])
    await assert.rejects(audit(args), /--offline --decisions --scope/);
  assert.equal((await audit()).status, 'missing_cache');
  const store = new SqliteStore(f.cache);
  try {
    assert.equal((await audit()).status, 'source_unavailable');
    store.bind(f.sources[0]);
    assert.equal((await audit()).status, 'not_synced');
    const key = 'last_content_sync_at:' + f.sources[0];
    store.setState(key, 'PRIVATE');
    assert.equal((await audit()).status, 'not_synced');
    store.setState(key, end);
    assert.equal((await audit()).status, 'empty_scope');
  } finally {
    store.close();
  }
  const db = new DatabaseSync(f.cache);
  try {
    db.exec('UPDATE data_sources SET enabled=0');
    assert.equal((await audit()).status, 'source_unavailable');
    db.exec('PRAGMA user_version=1');
    assert.equal((await audit()).status, 'incompatible_cache');
    assert.equal(db.prepare('pragma user_version').get().user_version, 1);
  } finally {
    db.close();
  }
  writeFileSync(f.cache, 'PRIVATE invalid database');
  assert.equal((await audit()).ok, false);
});

test('a symlink to a live cache must observe the same committed WAL as the real path', async (t) => {
  const f = await provision(t);
  const store = new SqliteStore(f.cache);
  try {
    store.bind(f.sources[0]);
    const alias = join(dirname(f.cache), 'alias cache #1.sqlite');
    try {
      symlinkSync(f.cache, alias, 'file');
    } catch (e) {
      if (process.platform === 'win32' && e.code === 'EPERM')
        return t.skip('File symlinks unavailable');
      throw e;
    }
    const db = new DatabaseSync(f.cache);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      assert.equal((await inspection(f)()).status, 'not_synced');
      store.setState('last_content_sync_at:' + f.sources[0], end);
      const actual = await inspection(f)();
      assert.equal(actual.status, 'empty_scope');
      assert.deepEqual(await inspection({ ...f, cache: alias })(), actual);
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }
});

test('offline project settings without a token do not fall through to a different home registry', async (t) => {
  const f = await provision(t);
  const homeDir = dirname(f.cache),
    cwd = join(homeDir, 'project');
  const dir = join(homeDir, '.notion-agent-memory');
  mkdirSync(cwd);
  mkdirSync(dir, { recursive: true });
  const store = new SqliteStore(f.cache);
  try {
    store.bind(f.sources[0]);
  } finally {
    store.close();
  }
  writeFileSync(
    join(dir, '.env'),
    'NOTION_TOKEN=fixture-notion\nNOTION_DATA_SOURCE_ID=' +
      f.sources[0] +
      '\nKB_CACHE_PATH=' +
      f.cache,
  );
  writeFileSync(
    join(cwd, '.env'),
    'NOTION_DATA_SOURCE_ID=' + f.sources[1] + '\nKB_CACHE_PATH=missing.sqlite',
  );
  for (const args of [[], ['--env-file', '.env']]) {
    const raw = await runCommand('doctor', [...flags, '--json', ...args], {
      cwd,
      homeDir,
      env: {},
    });
    assert.equal(JSON.parse(raw).status, 'missing_cache');
  }
});
