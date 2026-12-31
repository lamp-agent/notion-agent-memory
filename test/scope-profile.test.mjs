import { scopeStatus } from '../dist/cli/scope-status.js';
import { readEnvFile } from '../dist/cli/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { scopeProfile } from '../dist/cli/scope-profile.js';
import { readProjectPolicy } from '../dist/project-policy.js';
import { fixtureEnv } from './subprocess-env.mjs';

function profile(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'nam-profile-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const cwd = join(homeDir, 'repo');
  mkdirSync(cwd);
  mkdirSync(join(homeDir, '.notion-agent-memory'));
  const path = join(homeDir, '.notion-agent-memory', '.env');
  const local = join(cwd, '.env');
  const other =
    '\ufeff# preserved\r\nNOTION_TOKEN="fixture-private"\r\nMULTI="inside\r\nKB_PROJECT_SCOPE=unrelated\r\nend"\n';
  const content =
    other +
    'export KB_PROJECT_SCOPE=previous # original\nKB_PROJECT_SCOPE=duplicate\r\nKB_PROJECT_POLICY=explicit';
  writeFileSync(path, content);
  writeFileSync(local, 'LOCAL=true');
  const file = () => readFileSync(path, 'utf8');
  const read = () => readProjectPolicy(parseEnv(file()));
  const options = { homeDir, cwd, env: {} };
  const run = (...args) =>
    scopeProfile([...args, '--json'], options).then((raw) => {
      assert.doesNotMatch(raw, /fixture-private|previous|unrelated|duplicate/);
      return JSON.parse(raw);
    });
  return { homeDir, cwd, path, local, other, content, read, file, run, options };
}

