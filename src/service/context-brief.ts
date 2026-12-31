import { checkText, type DecisionCheck } from '../storage/decision-window.js';
import type { BootstrapEntry, MemoryRanking, RecallInput } from '../search/memory-ranking.js';
import { recallQuery } from '../storage/recall-query.js';
import { createFocusLocator } from '../storage/segmenter.js';
import type { TrustTier } from '../security/memory-trust.js';
import type { ProspectiveMemory, TriggeredAlert } from './prospective-memory.js';

export interface ContextBriefInput {
  exact_scope?: boolean;
  decision_context?: boolean;
  scope?: string;
  query?: string;
  context_query?: string;
  max_tokens?: number;
  include_global_core?: boolean;
  as_of_iso?: string;
  reinforce?: boolean;
  /** Used by the profile resource to return only user preferences and profile facts. */
  core_only?: boolean;
}

type BootstrapResult = Pick<
  ReturnType<MemoryRanking['bootstrapEntries']>,
  'entries' | 'omitted_core' | 'warnings' | 'triggered_prospective_memories'
>;
export interface ContextBriefSource {
  bootstrapEntries(
    ...args: Parameters<MemoryRanking['bootstrapEntries']>
  ): BootstrapResult | Promise<BootstrapResult>;
  recall(input: RecallInput): ContextResponse | Promise<ContextResponse>;
  selectContext?: MemoryRanking['selectContext'];
  reinforce?: MemoryRanking['reinforce'];
  prepareAlerts?: ProspectiveMemory['prepare'];
  warnings?: readonly string[];
}

type ContextResponse = { hits: ContextRecallHit[]; decision_checks?: DecisionCheck[] };
interface ContextCitation {
  page_id: string;
  chunk_id: string;
  block_id: string | null;
  url: string;
}
interface ContextPassage {
  page_id: string;
  chunk_id: string;
  block_id?: string | null;
  url?: string;
  excerpt: string;
  trust_tier: TrustTier;
  warnings: string[];
}
export interface ContextRecallHit extends ContextPassage {
  additional_citations?: ContextCitation[];
  supporting_passages?: readonly ContextPassage[];
  memory_score?: number;
  page_match?: { chunk_id: string; lexical_score: number };
  relevance?: number;
  matched_via?: string;
  graph_activation?: number;
  retrieval?: { mode: string; lexical_score: number | null; rerank_score: number | null } | null;
}
interface RecalledPassage {
  page_id: string;
  summary: string;
  trust_tier: TrustTier;
  citations: ContextCitation[];
  warnings?: string[];
}

interface RecalledEntry extends RecalledPassage {
  supporting_passages?: RecalledPassage[];
}

export interface ContextBrief {
  scope: string;
  global_core: BootstrapEntry[];
  project_core: BootstrapEntry[];
  recent_context: BootstrapEntry[];
  recalled_hits: RecalledEntry[];
  triggered_prospective_memories: TriggeredAlert[];
  warnings: string[];
  stats: {
    tokens_used: number;
    max_tokens: number;
    included_core: number;
    omitted_core: number;
    included_other: number;
    recalled_count: number;
  };
}

export type CompileContext = (input: ContextBriefInput) => ContextBrief | Promise<ContextBrief>;
const title = '# User & Project Memory Context';
const reminderHeading = '## Active Reminders';
const globalScope = (scope: string) => scope === '' || scope === 'global';
const oneLine = (value: string) => value.replace(/\s+/gu, ' ').trim();

export function contextReminderBudget(maxTokens: number): number {
  return Math.max(0, maxTokens - Buffer.byteLength(title + '\n\n' + reminderHeading + '\n'));
}

type Locate = ReturnType<typeof createFocusLocator>;

