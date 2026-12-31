import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { extraSources, readId } from '../cache-config.js';
import { readProjectPolicy } from '../project-policy.js';

export interface CliEnvOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  envFile?: string | undefined;
  guardProfile?: boolean | undefined;
  fallback?: 'missing-config' | 'missing-token' | 'server' | 'cache' | 'retrieval' | 'none';
}

export function cliHome(options: CliEnvOptions = {}) {
  const env = options.env ?? process.env;
  return resolve(options.homeDir ?? (env.HOME || env.USERPROFILE || homedir()));
}

export function defaultEnvFile(options: CliEnvOptions = {}) {
  return join(cliHome(options), '.notion-agent-memory', '.env');
}

export function parseProfile(text: string) {
  // Node includes an initial UTF-8 byte order mark in the first key.
  return parseEnv(text.replace(/^\uFEFF/u, ''));
}

export function readEnvFile(path: string) {
  return parseProfile(readFileSync(path, 'utf8'));
}

export function sameSource(ambient: NodeJS.ProcessEnv, settings: NodeJS.ProcessEnv) {
  const id = (value: string | undefined) => value?.trim().replaceAll('-', '').toLowerCase();
  const a = id(ambient.NOTION_DATA_SOURCE_ID);
  const b = id(settings.NOTION_DATA_SOURCE_ID);
  // A split profile can supply the ID from the environment, and the
  // binding or token from a file. Only two different IDs are a conflict.
  return !a || !b || a === b;
}

// A path chosen by connect is still an implicit profile when the client
// launches later. Compare effective IDs and paths without logging values.
export function checkProfile(ambient: NodeJS.ProcessEnv, settings: NodeJS.ProcessEnv, cwd: string) {
  const merged = { ...ambient, ...settings };
  const equivalent = (key: string, current: string, file: string) => {
    if (key === 'KB_PROJECT_SCOPE') return current === file;
    const a = current.trim();
    const b = file.trim();
    if (a === b) return true;
    if (key === 'KB_EXTRA_DATA_SOURCE_IDS') {
      const primary = merged.NOTION_DATA_SOURCE_ID?.trim()
        ? readId('NOTION_DATA_SOURCE_ID', merged.NOTION_DATA_SOURCE_ID)
        : '';
      return isDeepStrictEqual(
        extraSources(a, primary).extraDataSourceRoles,
        extraSources(b, primary).extraDataSourceRoles,
      );
    }
    // An empty token or ID is a placeholder. Empty flags such as
    // KB_ENABLE_WRITES, on the other hand, can mean disabled.
    if (!a && (key === 'NOTION_TOKEN' || key === 'NOTION_DATA_SOURCE_ID')) return true;
    if (!a || !b) return false;
    if (key === 'NOTION_DATA_SOURCE_ID' || key === 'NOTION_ROOT_ID')
      return readId(key, a) === readId(key, b);
    if (key === 'KB_CACHE_PATH') return resolve(cwd, a) === resolve(cwd, b);
    return false;
  };
  for (const [key, file] of Object.entries(settings)) {
    if (!key.startsWith('NOTION_') && !key.startsWith('KB_')) continue;
    const current = ambient[key];
    if (current !== undefined && file !== undefined && !equivalent(key, current, file))
      throw new Error(
        'The discovered profile conflicts with the client environment. Choose an explicit --env-file.',
      );
  }
  // A legacy policy and a binding may originate in different places.
  readProjectPolicy(merged);
}

/** Prefer project credentials only when the file supplies the required settings. */
export function discoverEnvFile(options: CliEnvOptions = {}) {
  const local = resolve(options.cwd ?? process.cwd(), '.env');
  const user = defaultEnvFile(options);
  if (options.fallback === 'retrieval' || options.fallback === 'server') {
    const ambient = options.env ?? process.env;
    for (const path of [local, user]) {
      if (!existsSync(path)) continue;
      const settings = readEnvFile(path);
      if (!sameSource(ambient, settings)) continue;
      if (options.fallback === 'server') {
        if (
          settings.NOTION_TOKEN?.trim() &&
          (settings.NOTION_DATA_SOURCE_ID?.trim() || ambient.NOTION_DATA_SOURCE_ID?.trim())
        )
          return path;
        continue;
      }
      if (
        path === user ||
        settings.NOTION_DATA_SOURCE_ID?.trim() ||
        (ambient.NOTION_DATA_SOURCE_ID?.trim() &&
          (settings.KB_PROJECT_SCOPE !== undefined ||
            settings.KB_PROJECT_POLICY !== undefined ||
            settings.NOTION_TOKEN?.trim()))
      )
        return path;
    }
    return;
  }
  if (existsSync(local)) {
    const settings = readEnvFile(local);
    if (
      options.fallback === 'cache' &&
      (settings.NOTION_DATA_SOURCE_ID?.trim() || settings.KB_CACHE_PATH?.trim())
    )
      return local;
    if (
      settings.NOTION_TOKEN?.trim() &&
      (options.fallback === 'missing-token' || settings.NOTION_DATA_SOURCE_ID?.trim())
    )
      return local;
  }
  return existsSync(user) ? user : undefined;
}

