import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';
import { runConnect } from '../dist/cli/connect.js';
import { runContext } from '../dist/cli/context.js';
import { discoverEnvFile, loadCliEnv } from '../dist/cli/env.js';

const sourceId = '2f780868-3e28-44cc-96f6-c79ea32b3752';

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cli-env-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const homeDir = join(dir, 'home');
  const cwd = join(dir, 'repo');
  const local = join(cwd, '.env');
  const user = join(homeDir, '.notion-agent-memory', '.env');
  const cache = join(homeDir, 'cache.sqlite');
  await mkdir(dirname(user), { recursive: true });
  await mkdir(cwd);
  await writeFile(
    user,
    [
      'NOTION_TOKEN=fixture-user',
      'NOTION_DATA_SOURCE_ID=' + sourceId,
      'KB_CACHE_PATH=' + cache,
    ].join('\n'),
  );
  return { cwd, homeDir, local, user, cache, env: {} };
}

test('connect and context select the configured home env when the project has blank placeholders', async (t) => {
  const f = await files(t);
  const projectCache = join(f.cwd, 'placeholder.sqlite');
  await writeFile(f.local, 'NOTION_TOKEN=\nNOTION_DATA_SOURCE_ID=\nKB_CACHE_PATH=' + projectCache);
  await runConnect(['claude-code', '--project', '--apply', '--no-hooks'], f);
  const mcp = JSON.parse(await readFile(join(f.cwd, '.mcp.json'), 'utf8'));
  const args = mcp.mcpServers['notion-agent-memory'].args;
  assert.ok(args.includes('--env-file'));
  assert.equal(args[args.indexOf('--env-file') + 1], f.user);

  const context = JSON.parse(await runContext(['--personal', '--format', 'json'], f));
  assert.deepEqual(context.global_core, []);
  assert.equal(existsSync(f.cache), true);
  assert.equal(existsSync(projectCache), false);
  const explicit = loadCliEnv({ ...f, envFile: '.env' });
  assert.equal(explicit.envFile, f.local);
  assert.equal(explicit.env.NOTION_TOKEN, '');
});

test('project discovery checks both credentials for a server profile and only the token for credential lookup', async (t) => {
  const f = await files(t);
  await writeFile(f.local, 'NOTION_TOKEN="  "\nNOTION_DATA_SOURCE_ID=' + sourceId);
  assert.equal(discoverEnvFile(f), f.user);
  assert.equal(discoverEnvFile({ ...f, fallback: 'missing-token' }), f.user);

  await writeFile(f.local, 'NOTION_TOKEN=fixture-project\nNOTION_DATA_SOURCE_ID="  "');
  assert.equal(discoverEnvFile(f), f.user);
  assert.equal(discoverEnvFile({ ...f, fallback: 'missing-token' }), f.local);

  await writeFile(f.local, 'NOTION_TOKEN=fixture-project\nNOTION_DATA_SOURCE_ID=' + sourceId);
  assert.equal(discoverEnvFile(f), f.local);
});

test('serve discovers a matching profile without pairing one source with another project’s token or binding', async (t) => {
  const f = await files(t);
  const env = { NOTION_DATA_SOURCE_ID: sourceId.toUpperCase().replaceAll('-', '') };
  await writeFile(f.user, (await readFile(f.user, 'utf8')) + '\nKB_PROJECT_SCOPE=alpha');
  await writeFile(
    f.local,
    'NOTION_TOKEN=fixture-wrong\nNOTION_DATA_SOURCE_ID=1163b132-c090-4a41-8cac-b61b1efbeb52\nKB_PROJECT_SCOPE=beta',
  );
  for (const fallback of ['retrieval', 'server']) {
    const profile = loadCliEnv({ ...f, env, fallback });
    assert.equal(profile.envFile, f.user);
    assert.equal(profile.env.KB_PROJECT_SCOPE, 'alpha');
    assert.equal(profile.env.NOTION_TOKEN, 'fixture-user');
    assert.equal(profile.env.NOTION_DATA_SOURCE_ID, env.NOTION_DATA_SOURCE_ID);
    const none = loadCliEnv({
      ...f,
      env: { NOTION_DATA_SOURCE_ID: 'b1b09521-3a93-40b6-bb80-00abe42003ce' },
      fallback,
    });
    assert.equal(none.envFile, undefined);
    assert.equal(none.env.NOTION_TOKEN, undefined);
    assert.equal(none.env.KB_PROJECT_SCOPE, undefined);
  }
  await writeFile(f.local, 'NOTION_TOKEN=fixture-split\nKB_PROJECT_SCOPE=');
  const selected = loadCliEnv({ ...f, env, fallback: 'server' });
  assert.equal(selected.envFile, f.local);
  assert.equal(selected.env.NOTION_TOKEN, 'fixture-split');
  assert.equal(selected.env.KB_PROJECT_SCOPE, '');
  const complete = loadCliEnv({
    ...f,
    env: { ...env, NOTION_TOKEN: 'fixture-ambient' },
    fallback: 'server',
  });
  assert.equal(complete.envFile, undefined);
  assert.equal(complete.env.KB_PROJECT_SCOPE, undefined);
});

