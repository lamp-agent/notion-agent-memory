import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { bootstrapFixture, rich } from './bootstrap-fresh-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';

const execute = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const preload = new URL('./bootstrap-fresh-preload.mjs', import.meta.url).href;

test('read-only quickstart syncs an existing database, respects the chosen project and previews clients without editing them', async (t) => {
  const f = await bootstrapFixture(t);
  const home = join(f.dir, 'home');
  const profile = join(home, '.notion-agent-memory', '.env');
  const { db, source } = f.database(f.root.id, 'Imported notes', {
    Name: { title: {} },
    Scope: { rich_text: {} },
  });
  for (const [scope, engine] of [
    ['catalog', 'PostgreSQL'],
    ['billing', 'MySQL'],
  ]) {
    const page = f.page({ type: 'data_source_id', data_source_id: source.id }, '数据库', {
      properties: { Scope: { type: 'rich_text', rich_text: rich(scope) } },
    });
    f.append(page.id, { type: 'paragraph', paragraph: { rich_text: rich(engine) } });
  }
  const env = {
    ...fixtureEnv(),
    HOME: home,
    USERPROFILE: home,
    BOOTSTRAP_FIXTURE_ORIGIN: f.origin,
  };
  async function run(...args) {
    const result = await execute(process.execPath, ['--import', preload, '--', entry, ...args], {
      cwd: f.dir,
      env,
      windowsHide: true,
      timeout: 20000,
    });
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-bootstrap/);
    return result.stdout;
  }
  async function init() {
    const summary = JSON.parse(
      await run(
        'init',
        '--database',
        'https://notion.so/' + db.id,
        '--writes',
        'false',
        '--non-interactive',
        '--json',
      ),
    );
    assert.equal(summary.synced, true);
    assert.equal(summary.writes, false);
    assert.deepEqual(summary.seeded, []);
  }
  env.NOTION_TOKEN = 'fixture-bootstrap';
  await init();
  delete env.NOTION_TOKEN;
  const before = await readFile(profile, 'utf8');
  const unbound = JSON.parse(await run('context', '--format', 'json'));
  assert.equal(unbound.scope_required.reason, 'missing_scope');
  assert.equal(parseEnv(before).KB_ENABLE_WRITES, 'false');
  const preview = JSON.parse(await run('scope', 'preview', '--json'));
  assert.equal(preview.configured_policy, 'explicit');
  assert.equal(preview.explicit.scope_required.reason, 'missing_scope');
  assert.deepEqual(preview.legacy.recall.sort(), ['billing', 'catalog']);
  await run('scope', 'bind', '--scope', 'catalog');
  assert.equal(await readFile(profile, 'utf8'), before);
  await run('scope', 'bind', '--scope', 'catalog', '--apply');
  const context = await run('context', '--format', 'json');
  assert.equal(JSON.parse(context).scope, 'catalog');
  assert.doesNotMatch(context, /MySQL|billing/);
  const recalled = await run('recall', '数据库', '--json');
  assert.ok(JSON.parse(recalled).hits.length > 0);
  assert.match(recalled, /PostgreSQL/);
  assert.doesNotMatch(recalled, /MySQL|billing/);
  for (const args of [['claude-code'], ['codex', '--with-rules'], ['cursor', '--project']]) {
    const config = await run('connect', ...args);
    assert.match(config, /^Preview /);
    assert.match(config, /--guard-profile/);
  }
  assert.equal(existsSync(join(home, '.claude.json')), false);
  assert.equal(existsSync(join(home, '.claude', 'settings.json')), false);
  assert.equal(existsSync(join(home, '.codex')), false);
  assert.equal(existsSync(join(f.dir, '.cursor')), false);
  await init();
  assert.equal(parseEnv(await readFile(profile, 'utf8')).KB_PROJECT_SCOPE, 'catalog');
  assert.ok(f.requests.some((r) => r.action === 'query'));
  assert.deepEqual(
    f.requests.filter(
      (r) =>
        r.method !== 'GET' &&
        !(r.method === 'POST' && r.kind === 'data_sources' && r.action === 'query'),
    ),
    [],
  );
});
