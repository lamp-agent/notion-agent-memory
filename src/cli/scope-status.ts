import { isDeepStrictEqual, parseArgs } from 'node:util';
import { extraSources, readId } from '../cache-config.js';
import { readProjectPolicy } from '../project-policy.js';
import { defaultEnvFile, loadCliEnv, type CliEnvOptions } from './env.js';

// Local retrieval can use a token-free profile. A server launch can choose
// another file in the same directory. Compare the two before opening any DB.
export function scopeStatus(argv: string[], options: CliEnvOptions = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'env-file': { type: 'string' },
      'guard-profile': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  function inspect(fallback: 'retrieval' | 'server') {
    const { env, envFile } = loadCliEnv({
      ...options,
      envFile: values['env-file'],
      guardProfile: values['guard-profile'],
      fallback,
    });
    const { mode, binding } = readProjectPolicy(env);
    const primary = env.NOTION_DATA_SOURCE_ID?.trim()
      ? readId('NOTION_DATA_SOURCE_ID', env.NOTION_DATA_SOURCE_ID)
      : undefined;
    const file = !envFile
      ? 'none'
      : values['env-file'] !== undefined
        ? 'specified'
        : envFile === defaultEnvFile(options)
          ? 'user'
          : 'project';
    return {
      public: {
        file,
        policy: mode,
        binding: binding ?? null,
        primary_configured: primary !== undefined,
      },
      primary,
      additional: extraSources(env.KB_EXTRA_DATA_SOURCE_IDS, primary ?? '').extraDataSourceRoles,
      cache: env.KB_CACHE_PATH,
    };
  }
  const local = inspect('retrieval');
  const server = inspect('server');
  const differences: string[] = [];
  if (local.public.policy !== server.public.policy) differences.push('policy');
  if (local.public.binding !== server.public.binding) differences.push('binding');
  if (local.primary !== server.primary) differences.push('primary_source');
  if (!isDeepStrictEqual(local.additional, server.additional))
    differences.push('additional_sources');
  if (local.cache !== server.cache) differences.push('cache_path');
  const report = { retrieval: local.public, serve: server.public, differences };
  if (values.json) return JSON.stringify(report);

  function line(label: string, item: typeof local.public) {
    const target =
      item.binding === ''
        ? 'personal'
        : item.binding !== null
          ? 'project ' + JSON.stringify(item.binding)
          : item.policy === 'explicit'
            ? 'unbound, selection required'
            : 'unbound, legacy reads can span projects';
    return [
      label,
      'file checked ' + item.file,
      item.policy,
      target,
      ...(item.primary_configured ? [] : ['no primary source configured']),
    ].join(' · ');
  }
  return [
    line('Local recall and context', report.retrieval),
    line('New serve process', report.serve),
    ...(differences.length
      ? [
          'Different settings · ' + differences.join(', '),
          'Check the launch directory and environment. Choose the intended profile with --env-file.',
        ]
      : []),
    'Configuration only. No connection or sync check.',
  ].join('\n');
}
