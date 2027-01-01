import { randomUUID } from 'node:crypto';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Toolset } from '../config.js';
import {
  EPISTEMIC_STATUSES,
  MEMORY_TIERS,
  MODALITIES,
  NOTION_ID_PATTERN,
} from '../domain/types.js';
import { externalEmbedUrl } from '../service/media-ingestion.js';
import { mentionOptions } from '../service/find-mentions.js';
import { aroundOptions } from '../service/read-around.js';
import { linkOptions } from '../service/read-links.js';
import { quoteGroups } from '../service/quote-batch.js';
import { validQuote } from '../service/evidence.js';

const id = z.string().regex(NOTION_ID_PATTERN);
const operationId = z.uuid().describe('Reuse the same UUID and arguments for a retry.');
export const optionalOperationId = operationId
  .exactOptional()
  .describe(
    'Omit for a new operation. To retry, supply the receipt UUID and the original arguments.',
  );

export async function runMcpMutation<T extends { operation_id?: string }, R>(
  input: T,
  dispatch: (args: T & { operation_id: string }) => R,
) {
  const operation_id = input.operation_id ?? randomUUID();
  try {
    return await dispatch({ ...input, operation_id });
  } catch (error) {
    if (input.operation_id !== undefined) throw error;
    // The service may already have dispatched the write. Keep its retry key visible.
    const message = error instanceof Error ? error.message : 'Mutation failed';
    throw new Error(message + ' (operation_id: ' + operation_id + ')', { cause: error });
  }
}

const instant = z.iso.datetime({ offset: true });
const weight = z.number().min(0).max(1);
const scope = z.string().exactOptional();
const decisionContext = z
  .boolean()
  .exactOptional()
  .describe(
    'Withhold disputed replacements, explain what to confirm and return validity and version context. Use for decisions that affect a task.',
  );
const tier = z.enum(MEMORY_TIERS);
const modality = z.enum(MODALITIES);
const maxTokens = z.number().int().min(1).max(32_768).exactOptional();
const contextQuery = z.string().trim().min(1).max(2048).exactOptional();

export const bootstrapInput = z.strictObject({
  scope,
  decision_context: decisionContext,
  as_of_iso: instant.exactOptional(),
  max_tokens: maxTokens,
  context_query: contextQuery,
  include_global_core: z.boolean().exactOptional(),
  sync_if_stale: z.boolean().exactOptional(),
});

export const recallInput = z
  .strictObject({
    query: z.string().trim().min(1),
    scope: scope.describe(
      'Use the exact selected project here, not in the search terms. Empty string selects personal memory.',
    ),
    all_scopes: z
      .boolean()
      .exactOptional()
      .describe(
        'Only for a user-requested cross-project comparison. Omit scope. Compare project labels separately.',
      ),
    decision_context: decisionContext,
    tiers: z.array(tier).min(1).exactOptional(),
    modality: modality.exactOptional(),
    limit: z.number().int().min(1).max(100).exactOptional(),
    as_of_iso: instant.exactOptional(),
    include_superseded: z.boolean().exactOptional(),
    include_source_time: z
      .boolean()
      .exactOptional()
      .describe(
        'Include the explicit Notion Occurred At start on each primary hit when available. Same-page supporting passages share this page date.',
      ),
    pin_sources: z
      .union([z.boolean(), z.enum(['compact', 'grouped'])])
      .exactOptional()
      .describe(
        'Use true for versioned expand arguments. "compact" keeps them in a brief view even without a budget. "grouped" requires detail_level "auto_budget" and can add nearby text for current queries. Same-page grouped_passages share the main hit’s page, trust tier, date and expand object. Its chunk_ids list the main hit first, then grouped_passages in order.',
      ),
    follow_clues: z
      .boolean()
      .exactOptional()
      .describe(
        'Use spare budget to look for related passages in the local index. Off by default. Requires pin_sources "compact" or "grouped" and detail_level "auto_budget" without history, as_of_iso or modality. Check related passages before relying on them. In grouped results same_decision_as points to an earlier hits index (zero-based). Reuse only its decision window. Keep each hit’s own expand.',
      ),
    include_history: z.boolean().exactOptional(),
    reinforce: z.boolean().exactOptional(),
    context_query: contextQuery,
    detail_level: z.enum(['l0', 'l1', 'l2', 'auto_budget']).exactOptional(),
    max_tokens: maxTokens,
  })
  .refine(
    (input) => input.pin_sources !== 'grouped' || input.detail_level === 'auto_budget',
    'pin_sources "grouped" requires detail_level "auto_budget".',
  );