test('choosing a scope updates only the selected profile, keeps unrelated values and can be undone', async (t) => {
  const f = profile(t);
  assert.deepEqual(await f.run('bind', '--personal'), {
    profile: f.path,
    policy: 'explicit',
    binding: '',
    changed: true,
    applied: false,
  });
  assert.equal(f.file(), f.content);
  await f.run('bind', '--personal', '--apply');
  assert.deepEqual(f.read(), { mode: 'explicit', binding: '' });
  assert.equal((await f.run('bind', '--personal', '--apply')).changed, false);
  for (const name of [' A # team ', '工程/服务', 'team "quoted"', "O'Brien", 'global']) {
    await f.run('bind', '--scope', name, '--apply');
    assert.deepEqual(f.read(), { mode: 'explicit', binding: name });
    assert.ok(f.file().startsWith(f.other));
  }
  assert.equal((await f.run('bind', '--auto-scope', '--apply')).binding, 'repo');
  assert.deepEqual(f.read(), { mode: 'explicit', binding: 'repo' });
  await f.run('unbind', '--apply');
  assert.deepEqual(f.read(), { mode: 'explicit' });
  assert.ok(f.file().startsWith(f.other));
  assert.match(f.file(), /# original/);
  assert.equal(readFileSync(f.local, 'utf8'), 'LOCAL=true');
  f.options.env.KB_PROJECT_SCOPE = 'other';
  assert.match((await f.run('unbind', '--legacy', '--apply')).warning, /Unset KB_PROJECT_SCOPE/);
  assert.deepEqual(f.read(), { mode: 'legacy' });
  await f.run('bind', '--personal', '--env-file', '.env', '--apply');
  assert.deepEqual(readProjectPolicy(parseEnv(readFileSync(f.local, 'utf8'))), {
    mode: 'explicit',
    binding: '',
  });
  assert.deepEqual(f.read(), { mode: 'legacy' });
});

test('invalid or ambiguous profile edits leave no new profile or partial change', async (t) => {
  const f = profile(t);
  for (const args of [
    ['bind'],
    ['bind', '--personal', '--scope', 'wrong'],
    ['bind', '--scope', 'a\nb'],
    ['bind', '--legacy', '--scope', 'catalog'],
    ['unbind', '--personal'],
    ['unbind', '--scope', 'wrong'],
    ['bind', '--scope', 'new', '--env-file', 'missing.env'],
  ])
    await assert.rejects(f.run(...args, '--apply'));
  assert.equal(f.file(), f.content);
  assert.ok(!existsSync(join(f.cwd, 'missing.env')));
  writeFileSync(f.path, 'NOTION_TOKEN="fixture-private');
  await assert.rejects(f.run('bind', '--personal', '--apply'), /Unsupported assignment/);
  assert.equal(f.file(), 'NOTION_TOKEN="fixture-private');
  writeFileSync(f.path, f.content);
  linkSync(f.path, join(f.cwd, 'alias.env'));
  await assert.rejects(f.run('bind', '--personal', '--apply'), /regular profile/);
  assert.equal(f.file(), f.content);
});

test('installed CLI routes bind and unbind without a token, SQLite or an initialized cache', (t) => {
  const f = profile(t);
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  writeFileSync(f.path, 'KB_PROJECT_POLICY=legacy\n');
  const run = (...args) =>
    execFileSync(process.execPath, [entry, 'scope', ...args], {
      cwd: f.cwd,
      env: { ...fixtureEnv(), HOME: f.homeDir, USERPROFILE: f.homeDir },
      encoding: 'utf8',
    });
  assert.match(run('bind', '--personal'), /--apply/);
  assert.equal(f.read().mode, 'legacy');
  assert.match(run('bind', '--personal', '--apply'), /Personal memory/);
  assert.deepEqual(f.read(), { mode: 'explicit', binding: '' });
  assert.equal(JSON.parse(run('unbind', '--apply', '--json')).binding, null);
  assert.deepEqual(f.read(), { mode: 'explicit' });
  assert.ok(!existsSync(join(f.homeDir, '.notion-agent-memory', 'v2')));
});

test('a personal binding does not absorb the next setting after whitespace or export', async (t) => {
  const f = profile(t);
  for (const field of [
    'KB_PROJECT_SCOPE = alpha',
    'export KB_PROJECT_SCOPE=alpha',
    'KB_PROJECT_SCOPE=alpha  ',
  ]) {
    writeFileSync(f.path, field + '\nNEXT=thing\n');
    await f.run('bind', '--personal', '--apply');
    const parsed = parseEnv(f.file());
    assert.equal(parsed.KB_PROJECT_SCOPE, '');
    assert.equal(parsed.NEXT, 'thing');
    assert.deepEqual(f.read(), { mode: 'explicit', binding: '' });
    await f.run('unbind', '--apply');
    assert.deepEqual(f.read(), { mode: 'explicit' });
    assert.equal(parseEnv(f.file()).NEXT, 'thing');
  }
});

test('selection on the first line of a UTF-8 profile survives a byte order mark', async (t) => {
  const f = profile(t);
  writeFileSync(f.path, '\ufeffKB_PROJECT_SCOPE=alpha\r\nNEXT=thing\r\n');
  assert.equal(readEnvFile(f.path).KB_PROJECT_SCOPE, 'alpha');
  await f.run('bind', '--personal', '--apply');
  assert.deepEqual(readProjectPolicy(readEnvFile(f.path)), { mode: 'explicit', binding: '' });
  assert.ok(f.file().startsWith('\ufeff'));
  await f.run('unbind', '--apply');
  assert.equal(readEnvFile(f.path).NEXT, 'thing');
  assert.deepEqual(readProjectPolicy(readEnvFile(f.path)), { mode: 'explicit' });
  assert.ok(f.file().startsWith('\ufeffNEXT=thing\r\n'));
});

test('scope status distinguishes token-free local reads from a new server before sync', async (t) => {
  const f = profile(t);
  const source = '12345678-1234-4000-b123-123456789abc';
  const extra = '87654321-1234-4000-b123-123456789abc';
  const settings = [
    'NOTION_DATA_SOURCE_ID=' + source,
    'KB_EXTRA_DATA_SOURCE_IDS=notes=' + extra,
    'KB_CACHE_PATH=./private-cache.sqlite',
  ];
  const personal = [...settings, 'NOTION_TOKEN=fixture-private', 'KB_PROJECT_SCOPE='].join('\n');
  const local = [
    'NOTION_DATA_SOURCE_ID=' + source.replaceAll('-', '').toUpperCase(),
    'KB_EXTRA_DATA_SOURCE_IDS=notes=' + extra.replaceAll('-', ''),
    'KB_CACHE_PATH=private-cache.sqlite',
    'KB_PROJECT_SCOPE="  团队 A  "',
  ].join('\n');
  writeFileSync(f.path, personal);
  writeFileSync(f.local, local);
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const run = (...args) =>
    execFileSync(process.execPath, [entry, 'scope', 'status', ...args], {
      cwd: f.cwd,
      env: { ...fixtureEnv(), HOME: f.homeDir, USERPROFILE: f.homeDir },
      encoding: 'utf8',
    });
  const text = run();
  const json = run('--json');
  assert.match(text, /Different settings.*binding/);
  assert.match(text, /personal/);
  assert.doesNotMatch(text + json, /private-cache|fixture-private|12345678|87654321|nam-profile-/);
  assert.deepEqual(JSON.parse(json), {
    retrieval: {
      file: 'project',
      policy: 'explicit',
      binding: '  团队 A  ',
      primary_configured: true,
    },
    serve: { file: 'user', policy: 'explicit', binding: '', primary_configured: true },
    differences: ['binding'],
  });
  const pinned = JSON.parse(run('--env-file', f.path, '--guard-profile', '--json'));
  assert.deepEqual(pinned.retrieval, pinned.serve);
  assert.equal(pinned.serve.file, 'specified');
  assert.equal(pinned.serve.binding, '');
  assert.deepEqual(pinned.differences, []);
  assert.equal(readFileSync(f.local, 'utf8'), local);
  assert.equal(f.file(), personal);
  assert.equal(existsSync(join(f.cwd, 'private-cache.sqlite')), false);
});

test('scope status compares the registered role, primary source and cache without printing values', (t) => {
  const f = profile(t);
  const first = '12345678-1234-4000-b123-123456789abc';
  const second = '87654321-1234-4000-b123-123456789abc';
  const extra = '11111111-1234-4000-b123-123456789abc';
  writeFileSync(
    f.local,
    'NOTION_DATA_SOURCE_ID=' +
      first +
      '\nKB_EXTRA_DATA_SOURCE_IDS=notes=' +
      extra +
      '\nKB_PROJECT_POLICY=legacy\nKB_CACHE_PATH=local-private.sqlite\n',
  );
  writeFileSync(
    f.path,
    'NOTION_TOKEN=fixture-private\nNOTION_DATA_SOURCE_ID=' +
      second +
      '\nKB_EXTRA_DATA_SOURCE_IDS=sources=' +
      extra +
      '\nKB_CACHE_PATH=other-private.sqlite\n',
  );
  const json = scopeStatus(['--json'], f.options);
  assert.doesNotMatch(json, /12345678|87654321|11111111|private/);
  assert.deepEqual(JSON.parse(json).differences, [
    'policy',
    'primary_source',
    'additional_sources',
    'cache_path',
  ]);
  const env = {
    ...f.options,
    env: { NOTION_TOKEN: 'fixture-ambient', NOTION_DATA_SOURCE_ID: second, KB_PROJECT_SCOPE: '' },
  };
  const complete = JSON.parse(scopeStatus(['--json'], env));
  assert.deepEqual(complete.retrieval, complete.serve);
  assert.equal(complete.retrieval.file, 'none');
  assert.equal(complete.retrieval.binding, '');
  assert.throws(() => scopeStatus(['--env-file', f.local, '--guard-profile'], env), /conflict/);
  assert.throws(() => scopeStatus(['--guard-profile'], env), /requires --env-file/);
  assert.throws(() => scopeStatus(['--scope', 'invented'], env), /Unknown option/);
});

test('scope status distinguishes an unconfigured service from a personal selection', (t) => {
  const f = profile(t);
  writeFileSync(f.path, 'KB_PROJECT_SCOPE=\n');
  const { retrieval, serve, differences } = JSON.parse(scopeStatus(['--json'], f.options));
  assert.equal(retrieval.binding, '');
  assert.equal(serve.binding, null);
  assert.equal(serve.primary_configured, false);
  assert.deepEqual(differences, ['binding']);
  assert.match(scopeStatus([], f.options), /unbound, selection required/);
  assert.equal(existsSync(join(f.homeDir, '.notion-agent-memory', 'v2')), false);
});