// A long L1 excerpt may already be centered on a match. A second prefix cut can
// still discard that match. Keep the badge and original block anchor intact.
function fitPassage(body: string, budget: number, locate: Locate, blockId?: string | null) {
  const badge = /^\[[^\]]{1,100}\] /u.exec(body)?.[0] ?? '';
  // A page overview has several "- sample #block" pairs. Never move a sample's
  // anchor to a different passage. A shortened overview cites the page alone.
  if (!blockId) {
    body = body.replace(/ #[a-f0-9-]{36}(?= - |$)/giu, '');
    if (Buffer.byteLength(body) <= budget) return body;
  }
  const anchor = blockId && body.endsWith(' #' + blockId) ? ' #' + blockId : '';
  const content = body.slice(badge.length, body.length - anchor.length);
  let left = budget - Buffer.byteLength(badge + anchor + '……');
  if (left < 1 || !content) return;
  const offset = Math.max(0, locate(content, left));
  // Keep XML escapes and inline page-sample citations atomic, even at the left cut.
  const parts = [...content.matchAll(/&(?:amp|lt|gt|quot|apos);|#[a-f0-9-]{36}|./giu)];
  const at = parts.findLastIndex((part) => part.index <= offset);
  let first = at,
    end = at;
  const reserve = left * 0.75;
  while (first > 0 && left - Buffer.byteLength(parts[first - 1]![0]) >= reserve)
    left -= Buffer.byteLength(parts[--first]![0]);
  while (end < parts.length && Buffer.byteLength(parts[end]![0]) <= left)
    left -= Buffer.byteLength(parts[end++]![0]);
  if (end === at) return;
  while (first > 0 && Buffer.byteLength(parts[first - 1]![0]) <= left)
    left -= Buffer.byteLength(parts[--first]![0]);
  const text = content.slice(parts[first]!.index, parts[end]?.index);
  return badge + (first ? '…' : '') + text + (end < parts.length ? '…' : '') + anchor;
}

/** Keep the provenance tag, escaped XML entities and Unicode scalars whole at a byte boundary. */
function fitSummary(
  value: string,
  capacity: number,
  share: number,
  locate?: Locate,
  blockId?: string | null,
): string | undefined {
  if (capacity <= 0) return;
  const bytes = Buffer.byteLength(value);
  if (bytes <= Math.min(capacity, share)) return value;
  const envelope =
    /^(<untrusted_external_memory source="[^"]*">)([\s\S]*)(<\/untrusted_external_memory>)$/u.exec(
      value,
    );
  const open = envelope?.[1] ?? '',
    close = envelope?.[3] ?? '';
  // Give protected core entries the same excerpt allowance as plain entries.
  const overhead = Buffer.byteLength(open + close);
  const budget = Math.min(capacity, locate ? Math.max(share, overhead + 128) : share + overhead);
  if (bytes <= budget) return value;
  const body = envelope?.[2] ?? value;
  if (locate) {
    const passage = fitPassage(body, budget - overhead, locate, blockId);
    return passage === undefined ? undefined : open + passage + close;
  }
  let remaining = budget - Buffer.byteLength(open + close + '…');
  let end = 0;
  for (const point of body) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    end += point.length;
  }
  let prefix = body.slice(0, end);
  if (envelope) prefix = prefix.replace(/&[^;]*$/u, '');
  if (prefix) return open + prefix + '…' + close;
}

