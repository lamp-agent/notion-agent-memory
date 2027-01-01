import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { OpenAICompatibleEmbeddings, loadEmbeddingConfig } from '../ai/embeddings.js';
import { OpenAICompatibleMemoryModel } from '../ai/memory-model.js';
import { OpenAICompatibleProvider, loadAiConfig } from '../ai/provider.js';
import { loadCacheConfig, loadConfig } from '../config.js';
import { MEMORY_TIERS } from '../domain/types.js';
import { NotionApiClient } from '../notion/api-client.js';
import { decisionSchemaText } from '../notion/decision-schema.js';
import { EmbeddingIndex } from '../search/embedding-index.js';
import { HybridSearch } from '../search/hybrid-search.js';
import { MemoryRanking, loadMemoryRankingConfig } from '../search/memory-ranking.js';
import type { EvidenceSelection } from '../service/evidence.js';
import { KnowledgeService } from '../service/knowledge-service.js';
import { MemoryLifecycle, type RememberInput } from '../service/memory-lifecycle.js';
import { checkText } from '../storage/decision-window.js';
import { SqliteStore } from '../storage/sqlite-store.js';
import { nodeEngine, supportsNodeVersion } from '../version.js';
import { auditDecisions, auditText } from './decision-audit.js';
import { detectHarnesses } from './connect.js';
import { cliHome, loadCliEnv } from './env.js';
import { parseNotionId } from './notion-id.js';
import { cliSelection, projectRead, readProjectPolicy, selectProject } from '../project-policy.js';
import { projectFlags } from './scope.js';

type Command = 'status' | 'doctor' | 'sync' | 'remember' | 'recall';
interface Options {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  onUnhealthy?: () => void;
}
const stringFlag = { type: 'string' } as const;
const boolFlag = { type: 'boolean' } as const;
const shared = { 'env-file': stringFlag, json: boolFlag };
const scoped = { ...shared, scope: stringFlag, 'auto-scope': boolFlag };
const modeNames = ['incremental', 'full', 'tombstone_sweep'] as const;
const statusNames = ['fact', 'preference', 'hypothesis', 'episode'] as const;
const detailNames = ['l0', 'l1', 'l2', 'auto_budget'] as const;

function choice<T extends string>(name: string, value: string | undefined, allowed: readonly T[]) {
  if (value === undefined) return undefined;
  const match = allowed.find((item) => item === value);
  if (!match) throw new Error(`--${name} must be one of ${allowed.join(', ')}`);
  return match;
}

function integer(name: string, value: string | undefined, max: number) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > max)
    throw new Error(`--${name} must be an integer from 1 to ${max}`);
  return number;
}

function singleText(args: string[], command: string, label: string) {
  if (args.length !== 1 || !args[0]?.trim())
    throw new Error(`Usage: notion-agent-memory ${command} "<${label}>" [options]`);
  return args[0];
}

function citationUrl(
  hit: {
    url?: string;
    page_id: string;
    block_id?: string | null;
    expand?: EvidenceSelection;
  },
  chunkIndex = 0,
) {
  if (hit.url) return hit.url;
  const chunk = hit.expand?.chunk_ids?.[chunkIndex];
  const block = hit.block_id ?? (chunk?.startsWith('block:') ? chunk.slice(6) : undefined);
  return (
    'https://www.notion.so/' +
    hit.page_id.replaceAll('-', '') +
    (block ? '#' + block.replaceAll('-', '') : '')
  );
}

function settings(
  envFile: string | undefined,
  options: Options,
  fallback: 'retrieval' | 'missing-config' = 'missing-config',
  guardProfile?: boolean,
) {
  const { env, envFile: path } = loadCliEnv({
    ...options,
    envFile,
    guardProfile,
    fallback,
  });
  const homeDir = cliHome(options);
  const cwd = options.cwd ?? process.cwd();
  return { env, envFile: path, homeDir, cwd };
}

type Settings = ReturnType<typeof settings>;

function dashboard(store: SqliteStore, provider: OpenAICompatibleEmbeddings) {
  const sources = store.dataSources();
  const stats = store.stats();
  const coverage = new EmbeddingIndex(store, provider).status();
  const jobs = store.jobs.counts();
  const scans = sources
    .map((item) => store.getState('last_content_sync_at:' + item.data_source_id))
    .filter((timestamp) => timestamp !== null);
  return {
    sources,
    pages: stats.sources,
    tiers: store.tierCounts(),
    chunks: coverage.totalChunks,
    embeddings: coverage.embeddedChunks,
    pending_jobs: jobs.queued + jobs.running,
    last_sync: scans.sort().at(-1) ?? null,
  };
}

