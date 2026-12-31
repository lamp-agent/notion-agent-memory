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
