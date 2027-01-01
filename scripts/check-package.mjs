import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkHandoff } from './check-handoff.mjs';
import { checkCitations } from './check-citations.mjs';
import { checkProjectUpgrade, checkWithdrawalUpgrade } from './check-project-upgrade.mjs';
import { pathToFileURL } from 'node:url';

// Exercise the actual tarball outside the checkout. Pass built older checkouts
// to exercise their installed tarballs too. Only synthetic data ever enters this scratch cache.
const dir = mkdtempSync(join(tmpdir(), 'nam-install-'));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const meta = json('package.json');
const npm = process.env.npm_execpath;
const source = randomUUID(),
  prior = randomUUID(),
  current = randomUUID();
const completed = randomUUID(),
  pending = randomUUID(),
  added = randomUUID();
const cutoff = '2027-03-01T00:00:00.000Z';

function run(root, flag) {
  return execFileSync(process.execPath, [join(root, 'dist', 'index.js'), flag], {
    cwd: dir,
    timeout: 45000,
    encoding: 'utf8',
    env: {
      HOME: dir,
      USERPROFILE: dir,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
  }).trim();
}

function page(id) {
  return {
    authorship: { creator: 'person', editor: 'person', verifiedEdition: true },
    source: {
      page_id: id,
      data_source_id: source,
      title: id === prior ? 'MySQL' : 'PostgreSQL',
      kind: 'note',
      scope: 'catalog',
      tags: [],
      status: 'active',
      source_url: '',
      created_time: '2022-01-01T00:00:00.000Z',
      last_edited_time: '2026-01-01T00:00:00.000Z',
      synced_at: '2026-01-02T00:00:00.000Z',
      content_hash: id,
      raw_properties: {},
    },
    blocks: [],
    media_assets: [],
  };
}
async function open(root, step, db) {
  const { SqliteStore } = await import(
    pathToFileURL(join(root, 'dist', 'storage', 'sqlite-store.js')).href
  );
  const store = new SqliteStore(db);
  try {
    store.bind(source);
    const replay = () => store.claimOperation(completed, 'create-old', 'create', null);
    const inFlight = () => store.claimOperation(pending, 'create-current', 'create', null);
    const later = () => store.claimOperation(added, 'update-current', 'update', current);
    if (step === 'seed') {
      store.upsertPage(page(prior));
      store.upsertPage(page(current));
      store.memory.supersede(prior, current, cutoff);
      assert.equal(replay().fresh, true);
      store.settleOperation(completed, 'completed', { page_id: prior }, prior);
      assert.equal(inFlight().fresh, true);
      store.observeCreatedPage(pending, current);
    }
    assert.equal(store.memory.get(prior).valid_until, cutoff);
    assert.equal(store.memory.get(prior).superseded_by_page_id, current);
    assert.equal(store.memory.get(current).valid_from, cutoff);
    assert.equal(store.search({ query: 'PostgreSQL', scope: 'catalog' })[0]?.page_id, current);
    const previous = replay();
    assert.equal(previous.fresh, false);
    assert.equal(previous.operation.state, 'completed');
    assert.equal(JSON.parse(previous.operation.result_json).page_id, prior);
    const waiting = inFlight();
    assert.equal(waiting.fresh, false);
    assert.equal(waiting.operation.state, 'pending');
    assert.equal(waiting.operation.target_page_id, current);
    assert.throws(
      () => store.claimOperation(pending, 'changed', 'create', null),
      /different request/,
    );
    if (step === 'upgrade') {
      assert.equal(later().fresh, true);
      store.settleOperation(added, 'completed', { page_id: current }, current);
    }
    if (step !== 'seed') {
      const op = later();
      assert.equal(op.fresh, false);
      assert.equal(op.operation.state, 'completed');
      assert.equal(JSON.parse(op.operation.result_json).page_id, current);
    }
  } finally {
    store.close();
  }
  console.log(step, json(join(root, 'package.json')).version);
}

const joinTemp = () => mkdtempSync(join(dir, 'version-'));
function install(checkout, destination) {
  const [packed] = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, 'pack', '--json', '--pack-destination', destination, '--ignore-scripts'],
      { cwd: checkout, encoding: 'utf8', timeout: 60000 },
    ),
  );
  assert.equal(packed.name, meta.name);
  assert.equal(packed.version, json(join(checkout, 'package.json')).version);
  for (const f of packed.files)
    assert.ok(
      !/(^|\/)(?:\.env(?!\.example$)|.*\.sqlite(?:-.*)?$|node_modules\/|\.git\/)/i.test(f.path),
      f.path,
    );
  writeFileSync(join(destination, 'package.json'), JSON.stringify({ private: true }));
  execFileSync(
    process.execPath,
    [
      npm,
      'install',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
      '--package-lock=true',
      '--ignore-scripts',
      './' + packed.filename,
    ],
    { cwd: destination, timeout: 120000, stdio: 'inherit' },
  );
  const root = join(destination, 'node_modules', meta.name);
  assert.equal(run(root, '--version'), packed.version);
  // Exercise a clean offline reinstall using only the local tarball and
  // the registry cache warmed above. Run all upgrades from this install.
  const lock = json(join(destination, 'package-lock.json'));
  const entry = lock.packages['node_modules/' + meta.name];
  assert.equal(entry.integrity, packed.integrity);
  assert.equal(entry.resolved, 'file:' + packed.filename);
  execFileSync(
    process.execPath,
    [npm, 'ci', '--offline', '--no-audit', '--no-fund', '--ignore-scripts'],
    { cwd: destination, timeout: 120000, stdio: 'inherit' },
  );
  assert.deepEqual(json(join(destination, 'package-lock.json')), lock);
  assert.equal(run(root, '--version'), packed.version);
  console.log('Offline reinstall verified for', packed.version);
  return { root, packed };
}

