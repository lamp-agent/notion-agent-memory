import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cliFixture } from '../test/cli-fixture.mjs';
import { rich } from '../test/final-runtime-fixture.mjs';
import { fixtureEnv } from '../test/subprocess-env.mjs';

// The same drill runs against the built CLI and the clean tarball install.
export async function checkCitations(entry) {
  const cleanup = [];
  try {
    const f = await cliFixture({ after: (fn) => cleanup.push(fn) }, false);
    const quote = 'The periwinkle deployment starts on Friday.';
    const page = f.page('Rollout', f.sources[0], '');
    f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(quote) } });
    const cli = f.cli(entry);
    await cli.json('sync', '--mode', 'full');
    const { hits } = await cli.json('recall', 'periwinkle', '--personal', '--decisions');
    const { page_id, expand } = hits[0];
    assert.equal(page_id, page.id);
    assert.equal(expand.scope, '');
    const citation = { page_id, quote, expand };
    const verify = citationCheck(entry, f, ['--personal']);
    verify([citation], 'matched', 0);
    verify(
      [citation, { ...citation, quote: 'The periwinkle deployment starts on Monday.' }],
      'review_required',
      1,
    );
    verify([], 'invalid_input', 1);
    writeFileSync(f.cache + '-journal', 'incomplete', { flag: 'wx' });
    verify([citation], 'busy_cache', 1);
    unlinkSync(f.cache + '-journal');
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}

export function citationCheck(entry, f, args) {
  const home = dirname(f.cache);
  const snapshot = () =>
    readdirSync(home)
      .filter((name) => join(home, name).startsWith(f.cache))
      .map((name) => [name, readFileSync(join(home, name))]);
  return (citations, status, code) => {
    const before = snapshot();
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'data:text/javascript,globalThis.fetch=()=>process.exit(76)',
        entry,
        'verify',
        ...args,
        '--json',
      ],
      {
        cwd: home,
        timeout: 15000,
        windowsHide: true,
        encoding: 'utf8',
        input: JSON.stringify({ citations }),
        env: {
          ...fixtureEnv(),
          HOME: home,
          USERPROFILE: home,
          NOTION_DATA_SOURCE_ID: f.sources[0],
          KB_CACHE_PATH: f.cache,
        },
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, code, child.stderr);
    const data = JSON.parse(child.stdout);
    assert.equal(data.ok, code === 0);
    assert.equal(data.status, status);
    assert.doesNotMatch(child.stdout + child.stderr, /periwinkle|fixture-notion/iu);
    for (const { page_id, expand } of citations)
      assert.ok(!child.stdout.includes(page_id) && !child.stdout.includes(expand.expected_version));
    assert.deepEqual(snapshot(), before);
    return data;
  };
}