test('connect pins the same matching source for both a session hook and its MCP server', async (t) => {
  const f = await files(t);
  const other = '1163b132-c090-4a41-8cac-b61b1efbeb52';
  await writeFile(f.user, (await readFile(f.user, 'utf8')) + '\nKB_PROJECT_SCOPE=alpha');
  await writeFile(
    f.local,
    'NOTION_TOKEN=fixture-wrong\nNOTION_DATA_SOURCE_ID=' + other + '\nKB_PROJECT_SCOPE=beta',
  );
  const opts = { ...f, env: { NOTION_DATA_SOURCE_ID: sourceId } };
  const apply = (...flags) => runConnect(['claude-code', '--project', '--apply', ...flags], opts);
  const check = async (path) => {
    const config = JSON.parse(await readFile(join(f.cwd, '.mcp.json'), 'utf8'));
    const args = config.mcpServers['notion-agent-memory'].args;
    assert.equal(args[args.indexOf('--env-file') + 1], path);
    const settings = JSON.parse(await readFile(join(f.cwd, '.claude', 'settings.json'), 'utf8'));
    assert.ok(settings.hooks.SessionStart[0].hooks[0].command.includes(path));
  };
  await apply();
  await check(f.user);
  opts.env.KB_PROJECT_SCOPE = '';
  await assert.rejects(apply(), /explicit --env-file/);
  delete opts.env.KB_PROJECT_SCOPE;
  opts.env.NOTION_DATA_SOURCE_ID = 'b1b09521-3a93-40b6-bb80-00abe42003ce';
  await assert.rejects(apply(), /explicit --env-file/);
  await check(f.user);
  await apply('--env-file', f.local);
  await check(f.local);
});

test('a generated profile cannot turn blank placeholders into a source or cache override', async (t) => {
  const f = await files(t);
  const env = { NOTION_DATA_SOURCE_ID: sourceId, KB_CACHE_PATH: f.cache };
  const opts = { ...f, env };
  const connect = () => runConnect(['claude-code', '--project', '--apply'], opts);
  const split = 'KB_PROJECT_SCOPE=beta\nNOTION_TOKEN=fixture';
  const file = join(f.cwd, '.mcp.json');
  for (const line of ['NOTION_DATA_SOURCE_ID=', 'NOTION_DATA_SOURCE_ID="  "', 'KB_CACHE_PATH=']) {
    await writeFile(f.local, line + '\n' + split);
    const direct = loadConfig(loadCliEnv({ ...opts, fallback: 'server' }).env);
    assert.equal(direct.dataSourceId, sourceId);
    assert.equal(direct.cachePath, f.cache);
    assert.equal(direct.projects.binding, 'beta');
    await assert.rejects(connect(), /explicit --env-file/);
    assert.equal(existsSync(file), false);
  }
  await writeFile(f.local, split);
  await connect();
  const { args } = JSON.parse(await readFile(file, 'utf8')).mcpServers['notion-agent-memory'];
  const envFile = args[args.indexOf('--env-file') + 1];
  assert.equal(envFile, f.local);
  for (const fallback of ['server', 'retrieval']) {
    const loaded = loadConfig(loadCliEnv({ ...opts, envFile, fallback }).env);
    assert.equal(loaded.dataSourceId, sourceId);
    assert.equal(loaded.cachePath, f.cache);
    assert.equal(loaded.projects.binding, 'beta');
  }
});

test('automatic connect checks the merged client policy before saving either file', async (t) => {
  const f = await files(t);
  const common = { NOTION_DATA_SOURCE_ID: sourceId, NOTION_TOKEN: 'fixture' };
  for (const [ambient, local] of [
    [{ KB_PROJECT_SCOPE: 'alpha' }, 'KB_PROJECT_POLICY=legacy'],
    [{ KB_PROJECT_POLICY: 'legacy' }, 'KB_PROJECT_SCOPE=""'],
  ]) {
    await writeFile(
      f.local,
      'NOTION_DATA_SOURCE_ID=' + sourceId + '\nNOTION_TOKEN=fixture\n' + local,
    );
    const opts = { ...f, env: { ...common, ...ambient } };
    assert.doesNotThrow(() => loadConfig(loadCliEnv({ ...opts, fallback: 'server' }).env));
    await assert.rejects(
      runConnect(['claude-code', '--project', '--apply'], opts),
      /Clear KB_PROJECT_SCOPE/,
    );
    assert.equal(existsSync(join(f.cwd, '.mcp.json')), false);
    assert.equal(existsSync(join(f.cwd, '.claude', 'settings.json')), false);
  }
});
