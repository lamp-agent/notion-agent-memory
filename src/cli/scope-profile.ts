import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readProjectPolicy } from '../project-policy.js';
import { defaultEnvFile, editEnv, parseProfile, type CliEnvOptions } from './env.js';
import { publishEnvFile } from './private-env-file.js';
import { projectFlags } from './scope.js';

/** Edit one existing profile only. A command run in a repository must never
 * silently update the repository's .env instead of the user's profile. */
export async function scopeProfile(argv: string[], options: CliEnvOptions = {}) {
  const [verb, ...args] = argv;
  if (verb !== 'bind' && verb !== 'unbind') throw new Error('Choose scope bind or scope unbind.');
  const flag = { type: 'boolean' } as const;
  const str = { type: 'string' } as const;
  const { values } = parseArgs({
    args,
    options: {
      'env-file': str,
      scope: str,
      'auto-scope': flag,
      personal: flag,
      legacy: flag,
      apply: flag,
      json: flag,
    },
  });
  const cwd = options.cwd ?? process.cwd();
  const path = resolve(cwd, values['env-file'] ?? defaultEnvFile(options));
  const { scope } = projectFlags(values, cwd, true);
  if (verb === 'bind' && (scope === undefined || values.legacy))
    throw new Error(
      'Bind with --scope <name>, --auto-scope or --personal. Use unbind --legacy to switch back.',
    );
  if (verb === 'unbind' && scope !== undefined)
    throw new Error('Do not specify a project when unbinding.');
  const policy = readProjectPolicy({
    KB_PROJECT_POLICY: values.legacy ? 'legacy' : 'explicit',
    KB_PROJECT_SCOPE: scope,
  });
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1)
    throw new Error('Choose an existing regular profile with --env-file, or run init first.');
  const prior = readFileSync(path);
  const next = editEnv(prior, {
    KB_PROJECT_POLICY: policy.mode,
    KB_PROJECT_SCOPE: policy.binding ?? null,
  });
  // Check how Node would actually interpret the file. Do not print either
  // side of this comparison, even when parsing a malformed secret.
  const other = (settings: NodeJS.ProcessEnv) => {
    delete settings.KB_PROJECT_POLICY;
    delete settings.KB_PROJECT_SCOPE;
    return settings;
  };
  const parsed = parseProfile(next.toString('utf8'));
  if (
    parsed.KB_PROJECT_POLICY !== policy.mode ||
    parsed.KB_PROJECT_SCOPE !== policy.binding ||
    !isDeepStrictEqual(other(parsed), other(parseProfile(prior.toString('utf8'))))
  )
    throw new Error('Cannot change this profile without altering other settings.');
  const changed = !prior.equals(next);
  if (values.apply)
    await publishEnvFile(
      path,
      (current) => {
        if (!prior.equals(current)) throw new Error('Profile changed. Preview it again.');
        return next;
      },
      true,
    );
  const warning =
    scope === undefined && (options.env ?? process.env).KB_PROJECT_SCOPE !== undefined
      ? 'Unset KB_PROJECT_SCOPE in the client environment too.'
      : undefined;
  const result = {
    profile: path,
    policy: policy.mode,
    binding: policy.binding ?? null,
    applied: !!values.apply,
    changed,
    warning,
  };
  if (values.json) return JSON.stringify(result);
  return [
    (values.apply ? (changed ? 'Updated ' : 'Already configured ') : 'Preview ') + path,
    'Selection policy ' + policy.mode,
    scope === undefined
      ? 'No profile binding.'
      : scope === ''
        ? 'Personal memory.'
        : 'Project ' + JSON.stringify(scope),
    ...(warning ? [warning] : []),
    values.apply
      ? 'Restart clients using this profile.'
      : 'Repeat with --apply to save this profile.',
  ].join('\n');
}