/** Reserve complete headings, anchors and reminder payloads; only memory excerpts may be shortened. */
function layout(brief: ContextBrief, rankedCore?: BootstrapEntry[], locate?: Locate) {
  const budget = brief.stats.max_tokens;
  const heading = Buffer.byteLength(title) <= budget ? title : '';
  let remaining = budget - Buffer.byteLength(heading);
  const names = {
    global_core: '## User Core Profile',
    project_core: '## Project Core (' + oneLine(brief.scope) + ')',
    triggered_prospective_memories: reminderHeading,
    recalled_hits: '## Relevant Decisions & Procedures',
    recent_context: '## Recent Working Context',
    warnings: '## Warnings',
  };
  type Section = keyof typeof names;
  const sections = new Map<Section, string[]>();
  const overhead = (section: Section, prefix: string) =>
    Buffer.byteLength(prefix) + (sections.has(section) ? 1 : 3 + Buffer.byteLength(names[section]));
  function add(
    section: Section,
    prefix: string,
    body: string,
    share = Infinity,
    mode?: 'whole' | ContextCitation,
  ) {
    if (!heading) return;
    const lines = sections.get(section);
    const cost = overhead(section, prefix);
    const capacity = remaining - cost;
    if (mode === 'whole' && Buffer.byteLength(body) > capacity) return;
    const fitted =
      mode === 'whole'
        ? body
        : fitSummary(
            body,
            capacity,
            share,
            section === 'recalled_hits' ? locate : undefined,
            mode?.block_id,
          );
    if (fitted === undefined) return;
    const line = prefix + fitted;
    if (lines) lines.push(line);
    else sections.set(section, [line]);
    remaining -= cost + Buffer.byteLength(fitted);
    return fitted;
  }
  const selected: ContextBrief = {
    ...brief,
    global_core: [],
    project_core: [],
    recalled_hits: [],
    recent_context: [],
    triggered_prospective_memories: [],
    warnings: [...brief.warnings],
    stats: { ...brief.stats },
  };
  const anchor = (id: string) => '- [' + id + '] ';
  for (const alert of brief.triggered_prospective_memories) {
    if (
      add(
        'triggered_prospective_memories',
        anchor(alert.page_id),
        JSON.stringify(alert.action_payload),
        Infinity,
        'whole',
      ) !== undefined
    )
      selected.triggered_prospective_memories.push(alert);
  }
  for (const warning of brief.warnings) {
    if (add('warnings', '- ', oneLine(warning), Infinity, 'whole') !== undefined) continue;
    if (warning.startsWith('Pause this change.') || warning.startsWith('Confirm the replacement')) {
      if (
        add('warnings', '- ', 'Pause. Confirm disputed dates or links.', Infinity, 'whole') ===
        undefined
      ) {
        // Never make a truncated caution look like permission to proceed.
        if (!brief.triggered_prospective_memories.length)
          throw new Error(
            'Context budget too small to show a disputed decision. Increase max_tokens.',
          );
        remaining = 0;
      }
      break;
    }
  }

  const cores = rankedCore ?? [...brief.global_core, ...brief.project_core];
  // Leave some room for a task-specific match when both profile and search have long excerpts.
  const recallReserve = rankedCore && brief.recalled_hits.length ? Math.floor(remaining / 3) : 0;
  for (const [i, entry] of cores.entries()) {
    const section = globalScope(entry.scope) ? 'global_core' : 'project_core';
    const prefix = anchor(entry.page_id);
    const share = rankedCore
      ? Math.max(
          4,
          Math.floor((remaining - recallReserve) / (cores.length - i)) - overhead(section, prefix),
        )
      : Infinity;
    const summary = add(section, prefix, entry.summary, share);
    if (summary !== undefined) selected[section].push({ ...entry, summary });
  }
  // Divide the remaining Markdown budget across ranked pages before adding
  // supporting evidence. Formatting an already compiled brief is lossless.
  const extra: { parent: RecalledEntry; passage: RecalledPassage }[] = [];
  for (const [i, hit] of brief.recalled_hits.entries()) {
    const { supporting_passages, ...primary } = hit;
    const prefix = anchor(hit.page_id);
    const share = locate
      ? Math.floor(remaining / (brief.recalled_hits.length - i)) - overhead('recalled_hits', prefix)
      : Infinity;
    const summary = add('recalled_hits', prefix, oneLine(hit.summary), share, hit.citations[0]);
    if (summary === undefined) continue;
    const parent = { ...primary, summary };
    selected.recalled_hits.push(parent);
    for (const passage of supporting_passages ?? []) extra.push({ parent, passage });
  }
  for (const { parent, passage } of extra) {
    // Charge new warnings and their section heading only if the supplement fits.
    const warnings = [...new Set(passage.warnings)].filter((w) => !selected.warnings.includes(w));
    const labels = warnings.map(oneLine).join('\n- ');
    const reserve = warnings.length ? overhead('warnings', '- ') + Buffer.byteLength(labels) : 0;
    remaining -= reserve;
    const summary = add(
      'recalled_hits',
      anchor(passage.page_id),
      oneLine(passage.summary),
      Infinity,
      passage.citations[0],
    );
    remaining += reserve;
    if (summary === undefined) continue;
    if (warnings.length) {
      add('warnings', '- ', labels, Infinity, 'whole');
      selected.warnings.push(...warnings);
    }
    (parent.supporting_passages ??= []).push({ ...passage, summary });
  }
  const recalledPages = new Set(selected.recalled_hits.map((hit) => hit.page_id));
  for (const entry of brief.recent_context) {
    if (recalledPages.has(entry.page_id)) continue;
    const global =
      !globalScope(brief.scope) && globalScope(entry.scope) ? '(global procedure) ' : '';
    const summary = add('recent_context', anchor(entry.page_id) + global, entry.summary);
    if (summary !== undefined) selected.recent_context.push({ ...entry, summary });
  }
  const { stats } = selected;
  stats.tokens_used = budget - remaining;
  stats.included_core = selected.global_core.length + selected.project_core.length;
  stats.omitted_core += cores.length - stats.included_core;
  stats.included_other = selected.recent_context.length;
  stats.recalled_count = selected.recalled_hits.length;
  const markdown = [
    heading,
    ...Object.entries(names).flatMap(([key, name]) => {
      const lines = sections.get(key as Section);
      return lines ? [name + '\n' + lines.join('\n')] : [];
    }),
  ].join('\n\n');
  return { brief: selected, markdown };
}