function dashboardText(data: ReturnType<typeof dashboard>) {
  return [
    `${data.pages} indexed pages · ${data.chunks} chunks · ${data.embeddings} embeddings · ${data.pending_jobs} pending jobs`,
    Object.entries(data.tiers)
      .map(([tier, count]) => `${tier} ${count}`)
      .join(' · '),
    ...data.sources.map((source) => `${source.role}  ${source.data_source_id}`),
    `Last sync  ${data.last_sync ?? 'never'}`,
  ].join('\n');
}

async function readCache<T>(s: Settings, read: (store: SqliteStore) => T | Promise<T>) {
  const config = loadCacheConfig(s.env, s.homeDir);
  const store = new SqliteStore(config.cachePath);
  try {
    store.selectSources(config.dataSourceId, config.extraDataSourceIds);
    return await read(store);
  } finally {
    store.close();
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Diagnostic check failed';
}

async function diagnose(envFile: string | undefined, offline: boolean, options: Options) {
  const errors: string[] = [];
  let s: Settings;
  try {
    s = settings(envFile, options);
  } catch (error) {
    // An unreadable explicit file is itself a diagnostic. Never fall back to a
    // different account or cache when the caller chose this file.
    errors.push(errorMessage(error));
    const cwd = options.cwd ?? process.cwd();
    s = {
      env: {},
      envFile: envFile === undefined ? undefined : resolve(cwd, envFile),
      cwd,
      homeDir: cliHome(options),
    };
  }
  const node = { version: process.versions.node, ok: supportsNodeVersion(process.versions.node) };
  if (!node.ok) errors.push(`Install Node.js ${nodeEngine}.`);
  const path = s.envFile ?? join(s.homeDir, '.notion-agent-memory', '.env');
  let stat;
  try {
    stat = statSync(path, { throwIfNoEntry: false });
  } catch {
    errors.push('Cannot inspect env file permissions at ' + path);
  }
  const env_file = {
    path,
    present: !!stat?.isFile(),
    private: stat && process.platform !== 'win32' ? (stat.mode & 0o077) === 0 : null,
  };
  if (env_file.private === false) errors.push('Restrict env file permissions to 0600.');
  const required = {
    NOTION_TOKEN: Boolean(s.env.NOTION_TOKEN?.trim()),
    NOTION_DATA_SOURCE_ID: Boolean(s.env.NOTION_DATA_SOURCE_ID?.trim()),
  };
  for (const [key, present] of Object.entries(required))
    if (!present) errors.push(`Missing ${key}. Run notion-agent-memory init.`);

  let config: ReturnType<typeof loadConfig> | undefined;
  try {
    config = loadConfig(s.env);
  } catch (error) {
    if (required.NOTION_TOKEN && required.NOTION_DATA_SOURCE_ID) errors.push(errorMessage(error));
  }

  let cache: (ReturnType<SqliteStore['cacheHealth']> & ReturnType<typeof dashboard>) | null = null;
  let providers = null;
  let embeddings = new OpenAICompatibleEmbeddings({});
  try {
    const ai = config?.ai ?? loadAiConfig(s.env);
    embeddings = new OpenAICompatibleEmbeddings(config?.embeddings ?? loadEmbeddingConfig(s.env));
    providers = {
      ...new OpenAICompatibleProvider(ai).capabilities,
      memory: new OpenAICompatibleMemoryModel(ai).configured,
      embedding_model: embeddings.embeddingModel,
      rerank_model: embeddings.rerankModel,
    };
  } catch (error) {
    const message = errorMessage(error);
    if (!errors.includes(message)) errors.push(message);
  }
  if (required.NOTION_DATA_SOURCE_ID) {
    try {
      cache = await readCache(s, (store) => ({
        ...store.cacheHealth(),
        ...dashboard(store, embeddings),
      }));
      if (cache.quick_check !== 'ok') errors.push('SQLite quick_check failed.');
    } catch (error) {
      errors.push('SQLite cache: ' + errorMessage(error));
    }
  }
  const notion = { status: offline ? 'offline' : 'unconfigured' };
  let decision_schema = null;
  if (!offline && config) {
    try {
      decision_schema = await new NotionApiClient({
        ...config,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }).inspectDecisionSchema();
      notion.status = 'reachable';
    } catch (error) {
      notion.status = 'failed';
      errors.push(
        `${errorMessage(error)}. Verify the token and Share -> Connections -> your integration.`,
      );
    }
  }
  const harnesses = detectHarnesses({ homeDir: s.homeDir, cwd: s.cwd });
  return {
    ok: errors.length === 0,
    node,
    env_file,
    required,
    cache,
    providers,
    notion,
    decision_schema,
    harnesses,
    errors,
  };
}

function decisionHistoryText(counts: ReturnType<SqliteStore['cacheHealth']>['decision_history']) {
  if (!counts.checked) return [];
  return [
    `Cached replacements  ${counts.checked} checked · ${counts.incomplete} incomplete · ${counts.conflicting} conflicting`,
    ...(counts.conflicting || counts.incomplete
      ? [
          '  Review effective dates and replacement links in Notion before relying on a new index. Keep the original cache.',
        ]
      : []),
  ];
}

function diagnosisText(result: Awaited<ReturnType<typeof diagnose>>) {
  const { cache, env_file, node, providers } = result;
  return [
    `Health  ${result.ok ? 'OK' : 'needs attention'}`,
    `Node  ${node.version}`,
    `Env file  ${env_file.path} (${env_file.present ? 'present' : 'absent'}${env_file.private === null ? '' : env_file.private ? ', private' : ', permissions too broad'})`,
    ...Object.entries(result.required).map(
      ([key, present]) => `${key}  ${present ? 'present' : 'missing'}`,
    ),
    `Notion  ${result.notion.status}`,
    ...(result.decision_schema ? [decisionSchemaText(result.decision_schema)] : []),
    ...(cache
      ? [
          `SQLite  schema ${cache.schema_version}, quick_check ${cache.quick_check}`,
          ...decisionHistoryText(cache.decision_history),
          dashboardText(cache),
        ]
      : []),
    ...(providers
      ? [
          `Providers  memory ${providers.memory ? 'on' : 'off'} · vision ${providers.vision ? 'on' : 'off'} · ASR ${providers.asr ? 'on' : 'off'} · embeddings ${providers.embedding_model ?? 'off'}`,
        ]
      : []),
    ...result.harnesses.map(
      (h) =>
        `${h.client}  ${h.connected ? 'Connected' : 'Not Connected'}  ${h.path}${h.connected ? '' : '\n  ' + h.command}`,
    ),
    ...result.errors.map((e) => 'Check  ' + e),
  ].join('\n');
}

async function withService<T>(
  s: Settings,
  options: Options,
  work: (
    store: SqliteStore,
    service: KnowledgeService,
    config: ReturnType<typeof loadConfig>,
  ) => Promise<T>,
) {
  const config = loadConfig(s.env);
  const store = new SqliteStore(config.cachePath, {
    mirrorExternalMedia: config.mirrorExternalMedia,
  });
  try {
    const api = new NotionApiClient({
      ...config,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const service = new KnowledgeService(store, api, {
      dataSourceId: config.dataSourceId,
      extraDataSourceIds: config.extraDataSourceIds,
      extraDataSourceRoles: config.extraDataSourceRoles,
      enableWrites: config.enableWrites,
    });
    return await work(store, service, config);
  } finally {
    store.close();
  }
}

export async function runCommand(
  command: Command,
  argv: string[],
  options: Options = {},
): Promise<string> {
  if (command === 'doctor') {
    const { values } = parseArgs({
      args: argv,
      options: {
        ...shared,
        offline: boolFlag,
        decisions: boolFlag,
        scope: stringFlag,
        'show-pages': boolFlag,
      },
    });
    if (values.decisions || values.scope !== undefined || values['show-pages']) {
      if (!values.offline || !values.decisions || !values.scope?.trim())
        throw new Error('Use doctor --offline --decisions --scope <name> [--show-pages].');
      const { env } = loadCliEnv({ ...options, envFile: values['env-file'], fallback: 'cache' });
      const { cachePath, dataSourceId } = loadCacheConfig(env, cliHome(options));
      const result = auditDecisions(cachePath, dataSourceId, values.scope, !!values['show-pages']);
      if (!result.ok) options.onUnhealthy?.();
      return values.json ? JSON.stringify(result) : auditText(result);
    }
    const result = await diagnose(values['env-file'], !!values.offline, options);
    if (!result.ok) options.onUnhealthy?.();
    return values.json ? JSON.stringify(result) : diagnosisText(result);
  }
  if (command === 'status') {
    const { values } = parseArgs({ args: argv, options: shared });
    const s = settings(values['env-file'], options);
    const result = await readCache(s, (store) =>
      dashboard(store, new OpenAICompatibleEmbeddings(loadEmbeddingConfig(s.env))),
    );
    return values.json ? JSON.stringify(result) : dashboardText(result);
  }
  if (command === 'sync') {
    const { values } = parseArgs({
      args: argv,
      options: { ...shared, mode: stringFlag, page: stringFlag },
    });
    const mode = choice('mode', values.mode, modeNames) ?? 'incremental';
    const page = values.page === undefined ? undefined : parseNotionId(values.page);
    const s = settings(values['env-file'], options);
    const result = await withService(s, options, (_, service) =>
      service.sync({ mode, ...(page ? { page_id: page } : {}) }),
    );
    return values.json
      ? JSON.stringify(result)
      : `${result.mode} sync · ${result.pagesScanned} scanned · ${result.pagesUpdated} updated · ${result.pagesArchivedTombstoned} archived · ${result.pagesDeferred} deferred · ${result.durationMs} ms`;
  }
  if (command === 'remember') {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        ...scoped,
        personal: boolFlag,
        title: stringFlag,
        tier: stringFlag,
        status: stringFlag,
        importance: stringFlag,
        'operation-id': stringFlag,
      },
    });
    const text = singleText(positionals, command, 'text');
    const suppliedId = values['operation-id'];
    if (suppliedId !== undefined && !z.uuid().safeParse(suppliedId).success)
      throw new Error('--operation-id must be a UUID.');
    const tier = choice('tier', values.tier, MEMORY_TIERS);
    const status = choice('status', values.status, statusNames);
    const importance = values.importance === undefined ? undefined : Number(values.importance);
    if (
      importance !== undefined &&
      (!values.importance?.trim() ||
        !Number.isFinite(importance) ||
        importance < 0 ||
        importance > 1)
    )
      throw new Error('--importance must be a number from 0 to 1');
    const s = settings(values['env-file'], options);
    // A binding controls reads only. Preserve an explicitly supplied project
    // exactly as recall does. Keep the 2.x request hash for legacy retries.
    const { mode } = readProjectPolicy(s.env);
    const { scope } = projectFlags(values, s.cwd, mode === 'explicit');
    if (scope !== undefined) {
      const selection = selectProject({ mode }, { scope });
      if ('scope_required' in selection) throw new Error(selection.scope_required.message);
    }
    if (s.env.KB_ENABLE_WRITES?.trim() !== 'true')
      throw new Error(
        'Writes are disabled. Set KB_ENABLE_WRITES=true in the selected env file to use remember.',
      );
    const capture: RememberInput = {
      operation_id: suppliedId ?? randomUUID(),
      text,
      ...(values.title === undefined ? {} : { title: values.title }),
      ...(scope === undefined ? {} : { scope }),
      ...(tier ? { memory_tier: tier } : {}),
      ...(status ? { epistemic_status: status } : {}),
      ...(importance === undefined ? {} : { importance }),
    };
    const result = await withService(s, options, (store, service, config) => {
      const lifecycle = new MemoryLifecycle(
        store,
        service,
        new OpenAICompatibleMemoryModel(config.ai),
      );
      return lifecycle.remember(capture);
    }).catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message : 'Memory capture failed';
      throw new Error(message + ' (operation_id: ' + capture.operation_id + ')', { cause });
    });
    return values.json
      ? JSON.stringify(result)
      : `Remembered  https://www.notion.so/${result.page_id.replaceAll('-', '')}\nOperation  ${result.operation_id}`;
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...scoped,
      'guard-profile': boolFlag,
      'as-of': stringFlag,
      decisions: boolFlag,
      personal: boolFlag,
      'all-scopes': boolFlag,
      detail: stringFlag,
      limit: stringFlag,
      'max-tokens': stringFlag,
      history: boolFlag,
      compact: boolFlag,
      grouped: boolFlag,
      'follow-clues': boolFlag,
    },
  });
  const query = singleText(positionals, command, 'query');
  const clues = values['follow-clues'];
  if (values.compact && values.grouped) throw new Error('Choose either --compact or --grouped.');
  const pins = values.grouped ? 'grouped' : values.compact || clues ? 'compact' : undefined;
  const detail =
    choice('detail', values.detail, detailNames) ??
    (clues || values.grouped ? 'auto_budget' : undefined);
  const limit = integer('limit', values.limit, 100);
  const budget = integer('max-tokens', values['max-tokens'], 32768);
  const at = values['as-of'];
  if (values.grouped && detail !== 'auto_budget')
    throw new Error('--grouped needs --detail auto_budget.');
  if (clues && (values.history || at !== undefined || detail !== 'auto_budget'))
    throw new Error('--follow-clues needs --detail auto_budget without --history or --as-of.');
  if (
    at !== undefined &&
    !z.union([z.iso.date(), z.iso.datetime({ offset: true })]).safeParse(at).success
  )
    throw new Error('--as-of needs an ISO date or timestamp with a time zone.');
  const s = settings(values['env-file'], options, 'retrieval', values['guard-profile']);
  const policy = readProjectPolicy(s.env);
  const request = projectRead(
    policy,
    projectFlags(values, s.cwd, !!values.decisions || policy.mode === 'explicit'),
  );
  if ('scope_required' in request)
    return values.json ? JSON.stringify(request) : cliSelection(request);
  const result = await readCache(s, async (store) => {
    const provider = new OpenAICompatibleEmbeddings(loadEmbeddingConfig(s.env));
    const ranking = new MemoryRanking(
      store,
      new HybridSearch(store, provider),
      loadMemoryRankingConfig(s.env),
    );
    try {
      return await ranking.recall({
        query,
        include_history: !!values.history,
        ...(values.decisions ? { decision_context: true } : {}),
        include_compact_scores: !values.json,
        ...request.options,
        ...(at ? { as_of_iso: at } : {}),
        ...(pins ? { pin_sources: pins } : {}),
        ...(clues ? { follow_clues: true } : {}),
        ...(detail ? { detail_level: detail } : {}),
        ...(limit ? { limit } : {}),
        ...(budget ? { max_tokens: budget } : {}),
      });
    } finally {
      ranking.flush();
    }
  });
  if (values.json) return JSON.stringify(result);
  const checks = result.decision_checks?.map(checkText).join('\n') ?? '';
  if (!result.hits.length)
    return (
      checks ||
      (result.omitted_hits
        ? 'No hits fit the token budget.'
        : 'retry_hint' in result && typeof result.retry_hint === 'string'
          ? result.retry_hint
          : 'No matching memories.')
    );
  return (
    (checks ? checks + '\n\n' : '') +
    result.hits
      .map((hit, index) => {
        const score =
          hit.memory_score === undefined ? '' : ' · score ' + hit.memory_score.toFixed(3);
        const grouped = 'grouped_passages' in hit ? hit.grouped_passages : undefined;
        const decision =
          'same_decision_as' in hit && hit.same_decision_as !== undefined
            ? result.hits[hit.same_decision_as]?.decision
            : hit.decision;
        return [
          `${index + 1}. ${'title' in hit ? hit.title : hit.page_id}${score} · ${hit.matched_via ?? 'retrieval'}`,
          ...(decision
            ? [
                'Scope ' +
                  JSON.stringify(decision.scope) +
                  ' · valid [' +
                  decision.valid_from +
                  ', ' +
                  (decision.valid_until ?? 'open') +
                  ') · synced ' +
                  decision.synced_at,
              ]
            : []),
          ...(decision?.within_prior_window
            ? ['The requested time falls within this decision’s window before replacement.']
            : []),
          ...(decision?.edited_after_as_of
            ? ['Current wording cannot prove historical wording.']
            : []),
          hit.excerpt,
          citationUrl(hit),
          ...(grouped ?? hit.supporting_passages ?? []).flatMap((p, i) => [
            ...((clues || grouped) && p.matched_via ? [p.matched_via] : []),
            p.excerpt,
            'page_id' in p ? citationUrl(p) : citationUrl(hit, i + 1),
            ...(p.warnings ?? []),
          ]),
          ...('additional_citations' in hit ? hit.additional_citations.map((c) => c.url) : []),
          ...(hit.warnings ?? []),
        ].join('\n');
      })
      .join('\n\n')
  );
}