const offset = z.number().int().min(0).max(2_147_483_647).exactOptional();
const expandInput = z
  .strictObject({
    page_id: id.exactOptional(),
    page_text: z
      .enum(['plain', 'annotated', 'auto'])
      .exactOptional()
      .describe(
        'Copy from hit.expand only. If absent, omit it. Changing the view invalidates the pin. Auto selects the original view when possible and otherwise keeps body_markdown. Use body_text for plain or body_annotated for original paragraphs followed by rendered notes. Quote a single original paragraph. Use a block selector for a note.',
      ),
    chunk_ids: z
      .array(z.string().min(1).max(512))
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length, 'Use distinct chunk IDs')
      .exactOptional(),
    scope,
    decision_context: decisionContext,
    as_of_iso: instant.exactOptional(),
    include_history: z.boolean().exactOptional(),
    tiers: z.array(tier).min(1).exactOptional(),
    expected_version: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .exactOptional()
      .describe('Copy the pinned version from recall or source_version from the previous window.'),
    find_mentions: mentionOptions
      .exactOptional()
      .describe(
        'Use alone to look up an exact name or phrase from a pinned paragraph across the same scope, data source and trust tier. Prioritizes a nearby repeat and a match on a different page when they fit. Add context_query to rank namesakes by the question or anchor_quote to use verified wording. skip_chunk_ids excludes other already displayed blocks. source_version belongs to the input. Check each match with its own expand. An empty result is inconclusive.',
      ),
    read_links: linkOptions
      .exactOptional()
      .describe(
        'Use alone. For ordinary notes pass only sources and question. Ordinary search already follows leads across pages. Omit search_dialogues. Copy up to ten complete block: selectors from recall with identical filters. Keep the same as_of_iso instant on all or omit it on all. Exclude page_id and include_history:true. Never remove a filter to fit. If edited_after_as_of is true the wording may have changed since that time. Include clipped blocks in restore_chunk_ids and omit other displayed blocks with skip_chunk_ids. With share_page_metadata set to true, a passage can inherit page_id and all other metadata through same_page_as, the zero-based index of an earlier full passage in passages. Each passage keeps its own expand unless group_page_pins is true and the passage has chunk_index. Then reuse the complete earlier expand and the ID at that zero-based index. The full row uses index 0. Optional overviews can yield one partial excerpt alongside passages. Check its start and end (zero-based Unicode code points, end excluded) and use its own expand to verify in context. A shared term does not prove identity.',
      ),
    read_around: aroundOptions
      .exactOptional()
      .describe(
        'Use alone with a pinned native paragraph selector in expand. Keep as_of_iso on dated pins. Read four positions per side in chunks. To complete clipped previews, list selected IDs in restore_chunk_ids. To also check matching notes within the project, add trace with find and context_query. Add an optional anchor_quote inside trace to rank by visible text. To take the phrase from a different selected block, also pass trace.from_chunk_id with its exact anchor_quote. This keeps the original neighbor offsets. Use skip_chunk_ids alongside expand to omit other already displayed blocks. Read restored and mentions separately. With both directions, secondary can hold another page’s block selector with chunk_ids and matching filters. Its offsets are relative to its own first block. Alternatively use find alone to match up to 32 positions per side. Each returned passage has its own expand.',
      ),
    verify_quotes: quoteGroups
      .exactOptional()
      .describe(
        'Use alone. Verify up to 16 exact quotes across versioned chunk selectors. Each group has expand and quotes. Each quote has chunk_id, quote and optional text_offset. Results follow request order.',
      ),
    verify_quote: z
      .string()
      .min(1)
      .max(4096)
      .refine(validQuote)
      .exactOptional()
      .describe('Exact original text to locate within this page body or single chunk window.'),
    include_visual_base64: z.boolean().exactOptional(),
    offset,
    text_offset: offset,
    limit: z.number().int().min(1).max(16).exactOptional(),
  })
  .refine(
    (input) =>
      input.verify_quotes === undefined &&
      input.read_around === undefined &&
      input.read_links === undefined &&
      input.find_mentions === undefined
        ? input.page_id !== undefined || input.chunk_ids !== undefined
        : Object.keys(input).length === 1,
    'Provide a page ID or one or more chunk IDs, or use verify_quotes, read_around, read_links or find_mentions alone',
  )
  .refine(
    (input) =>
      input.page_text === undefined ||
      (input.page_id !== undefined && input.chunk_ids === undefined),
    'Use page_text only with a page ID and no chunk IDs.',
  )
  .refine(
    (input) =>
      input.verify_quote === undefined ||
      !input.chunk_ids ||
      (input.chunk_ids.length === 1 && !input.offset),
    'For a quote select one page or a single chunk. Use text_offset to choose a text window.',
  );