try {
  assert.ok(npm, 'Use npm run check:package after building');
  assert.equal(json('package-lock.json').packages[''].version, meta.version);
  assert.equal(json('package-lock.json').version, meta.version);
  assert.equal(json('server.json').version, meta.version);
  const { root, packed } = install(process.cwd(), joinTemp());
  for (const file of [
    'LICENSE',
    'server.json',
    'README.md',
    'README.zh-CN.md',
    'docs/NOTION.md',
    'dist/index.js',
  ])
    assert.ok(existsSync(join(root, file)), file);
  assert.equal(json(join(root, 'server.json')).version, meta.version);
  const demo = run(root, 'demo');
  assert.match(demo, /scope_required/);
  assert.match(demo, /confirm_before_use/);
  assert.match(demo, /The catalog uses PostgreSQL\. Effective 2024-01-01\./);
  assert.equal(demo.match(/Quote verified against the pinned block\./g)?.length, 2);
  await checkCitations(join(root, 'dist', 'index.js'));
  console.log('Verified offline citations against the installed CLI');
  const previousBuilds = process.argv.slice(2);
  for (const checkout of previousBuilds.length ? previousBuilds : [undefined]) {
    const scratch = joinTemp();
    try {
      const db = join(scratch, 'isolated.sqlite');
      const previous = checkout ? install(resolve(checkout), scratch).root : root;
      if (checkout) assert.notEqual(json(join(previous, 'package.json')).version, meta.version);
      await open(previous, 'seed', db);
      await open(root, 'upgrade', db);
      await open(previous, 'rollback', db);
      await open(root, 'reopen', db);
      await checkHandoff(previous, root);
      const from = json(join(previous, 'package.json')).version;
      if (checkout && ['2.4.0', '2.4.1', '2.4.2'].includes(from))
        await checkWithdrawalUpgrade(previous, root, from);
      if (checkout && from === '2.6.0') await checkProjectUpgrade(previous, root);
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 4 });
    }
  }
  console.log(packed.filename, packed.integrity);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}