function cite(hit: ContextRecallHit): ContextCitation[] {
  const { page_id, chunk_id } = hit;
  const block_id = hit.block_id ?? null;
  const url =
    hit.url ??
    'https://www.notion.so/' +
      page_id.replaceAll('-', '') +
      (block_id ? '#' + block_id.replaceAll('-', '') : '');
  return [
    { page_id, chunk_id, block_id, url },
    ...(hit.additional_citations ?? []).map(({ page_id, chunk_id, block_id, url }) => ({
      page_id,
      chunk_id,
      block_id,
      url,
    })),
  ];
}

function contextPassage(hit: ContextRecallHit): RecalledPassage {
  return {
    page_id: hit.page_id,
    summary: hit.excerpt,
    trust_tier: hit.trust_tier,
    citations: cite(hit),
  };
}

// The two global aliases share one FTS index, but each recall normalized its
// strongest lexical hit to 1. Rescale only this component, leaving salience
// unchanged. Hybrid ranks, reranker scores and graph paths are not comparable.
function mergeGlobalHits(hits: ContextRecallHit[]) {
  const lexical = hits.every(
    (h) =>
      h.matched_via === 'retrieval' &&
      h.graph_activation === undefined &&
      h.retrieval?.mode === 'lexical' &&
      h.retrieval.rerank_score === null &&
      h.retrieval.lexical_score !== null &&
      h.relevance !== undefined,
  );
  const pageScore = (h: ContextRecallHit) =>
    h.page_match?.lexical_score ?? h.retrieval!.lexical_score!;
  const peak = lexical ? Math.max(0, ...hits.map(pageScore)) : 0;
  const score = (hit: ContextRecallHit) =>
    (hit.memory_score ?? 0) + (peak ? 0.65 * (pageScore(hit) / peak - hit.relevance!) : 0);
  return hits.sort((a, b) => score(b) - score(a) || a.page_id.localeCompare(b.page_id)).slice(0, 5);
}