const armInput = z
  .strictObject({
    operation_id: optionalOperationId,
    page_id: id.exactOptional(),
    scope,
    trigger_kind: z.enum(['semantic_context', 'time_window']),
    condition_text: z.string().trim().min(1).max(2048).exactOptional(),
    trigger_after_iso: instant.exactOptional(),
    action_payload: z
      .json()
      .refine(
        (value) => Buffer.byteLength(JSON.stringify(value)) <= 4096,
        'The reminder payload must fit in 4096 UTF-8 bytes',
      ),
    similarity_threshold: weight.exactOptional(),
    max_fires: z.number().int().min(0).max(1_000_000).exactOptional(),
  })
  .refine(
    (input) =>
      input.trigger_kind === 'semantic_context'
        ? input.condition_text !== undefined
        : input.trigger_after_iso !== undefined,
    'A context trigger needs condition_text and a time trigger needs trigger_after_iso',
  );

const observation = {
  operation_id: optionalOperationId,
  text: z
    .string()
    .min(1)
    .refine((text) => !!text.trim(), 'Provide nonempty observation text'),
  title: z.string().trim().min(1).exactOptional(),
  scope,
  memory_tier: tier.exactOptional(),
  epistemic_status: z.enum(EPISTEMIC_STATUSES).exclude(['superseded', 'archived']).exactOptional(),
  importance: weight.exactOptional(),
  confidence: weight.exactOptional(),
  occurred_at: instant.exactOptional(),
  valid_from: instant.exactOptional(),
  asset_id: z.string().min(1).exactOptional(),
  media_url: z
    .url({ protocol: /^https$/ })
    .refine(
      (url) => URL.canParse(url) && !!externalEmbedUrl(url),
      'Provide a persistent HTTPS media URL without credentials',
    )
    .exactOptional(),
  modality: modality.exactOptional(),
  caption: z.string().exactOptional(),
};

function validMedia(input: {
  asset_id?: string;
  media_url?: string;
  modality?: string;
  caption?: string;
}) {
  return input.media_url !== undefined
    ? input.asset_id === undefined
    : input.modality === undefined && input.caption === undefined;
}
const mediaMessage =
  'Provide either media_url with optional modality and caption or an existing asset_id';

const mcpRememberInput = z
  .strictObject({
    ...observation,
    auto_reconcile: z.boolean().exactOptional(),
    resolution: z.enum(['create', 'merge', 'supersede']).exactOptional(),
    target_page_id: id.exactOptional(),
  })
  .refine(validMedia, mediaMessage)
  .refine(
    (input) =>
      (input.resolution === 'merge' || input.resolution === 'supersede') ===
        (input.target_page_id !== undefined) && !(input.resolution && input.auto_reconcile),
    'Merge and supersede require target_page_id. Choose caller-directed resolution or auto_reconcile.',
  );

// HTTP callers must supply their own retry key, including on the first delivery.
export const rememberInput = mcpRememberInput.safeExtend({ operation_id: operationId });

const supersedeInput = z
  .strictObject({ ...observation, old_page_id: id })
  .refine(validMedia, mediaMessage);
const consolidateInput = z
  .strictObject({
    scope,
    since_iso: instant.exactOptional(),
    dry_run: z.boolean().exactOptional(),
    operation_id: operationId.exactOptional(),
  })
  .refine(
    (input) => input.dry_run !== false || !!input.operation_id,
    'Commit requires a stable operation_id',
  );

