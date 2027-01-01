import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadCacheConfig } from '../cache-config.js';
import { cliSelection, readProjectPolicy, selectProject } from '../project-policy.js';
import { unchecked } from '../storage/offline-snapshot.js';
import { readCitations } from './citation-input.js';
import { cliHome, loadCliEnv, type CliEnvOptions } from './env.js';
import { projectFlags } from './scope.js';
import { verifyCitations } from './verify-citations.js';

export async function runVerify(
  args: string[],
  options: CliEnvOptions = {},
  input: AsyncIterable<Uint8Array> = process.stdin,
) {
  const str = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      'env-file': str,
      'guard-profile': flag,
      scope: str,
      personal: flag,
      'as-of': str,
      json: flag,
    },
  });
  const names = tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : []));
  if (new Set(names).size !== names.length) throw new Error('Supply each verify option once.');
  const raw = values['as-of'];
  if (
    raw !== undefined &&
    !z.union([z.iso.date(), z.iso.datetime({ offset: true })]).safeParse(raw).success
  )
    throw new Error('--as-of needs an ISO date or timestamp with a time zone.');
  const { env } = loadCliEnv({
    ...options,
    envFile: values['env-file'],
    guardProfile: values['guard-profile'],
    fallback: 'retrieval',
  });
  const choice = selectProject(
    { ...readProjectPolicy(env), mode: 'explicit' },
    projectFlags(values, options.cwd ?? process.cwd(), true),
  );
  if ('scope_required' in choice) {
    const advice = cliSelection(choice);
    return {
      ok: false,
      output: values.json
        ? JSON.stringify({ ...unchecked('scope_required', advice), ...choice })
        : advice,
    };
  }
  if (choice.kind !== 'one') throw new Error('Select one exact project.');
  const cache = loadCacheConfig(env, cliHome(options));
  const citations =
    input === process.stdin && process.stdin.isTTY ? undefined : await readCitations(input);
  const report = citations
    ? verifyCitations(cache, citations, choice.scope, raw ? new Date(raw).toISOString() : undefined)
    : unchecked(
        'invalid_input',
        'Pipe in 1 to 16 versioned citations as UTF-8 JSON (128 KiB maximum).',
      );
  const output = values.json
    ? JSON.stringify(report)
    : [
        report.status,
        ...('as_of_iso' in report ? ['Effective at ' + report.as_of_iso] : []),
        ...('oldest_sync_at' in report ? ['Oldest selected sync ' + report.oldest_sync_at] : []),
        ...report.items.map(
          (item) =>
            '#' +
            item.index +
            ' ' +
            item.status +
            ('edited_after_as_of' in item ? ' (another block changed later)' : ''),
        ),
        report.advice,
      ].join('\n');
  return { ok: report.ok, output };
}
