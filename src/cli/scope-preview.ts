import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadCacheConfig } from '../cache-config.js';
import {
  legacyProjects,
  readProjectPolicy,
  selectProject,
  type ProjectPolicy,
  type ProjectRequest,
} from '../project-policy.js';
import { memoryWhere } from '../storage/memory-store.js';
import { offlineSnapshot, unchecked } from '../storage/offline-snapshot.js';
import { cliHome, retrievalFallback, loadCliEnv, type CliEnvOptions } from './env.js';
import { projectFlags } from './scope.js';

type TierRow = { scope: string; tier: string };
function projection(
  rows: TierRow[],
  policy: ProjectPolicy,
  input: ProjectRequest,
  globalCore: boolean,
) {
  const choice = selectProject(policy, input);
  if ('scope_required' in choice) return choice;
  const projects = (predicate: (r: TierRow) => boolean) => [
    ...new Set(rows.filter(predicate).map((r) => r.scope)),
  ];
  const selected = choice.kind === 'one' ? choice.scope : undefined;
  const recall = projects((r) => selected === undefined || r.scope === selected);
  if (choice.kind === 'all')
    return {
      selection: choice,
      recall,
      context: 'choose_one',
      bootstrap: 'choose_one',
      expand: 'use_each_project_pin',
    };
  const context =
    policy.mode === 'explicit'
      ? globalCore && selected
        ? projects(
            (r) =>
              r.scope === selected ||
              ((r.scope === '' || r.scope === 'global') && r.tier === 'core'),
          )
        : recall
      : projects((r) => {
          if (!selected || selected === 'global') return r.scope === '' || r.scope === 'global';
          return (
            r.scope === selected ||
            (globalCore && r.scope === '' && r.tier === 'procedural') ||
            (globalCore && (r.scope === '' || r.scope === 'global') && r.tier === 'core')
          );
        });
  return { selection: choice, recall, bootstrap: recall, context, expand: recall };
}

export async function scopePreview(argv: string[], options: CliEnvOptions = {}) {
  if (argv[0] !== 'preview') throw new Error('Use scope preview to compare project selection.');
  const flag = { type: 'boolean' } as const,
    str = { type: 'string' } as const;
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      scope: str,
      'auto-scope': flag,
      personal: flag,
      decisions: flag,
      'include-global-core': flag,
      'no-global': flag,
      'all-scopes': flag,
      'as-of': str,
      'env-file': str,
      json: flag,
    },
  });
  const raw = values['as-of'];
  if (
    raw !== undefined &&
    !z.union([z.iso.date(), z.iso.datetime({ offset: true })]).safeParse(raw).success
  )
    throw new Error('--as-of needs an ISO date or timestamp with a time zone.');
  const at = raw ? new Date(raw).toISOString() : new Date().toISOString();
  const cwd = options.cwd ?? process.cwd();
  const request = projectFlags(values, cwd, true);
  const legacy = projectFlags(values, cwd, !!values.decisions);
  if (values['include-global-core'] && values['no-global'])
    throw new Error('Choose one global context setting.');
  const { env } = loadCliEnv({
    ...options,
    envFile: values['env-file'],
    fallback: retrievalFallback(values),
  });
  const policy = readProjectPolicy(env);
  const { cachePath, dataSourceId, extraDataSourceIds } = loadCacheConfig(env, cliHome(options));
  const report = offlineSnapshot(cachePath, (db) => {
    const primary = db
      .prepare(
        "SELECT 1 FROM data_sources WHERE enabled=1 AND data_source_id=? AND data_source_id=(SELECT value FROM sync_state WHERE key='data_source_id')",
      )
      .get(dataSourceId);
    if (!primary)
      return unchecked('source_unavailable', 'Use the cache for the selected primary source.');
    const allowed = JSON.stringify([dataSourceId, ...extraDataSourceIds]);
    const missing = db
      .prepare(
        `SELECT 1 FROM json_each(?) ids
   LEFT JOIN data_sources d ON d.data_source_id=ids.value AND d.enabled=1
   LEFT JOIN sync_state t ON t.key='last_content_sync_at:'||d.data_source_id
   WHERE d.data_source_id IS NULL OR t.value IS NULL OR t.value='' LIMIT 1`,
      )
      .get(allowed);
    if (missing)
      return unchecked(
        'incomplete_sync',
        'Complete a sync for each selected source before previewing its projects.',
      );
    const visible = memoryWhere({ as_of_iso: at });
    const rows = db
      .prepare(
        `SELECT DISTINCT s.scope,s.memory_tier FROM sources s JOIN data_sources d USING(data_source_id)
    WHERE d.enabled=1 AND d.data_source_id IN (SELECT value FROM json_each(?)) AND s.status='active'
    ${visible.sql} ORDER BY s.scope,s.memory_tier`,
      )
      .all(allowed, ...visible.params)
      .map((r) => ({ scope: String(r.scope), tier: String(r.memory_tier) }));
    return {
      ok: true as const,
      status: 'preview',
      as_of_iso: at,
      configured_policy: policy.mode,
      legacy: projection(rows, legacyProjects, legacy, !values['no-global']),
      explicit: projection(
        rows,
        { ...policy, mode: 'explicit' },
        request,
        !!values['include-global-core'],
      ),
    };
  });
  if (values.json) return JSON.stringify(report);
  if (!report.ok) return 'Preview unavailable. ' + report.advice;
  return [
    'Eligible projects before ranking and decision checks. An empty name means personal memory.',
    'Configured policy ' + policy.mode,
    '2.x legacy ' + JSON.stringify(report.legacy),
    'Explicit ' + JSON.stringify(report.explicit),
  ].join('\n');
}
