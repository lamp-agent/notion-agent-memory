import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { finalFixture } from './final-runtime-fixture.mjs';
import { fixtureEnv } from './subprocess-env.mjs';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const preload = new URL('./perception-runtime-preload.mjs', import.meta.url).href;

export async function cliFixture(t, writes = true) {
  const f = await finalFixture(t, {
    properties: { Tier: 'select', Importance: 'number', Status: 'select' },
  });
  const home = dirname(f.cache);
  const cwd = join(home, 'catalog');
  await mkdir(cwd);
  const file = join(home, 'private.env');
  await writeFile(
    file,
    [
      'NOTION_TOKEN=fixture-notion',
      'NOTION_DATA_SOURCE_ID=' + f.sources[0],
      'KB_CACHE_PATH=' + JSON.stringify(f.cache.replaceAll('\\', '/')),
      'KB_ENABLE_WRITES=' + writes,
    ].join('\n'),
    { mode: 0o600 },
  );
  const env = {
    ...fixtureEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PERCEPTION_TEST_ENDPOINT: f.origin,
  };
  // Keep the original cache and loopback API when switching installed versions.
  function cli(entry) {
    async function run(...args) {
      // The preload redirects Notion to the loopback fixture and rejects every other remote origin.
      return exec(
        process.execPath,
        [
          '--experimental-test-module-mocks',
          '--import',
          preload,
          entry,
          ...args,
          '--env-file',
          file,
        ],
        { cwd, env, timeout: 15_000, windowsHide: true },
      );
    }
    const json = async (...args) => {
      const { stdout, stderr } = await run(...args, '--json');
      assert.doesNotMatch(stdout + stderr, /fixture-notion/);
      return JSON.parse(stdout);
    };
    return { run, json };
  }
  return { ...f, home, cwd, file, cli, ...cli(checkout) };
}