export async function compileContextBrief(
  source: ContextBriefSource,
  input: ContextBriefInput = {},
): Promise<ContextBrief> {
  const max = input.max_tokens ?? 2000;
  if (!Number.isSafeInteger(max) || max < 1 || max > 32768)
    throw new Error('max_tokens must be from 1 to 32768');
  const scope = input.exact_scope ? (input.scope ?? '') : input.scope || 'global';
  const time = {
    ...(input.as_of_iso === undefined ? {} : { as_of_iso: input.as_of_iso }),
    ...(input.decision_context ? { decision_context: true } : {}),
  };
  const query = input.query?.trim();
  const contextQuery = input.context_query?.trim();
  const queries =
    query && !input.core_only
      ? (!input.exact_scope && globalScope(scope) ? ['', 'global'] : [scope]).map((scope) => ({
          query,
          scope,
          ...time,
          reinforce: false,
          detail_level: 'l1' as const,
          limit: 5,
        }))
      : [];
  const bootstrapInput = {
    ...time,
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    max_tokens: max,
    ...(input.exact_scope ? { exact_scope: true } : {}),
    include_global_core: input.include_global_core ?? !input.exact_scope,
    core_only: input.core_only ?? false,
    ...(contextQuery && !input.core_only && !input.as_of_iso
      ? { context_query: contextQuery }
      : {}),
  };
  // An emitted reminder line is shorter than its JSON receipt. Reserve the Markdown
  // headings before consuming one-shots inside bootstrap's visibility transaction.
  const alertBudget = contextReminderBudget(max);
  const alerts =
    bootstrapInput.context_query && alertBudget > 0 && source.prepareAlerts
      ? Promise.resolve(source.prepareAlerts(bootstrapInput)).then(
          (consume) => () => consume(alertBudget),
        )
      : undefined;
  // SQLite rehydrates candidate chunks and reads their current trust, validity and
  // scope alongside bootstrap selection. Older adapters expose separate reads;
  // request their evidence after asynchronous bootstrap and reminder preparation.
  const { bootstrap, results } =
    queries.length && source.selectContext
      ? await source.selectContext(bootstrapInput, queries, alerts)
      : {
          bootstrap: await source.bootstrapEntries(bootstrapInput, await alerts),
          results: await Promise.all(queries.map((query) => source.recall(query))),
        };
  const accessScopes = new Map<string, string>();
  let hits: ContextRecallHit[] = results.flatMap((result, index) => {
    for (const hit of result.hits) accessScopes.set(hit.page_id, queries[index]!.scope);
    return result.hits;
  });
  if (results.length > 1) hits = mergeGlobalHits(hits);
  const supporting = (h: ContextRecallHit) =>
    (h.supporting_passages ?? []).filter(
      (p) => p.page_id === h.page_id && p.chunk_id !== h.chunk_id,
    );
  const core = bootstrap.entries.filter((e) => e.memory_tier === 'core');
  const compiled = layout(
    {
      scope,
      global_core: [],
      project_core: [],
      recent_context: bootstrap.entries.filter((e) => e.memory_tier !== 'core'),
      recalled_hits: hits.map((h) => ({
        ...contextPassage(h),
        supporting_passages: supporting(h).map((p) => ({
          ...contextPassage(p),
          warnings: p.warnings,
        })),
      })),
      triggered_prospective_memories: bootstrap.triggered_prospective_memories,
      warnings: [
        ...new Set([
          ...(source.warnings ?? []),
          ...bootstrap.warnings,
          ...results.flatMap((r) => r.decision_checks?.map(checkText) ?? []),
          ...hits.flatMap((h) => h.warnings),
        ]),
      ],
      stats: {
        tokens_used: 0,
        max_tokens: max,
        included_core: 0,
        omitted_core: bootstrap.omitted_core,
        included_other: 0,
        recalled_count: 0,
      },
    },
    core,
    query && hits.length ? createFocusLocator(recallQuery(query).terms) : undefined,
  ).brief;
  if (input.reinforce && compiled.recalled_hits.length) {
    source.reinforce?.(
      compiled.recalled_hits.map(({ page_id }) => ({
        page_id,
        scope: accessScopes.get(page_id)!,
      })),
    );
  }
  return compiled;
}

export function formatContextMarkdown(brief: ContextBrief): string {
  return layout(brief).markdown;
}

export function formatContextXml(brief: ContextBrief): string {
  // CDATA preserves the literal provenance envelopes and their existing escaping for XML consumers.
  const xmlChars = (s: string) =>
    s.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');
  const scope = xmlChars(brief.scope)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const markdown = xmlChars(formatContextMarkdown(brief)).replaceAll(']]>', ']]]]><![CDATA[>');
  return (
    '<notion_agent_memory scope="' + scope + '"><![CDATA[' + markdown + ']]></notion_agent_memory>'
  );
}

export function formatClaudeHookJson(brief: ContextBrief | string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: typeof brief === 'string' ? brief : formatContextMarkdown(brief),
    },
  });
}
