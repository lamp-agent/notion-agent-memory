import type { ProjectRequest } from '../project-policy.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function inferredName(value: string): string {
  const scope = value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  if (!scope) throw new Error('Cannot infer a project name. Pass --scope <name>.');
  return scope;
}

function originName(repo: string): string | undefined {
  const dotGit = join(repo, '.git');
  let gitDir = dotGit;
  if (statSync(dotGit).isFile()) {
    // Linked worktrees have a gitdir file and keep remotes in the common config.
    const linked = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, 'utf8'));
    if (!linked) return;
    gitDir = resolve(repo, linked[1]!.trim());
    const commonDir = join(gitDir, 'commondir');
    if (existsSync(commonDir)) gitDir = resolve(gitDir, readFileSync(commonDir, 'utf8').trim());
  }
  const config = join(gitDir, 'config');
  if (!existsSync(config)) return;
  let origin = false;
  for (const raw of readFileSync(config, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) origin = /^\[remote\s+"origin"\]\s*(?:[#;].*)?$/i.test(line);
    else if (origin) {
      const url = /^url\s*=\s*(?:"([^"]+)"|([^\s#;]+))/i.exec(line);
      if (url) {
        const remote = (url[1] ?? url[2]!).replace(/[?#].*$/, '').replace(/[/\\]+$/, '');
        const tail = remote
          .split(/[/:\\]/)
          .at(-1)
          ?.replace(/\.git$/i, '');
        if (tail) return tail;
      }
    }
  }
}

export function resolveScope(
  scope: string | undefined,
  autoScope: boolean,
  cwd: string,
  exact = false,
): string | undefined {
  if (scope !== undefined) {
    if (autoScope) throw new Error('Choose one of --scope and --auto-scope.');
    if (!scope.trim()) throw new Error('--scope needs a nonempty name.');
    return exact ? scope : scope.trim();
  }
  if (!autoScope) return;
  const current = resolve(cwd);
  for (let dir = current; ; dir = dirname(dir)) {
    const override = join(dir, '.notion-memory.json');
    if (existsSync(override)) {
      let name: unknown;
      try {
        name = JSON.parse(readFileSync(override, 'utf8')).scope;
      } catch {
        throw new Error('Expected a JSON object with a scope in ' + override);
      }
      if (typeof name !== 'string' || !name.trim())
        throw new Error('Expected a nonempty scope in ' + override);
      return exact ? name : name.trim();
    }
    if (existsSync(join(dir, '.git'))) return inferredName(originName(dir) ?? basename(dir));
    if (dirname(dir) === dir) return inferredName(basename(current));
  }
}

type ProjectFlags = {
  scope?: string | undefined;
  'auto-scope'?: boolean | undefined;
  personal?: boolean | undefined;
  'all-scopes'?: boolean | undefined;
};
export function projectFlags(values: ProjectFlags, cwd: string, exact: boolean): ProjectRequest {
  if (
    [
      values.scope !== undefined,
      values['auto-scope'],
      values.personal,
      values['all-scopes'],
    ].filter(Boolean).length > 1
  )
    throw new Error('Choose just one project selection option.');
  if (values.personal) return { scope: '' };
  if (values['all-scopes']) return { all_scopes: true };
  const scope = resolveScope(values.scope, !!values['auto-scope'], cwd, exact);
  return scope === undefined ? {} : { scope };
}
