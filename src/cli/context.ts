import { z } from 'zod';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCacheConfig } from '../cache-config.js';
import {
  formatClaudeHookJson,
  formatContextMarkdown,
  formatContextXml,
} from '../service/context-brief.js';
import { cliHome, loadCliEnv } from './env.js';
import { cliSelection, projectRead, readProjectPolicy } from '../project-policy.js';
import { projectFlags } from './scope.js';

export interface ContextOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  syncTimeoutMs?: number;
}

const emptyContextNote =
  'No indexed Notion memories yet. Run notion-agent-memory sync to warm the cache.';

export async function runContext(argv: string[], options: ContextOptions = {}): Promise<string> {
  const { values } = parseArgs({
    args: argv,
    options: {
      scope: { type: 'string' },
      personal: { type: 'boolean' },
      'include-global-core': { type: 'boolean' },
      decisions: { type: 'boolean' },
      'as-of': { type: 'string' },
      'auto-scope': { type: 'boolean' },
      cwd: { type: 'string' },
      query: { type: 'string' },
      'context-query': { type: 'string' },
      'max-tokens': { type: 'string', default: '2000' },
      'no-global': { type: 'boolean' },
      'sync-if-stale': { type: 'boolean' },
      format: { type: 'string', default: 'markdown' },
      'guard-profile': { type: 'boolean' },
      'env-file': { type: 'string' },
    },
  });
  const at = values['as-of'];
  if (
    at !== undefined &&
    !z.union([z.iso.date(), z.iso.datetime({ offset: true })]).safeParse(at).success
  )
    throw new Error('--as-of needs an ISO date or timestamp with a time zone.');
  const format = values.format;
  if (!['markdown', 'json', 'xml', 'claude-hook'].includes(format))
    throw new Error('--format must be markdown, json, xml or claude-hook.');
  const maxTokens = Number(values['max-tokens']);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768)
    throw new Error('--max-tokens must be an integer from 1 to 32768.');
  const cwd = resolve(options.cwd ?? process.cwd(), values.cwd ?? '.');
  if (values['include-global-core'] && values['no-global'])
    throw new Error('Choose one global context setting.');
  const { env } = loadCliEnv({
    ...options,
    cwd,
    envFile: values['env-file'],
    guardProfile: values['guard-profile'],
    fallback: 'retrieval',
  });
  const policy = readProjectPolicy(env);
  const request = projectRead(
    policy,
    projectFlags(values, cwd, !!values.decisions || policy.mode === 'explicit'),
  );
  if (!env.NOTION_DATA_SOURCE_ID?.trim() && format === 'claude-hook')
    return formatClaudeHookJson(
      'Notion memory is unconfigured. Run notion-agent-memory init to connect it.',
    );
  const shouldSync = !!values['sync-if-stale'];
  const coldHook = format === 'claude-hook' && (!shouldSync || !env.NOTION_TOKEN?.trim());
  if (coldHook && !existsSync(loadCacheConfig(env, cliHome(options)).cachePath))
    return formatClaudeHookJson(emptyContextNote);
  if ('scope_required' in request) {
    const message = cliSelection(request);
    if (format === 'json') return JSON.stringify(request);
    if (format === 'claude-hook') return formatClaudeHookJson(message);
    if (format === 'xml')
      return (
        '<scope_required>' +
        message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') +
        '</scope_required>'
      );
    return message;
  }
  const config = loadCacheConfig(env, cliHome(options));
  const { compileFromCache } = await import('./context-cache.js');
  const { brief, empty } = await compileFromCache({
    config,
    env,
    shouldSync,
    options,
    input: {
      ...(values.decisions ? { decision_context: true } : {}),
      ...(at ? { as_of_iso: at } : {}),
      ...request.options,
      ...(policy.mode === 'explicit' ? { exact_scope: true } : {}),
      ...(values.query ? { query: values.query } : {}),
      ...(values['context-query'] ? { context_query: values['context-query'] } : {}),
      include_global_core:
        policy.mode === 'explicit' ? !!values['include-global-core'] : !values['no-global'],
      max_tokens: maxTokens,
    },
  });
  switch (format) {
    case 'json':
      return JSON.stringify(brief, null, 2);
    case 'claude-hook':
      return formatClaudeHookJson(empty ? [emptyContextNote, ...brief.warnings].join(' ') : brief);
    case 'xml':
      return formatContextXml(brief);
    default:
      return formatContextMarkdown(brief);
  }
}