export interface MemoryTools {
  bootstrap(input: z.infer<typeof bootstrapInput>): unknown;
  recall(input: z.infer<typeof recallInput>): unknown;
  remember(input: z.infer<typeof rememberInput>): unknown;
  supersede(input: z.infer<typeof supersedeInput> & { operation_id: string }): unknown;
  consolidateMemories(input: z.infer<typeof consolidateInput>): unknown;
  expand(input: z.infer<typeof expandInput>): CallToolResult | Promise<CallToolResult>;
  armTrigger(input: z.infer<typeof armInput> & { operation_id: string }): unknown;
}

export function registerMemoryTools(
  server: McpServer,
  memory: MemoryTools,
  writes: boolean,
  toolset: Toolset = 'full',
  explicit = false,
) {
  const response = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  });
  server.registerTool(
    'memory_bootstrap',
    {
      description:
        (explicit
          ? 'Use the selected scope or client binding. With scope_required, ask the user. '
          : '') +
        'Load core and recent memories with a default 2000-byte content budget. Use include_global_core to layer user preferences over a project, sync_if_stale to refresh stale data, and context_query to check and consume applicable reminders.',
      inputSchema: bootstrapInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await memory.bootstrap(input)),
  );
  server.registerTool(
    'memory_recall',
    {
      description:
        (explicit
          ? 'Check project decisions first. A draft can rely on a withdrawn choice. Use the client binding or exact selected scope. Ask if neither is available. Pass the business time in as_of_iso. Search with short topic terms and translations together. Check decision_checks even with no hits. Ask about missing evidence or disputed choices. within_prior_window means the requested time precedes the switch despite the superseded label. For verbatim evidence try detail_level "l2" with pin_sources "compact". Exclude generated labels from quotes. '
          : '') +
        'Recall valid memories with citations. L0 gives headers, L1 (default) overviews with possible supporting_passages, L2 full detail, auto_budget mixed levels within max_tokens. Use pin_sources for reusable expand arguments. Request history to inspect lineage. Current context_query checks reminders. Reinforcement updates local counters by default.',
      inputSchema: recallInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await memory.recall(input)),
  );
  server.registerTool(
    'memory_expand',
    {
      description:
        (explicit
          ? 'Keep selectors in one project. Pause disputed changes. If the applicable L2 text already supports the claim, cite it directly. '
          : '') +
        'Use when recall lacks needed text. Copy hit.expand unchanged. A page_id pin belongs at the top level. Never mix page and block pins. Preserve expected_version and filters when paging. Only use read_around for pinned paragraphs. To follow clues across ordinary notes, use read_links with just sources (block pins with chunk_ids) and question. Omit search_dialogues. To trace a specific name across pages, use find_mentions alone. For one or more pinned block quotes, use verify_quotes alone with the original selectors. Check each quote_checks entry against its returned chunk. A stale selector fails the whole call. A match alone cannot establish a claim. include_visual_base64 can return vault images or video frames as native MCP image blocks.',
      inputSchema: expandInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => memory.expand(input),
  );
  if (toolset === 'full')
    server.registerTool(
      'memory_consolidate',
      {
        description: writes
          ? 'Preview episodic evidence and proposed semantic or procedural memories. To commit, send dry_run=false and an operation UUID.'
          : 'Preview episodic evidence and proposed memories in read-only mode.',
        inputSchema: consolidateInput,
        annotations: writes ? { destructiveHint: false } : { readOnlyHint: true },
      },
      async (input) => {
        if (!writes && input.dry_run === false) throw new Error('Memory writes are disabled');
        return response(await memory.consolidateMemories(input));
      },
    );
  if (!writes || toolset === 'minimal') return;
  server.registerTool(
    'memory_arm_trigger',
    {
      description:
        'Create a visible reminder for a future time or matching context. max_fires defaults to one. Zero permits recurring alerts. Matching recall or bootstrap returns the payload to the caller.',
      inputSchema: armInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.armTrigger(args))),
  );
  server.registerTool(
    'memory_remember',
    {
      description:
        'Record an observation. Supply an explicit resolution and target for a merge or supersession; auto_reconcile requests a model decision.',
      inputSchema: mcpRememberInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.remember(args))),
  );
  server.registerTool(
    'memory_supersede',
    {
      description:
        'Replace an outdated memory with new evidence and retain its history and source link.',
      inputSchema: supersedeInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async (input) => response(await runMcpMutation(input, (args) => memory.supersede(args))),
  );
}