export function loadCliEnv(options: CliEnvOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const ambient = options.env ?? process.env;
  // Project selection flags must never affect profile discovery. A source
  // plus an explicit policy or binding is a complete offline profile.
  const offline =
    options.fallback === 'cache' ||
    (options.fallback === 'retrieval' &&
      (ambient.KB_PROJECT_SCOPE !== undefined || ambient.KB_PROJECT_POLICY !== undefined));
  // Never attach a project's source to an ambient server token implicitly.
  const needsFile = offline
    ? !ambient.NOTION_DATA_SOURCE_ID?.trim()
    : !ambient.NOTION_TOKEN?.trim() ||
      (options.fallback !== 'missing-token' &&
        options.fallback !== 'server' &&
        !ambient.NOTION_DATA_SOURCE_ID?.trim());
  if (options.guardProfile && options.envFile === undefined)
    throw new Error('--guard-profile requires --env-file.');
  const envFile =
    options.envFile !== undefined
      ? resolve(cwd, options.envFile)
      : needsFile && options.fallback !== 'none'
        ? discoverEnvFile(options)
        : undefined;
  const env = { ...ambient };
  if (envFile !== undefined) {
    if (!existsSync(envFile)) throw new Error('Environment file does not exist: ' + envFile);
    const settings = readEnvFile(envFile);
    if (options.guardProfile) checkProfile(ambient, settings, cwd);
    if (
      options.envFile === undefined &&
      (options.fallback === 'retrieval' || options.fallback === 'server') &&
      !sameSource(ambient, settings)
    )
      throw new Error('The selected project profile changed. Retry with an explicit --env-file.');
    // Guarded MCP and hook launches follow the same server rule. A
    // complete environment stays self-contained, and a token by itself
    // never acquires a source from a discovered file.
    if (!options.guardProfile || !ambient.NOTION_TOKEN?.trim()) {
      for (const [key, value] of Object.entries(settings))
        if (
          (options.envFile !== undefined && !options.guardProfile) ||
          (key === 'KB_PROJECT_SCOPE' ? env[key] === undefined : !env[key]?.trim())
        )
          env[key] = value;
    }
  }
  env.KB_CACHE_PATH = env.KB_CACHE_PATH?.trim()
    ? resolve(cwd, env.KB_CACHE_PATH.trim())
    : join(cliHome(options), '.notion-agent-memory', 'v2', 'knowledge.sqlite');
  return { env, envFile };
}

function dotenvValue(value: string) {
  if (/[\r\n\0]/u.test(value)) throw new Error('Expected a single-line environment value.');
  if (/^[\w./:=+-]*$/u.test(value)) return value;
  for (const quote of ["'", '"', '`']) {
    if (value.includes(quote)) continue;
    const encoded = quote + value + quote;
    if (parseEnv('KEY=' + encoded).KEY === value) return encoded;
  }
  if (parseEnv('KEY=' + value).KEY === value) return value;
  throw new Error('Environment value cannot be represented safely in a Node .env file.');
}

export async function writePrivateEnvFile(path: string, values: Record<string, string>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { publishEnvFile } = await import('./private-env-file.js');
  return publishEnvFile(path, (bytes) => editEnv(bytes, values));
}

// A null assignment removes all definitions. Empty strings remain meaningful
// values, in particular the personal project. Preserve unrelated settings.
export function editEnv(bytes: Buffer, values: Record<string, string | null>) {
  const assignments = new Map<string, string | null>();
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][\w]*$/.test(name)) throw new Error('Invalid environment variable name.');
    // A bare empty value after "export" or spaces can absorb the next
    // assignment on Node 24. An empty binding must round-trip literally.
    assignments.set(
      name,
      value === null
        ? null
        : name === 'KB_PROJECT_SCOPE' && value === ''
          ? '""'
          : dotenvValue(value),
    );
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let result = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  // Consume complete logical assignments, including quoted multiline values. Text inside
  // such a value may itself resemble a setting. Keep every unrelated byte as written.
  const line =
    /(?:[ \t]*(?:#[^\r\n]*)?|([ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*)(?:'[^']*'|"[^"]*"|`[^`]*`|(?:[^ \t\r\n#"'`][^\r\n#]*?)?)([ \t]*(?:#[^\r\n]*)?))(\r\n|\r|\n|$)/y;
  line.lastIndex = result.length;
  const missing = new Map(assignments);
  while (line.lastIndex < text.length) {
    const match = line.exec(text);
    if (!match || !match[0]) throw new Error('Unsupported assignment in the existing .env file.');
    const name = match[2];
    if (name && assignments.has(name)) {
      const encoded = assignments.get(name);
      if (encoded !== null && encoded !== undefined)
        result += match[1]! + encoded + match[3] + match[4];
      else if (match[3]?.trim()) result += match[3] + match[4];
      missing.delete(name);
    } else result += match[0];
  }
  const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  for (const [name, encoded] of missing) {
    if (encoded === null) continue;
    if (result && !/[\r\n]$/.test(result)) result += newline;
    result += name + '=' + encoded + newline;
  }
  return Buffer.from(result);
}
