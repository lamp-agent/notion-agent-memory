import { findMentions, mentionRequest, type MentionRequest } from './find-mentions.js';
import { aroundRequest, readAround, type AroundRequest } from './read-around.js';
import { linkRequest, readLinks, type LinkRequest } from './read-links.js';
import { quoteBatch, type QuoteBatch } from './quote-batch.js';
import type { MediaToolOptions } from '../ai/media-tools.js';
import type { AssetVault } from '../assets/vault.js';
import { visualContent } from '../assets/visual-content.js';
import { canonicalHash, normalizeId } from '../domain/types.js';
import { literalPage, renderMemoryMarkdown } from '../notion/markdown-codec.js';
import { isUntrustedPassage, untrustedEnvelope } from '../security/memory-trust.js';
import { checkText } from '../storage/decision-window.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import {
  checkQuote,
  citation,
  editionTimes,
  expansionFor,
  sourceVersion,
  validQuote,
  type EvidenceSelection,
} from './evidence.js';

export interface ExpandInput extends EvidenceSelection {
  expected_version?: string;
  verify_quote?: string;
  include_visual_base64?: boolean;
  offset?: number;
  limit?: number;
  text_offset?: number;
}

// Preserve the existing single-read interface for callers that extend it.
// A batch carries all filters and offsets inside its own selectors and quotes.
type NoWindow = { [K in keyof ExpandInput]?: never };
type ReadMode = 'verify_quotes' | 'read_around' | 'find_mentions' | 'read_links';
type Exclusive<T> = T & { [K in Exclude<ReadMode, keyof T>]?: never };
export type ExpandRequest =
  | Exclusive<ExpandInput>
  | (NoWindow &
      (
        | Exclusive<QuoteBatch>
        | Exclusive<AroundRequest>
        | Exclusive<MentionRequest>
        | Exclusive<LinkRequest>
      ));

function integer(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('Invalid expansion pagination');
  return value;
}

// SQLite substr indexes Unicode code points. Share that unit with page-body cursors.
function textWindow(text: string, offset: number, limit: number) {
  let count = 0,
    skipped = 0,
    result = '';
  for (const char of text) {
    if (count === offset + limit) return { text: result, skipped, next_text_offset: count };
    if (count >= offset) result += char;
    else skipped += char.length;
    count++;
  }
  return { text: result, skipped, next_text_offset: null };
}

export class MemoryExpansion {
  constructor(
    private readonly store: SqliteStore,
    private readonly vault: AssetVault,
    private readonly maxBytes: number,
    private readonly mediaTools: MediaToolOptions = {},
    private readonly now?: () => number,
  ) {}

  private instant() {
    return new Date(this.now?.() ?? Date.now()).toISOString();
  }

  // Ordinary expansion may cross an asynchronous visual read. Batch checks
  // instead use the same selector and renderer synchronously in one snapshot.
  private prepare(
    input: ExpandInput,
    at?: string,
    mode: 'full' | 'selector' | 'supplement' = 'full',
  ) {
    const metadataOnly = mode !== 'full';
    const pageId = input.page_id === undefined ? undefined : normalizeId(input.page_id);
    const ids = input.chunk_ids;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > 16 ||
        ids.some((id) => typeof id !== 'string' || !id.length || id.length > 512) ||
        new Set(ids).size !== ids.length)
    )
      throw new Error('Expected 1 to 16 unique chunk IDs');
    if (
      input.page_text !== undefined &&
      ((input.page_text !== 'plain' &&
        input.page_text !== 'annotated' &&
        input.page_text !== 'auto') ||
        !pageId ||
        ids)
    )
      throw new Error('Use page_text only with a page ID and no chunk IDs');
    if (!pageId && !ids) throw new Error('Supply a page ID or chunk IDs');
    const offset = integer(input.offset ?? 0, 0, 2147483647),
      limit = integer(input.limit ?? 8, 1, 16);
    const textOffset = integer(input.text_offset ?? 0, 0, 2147483647);
    const requested = input.verify_quote;
    if (requested !== undefined) {
      if (!validQuote(requested))
        throw new Error('Expected a nonempty quote of at most 4096 characters');
      if (ids && (ids.length !== 1 || offset !== 0))
        throw new Error('Verify one page or one chunk at a time, using text_offset for long text');
    }
    const textLimit = Math.min(
      16000,
      Math.floor(96000 / (Math.min(ids?.length ?? limit, limit) + (pageId && !ids ? 1 : 0))),
    );
    const filter: MemoryFilter = {
      ...(at === undefined ? {} : { as_of_iso: at }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.as_of_iso === undefined ? {} : { as_of_iso: input.as_of_iso }),
      ...(input.include_history === undefined ? {} : { include_history: input.include_history }),
      ...(input.tiers === undefined ? {} : { tiers: input.tiers }),
    };
    const decisionAt = input.decision_context
      ? new Date(input.as_of_iso ?? at ?? Date.now()).toISOString()
      : undefined;
    const read = () => {
      const page = pageId
        ? this.store.memory.list({ ...filter, page_ids: [pageId] })[0]
        : undefined;
      if (pageId && !page) throw new Error('Requested memory is unavailable in this scope');
      const rows = this.store.retrieval.expansionRows(
        {
          ...(pageId ? { pageId } : {}),
          ...(ids ? { chunkIds: ids } : {}),
          limit: ids?.length ?? limit + 1,
          offset: ids ? 0 : offset,
          textOffset,
          textLimit: metadataOnly ? 0 : textLimit,
        },
        filter,
      );
      if (ids && rows.length !== ids.length)
        throw new Error('Requested chunks are unavailable in this scope');
      // Bind the entire selector, even when a changed chunk is on a later
      // page. Recheck current permissions and editions after visual I/O.
      const pages = pageId ? [pageId] : [...new Set(rows.map((row) => row.page_id))];
      const occurrences = new Map<string, string | undefined>();
      const editions = pages.map(
        (id) => [id, this.store.disclosure.sourceEdition(id, occurrences)] as const,
      );
      const version = sourceVersion(
        pageId ? { ...input, page_id: pageId } : input,
        editions.map(([, edition]) => edition),
      );
      if (input.expected_version !== undefined && input.expected_version !== version)
        throw new Error(
          'Memory or selection changed since citation; recall again before expanding',
        );
      const decisions = decisionAt ? this.store.disclosure.decisionWindow : undefined;
      const decisionsFor =
        decisions && decisionAt
          ? decisions.review(filter, decisionAt, mode === 'supplement' ? undefined : pages)
          : undefined;
      const checks = [...new Set(pages.flatMap((id) => decisionsFor?.get(id) ?? []))];
      if (metadataOnly && decisionsFor) {
        if (checks[0]) throw new Error(checkText(checks[0]));
        // Also withhold disputed pages from cross-page supplemental lookup.
        if (mode === 'supplement') filter.withheld = [...decisionsFor.keys()];
      }
      const window = rows.slice(ids ? offset : 0, (ids ? offset : 0) + limit);
      return {
        version,
        checks,
        ...(decisions && decisionAt
          ? {
              decisions: pages.map((id) => ({
                page_id: id,
                ...decisions.describe(id, decisionAt),
              })),
            }
          : {}),
        editions,
        occurrences: [...occurrences],
        page: page
          ? {
              id: page.page_id,
              title: page.title,
              trust: page.trust_tier,
              scope: page.scope,
              epistemic_status: page.epistemic_status,
              valid_from: page.valid_from,
              valid_until: page.valid_until,
              hash: page.content_hash,
              edited: page.last_edited_time,
              revision: this.store.pageRevision(page.page_id),
              external: this.store.disclosure.untrustedBootstrap(page.page_id),
            }
          : null,
        rows: window.map((row) => ({
          ...row,
          external_page:
            ids && row.block_id === null
              ? this.store.disclosure.untrustedBootstrap(row.page_id)
              : false,
        })),
        more: rows.length > (ids ? offset : 0) + limit,
      };
    };
    const render = (selected: ReturnType<typeof read>) => {
      const occurrences = new Map(selected.occurrences);
      const edition = editionTimes(this.store.disclosure, input.as_of_iso);
      const warnings = new Set<string>();
      const protect = (value: string, external: boolean, source: string) => {
        if (!external) return value;
        const quoted = untrustedEnvelope(value, source);
        for (const flag of quoted.warnings) warnings.add(flag);
        return quoted.text;
      };
      let paragraphChars: number | undefined;
      let representation: 'plain' | 'annotated' | undefined;
      const pageWindow = (id: string, hash: string, edited: string) => {
        const page = this.store.getPage(id);
        if (!page || page.source.content_hash !== hash || page.source.last_edited_time !== edited)
          throw new Error('Memory changed during expansion; retry');
        const markdown = renderMemoryMarkdown(page.blocks);
        if (input.page_text === undefined) return textWindow(markdown, textOffset, textLimit);
        const original = literalPage(page.blocks, markdown);
        // For a pinned preview, defer the choice until the page is
        // actually needed. Never flatten formatted or nested content.
        if (input.page_text === 'auto' && (!original || original.text === markdown))
          return textWindow(markdown, textOffset, textLimit);
        if (!original || (input.page_text !== 'auto' && original.format !== input.page_text))
          throw new Error(
            'Page formatting does not match this view. Recall again for a Markdown or block selection.',
          );
        representation = original.format;
        const window = textWindow(original.text, textOffset, textLimit);
        const { paragraphs } = original;
        if (original.format === 'annotated') {
          // Count only the visible prefix after removing any trust envelope.
          // UTF-16 indices determine the slice. Public offsets use code points.
          const end = Math.max(0, original.paragraphEnd - window.skipped);
          paragraphChars = [...window.text.slice(0, end)].length;
        }
        // Neither block separators nor rendered notes are quote evidence.
        // A visible match must not borrow proof from an undisclosed block.
        if (!requested || (original.format === 'plain' && paragraphs.length === 1)) return window;
        const ranges: [number, number][] = [];
        let i = -window.skipped;
        for (const part of paragraphs) {
          if (i >= window.text.length) break;
          if (i + part.length > 0)
            ranges.push([Math.max(0, i), Math.min(i + part.length, window.text.length)]);
          i += part.length + 2;
        }
        return { ...window, ranges };
      };
      const label = (value: string) => textWindow(value, 0, 256).text;
      let pageBody;
      let quoteCheck: ReturnType<typeof checkQuote> | undefined;
      const locateQuote = (
        window: Parameters<typeof checkQuote>[0],
        url: string,
        pageId: string,
        blockId: string | null,
        native: boolean,
      ) => {
        if (requested === undefined) return;
        quoteCheck = checkQuote(
          window,
          requested,
          textOffset,
          url,
          () => !native || this.store.disclosure.containsQuote(pageId, blockId, requested),
        );
      };
      if (selected.page && !ids) {
        const { id, title, external, hash, edited } = selected.page;
        const url = citation(id),
          window = pageWindow(id, hash, edited);
        locateQuote(window, url, id, null, true);
        pageBody = {
          page_id: id,
          ...edition(id, edited, occurrences.get(id)),
          content_trust_tier: external ? 'external_untrusted' : selected.page.trust,
          epistemic_status: selected.page.epistemic_status,
          valid_from: selected.page.valid_from,
          valid_until: selected.page.valid_until,
          title: protect(label(title), external, url),
          source_scope: protect(label(selected.page.scope), external, url),
          ...(representation === 'plain'
            ? { body_text: protect(window.text, external, url) }
            : representation === 'annotated'
              ? {
                  body_annotated: protect(window.text, external, url),
                  paragraph_chars: paragraphChars,
                }
              : { body_markdown: protect(window.text, external, url) }),
          next_text_offset: window.next_text_offset,
          url,
        };
      }
      // A page or batch version cannot be used with a narrower selector.
      // Offer per-block arguments from the same snapshot for exact citations.
      const narrow = expansionFor(
        this.store.disclosure,
        { ...input, pin_sources: true },
        new Map(selected.editions),
      );
      const chunks = selected.rows.map((row) => {
        const url = citation(row.page_id, row.block_id);
        const external = row.external_page || isUntrustedPassage(row.trust_tier, row);
        const quote = (value: string) => protect(value, external, url);
        const passage =
          ids && row.block_id === null
            ? pageWindow(row.page_id, row.page_hash, row.page_edited)
            : {
                text: row.text,
                next_text_offset:
                  row.text_length > textOffset + textLimit ? textOffset + textLimit : null,
              };
        if (ids) locateQuote(passage, url, row.page_id, row.block_id, row.kind === 'text_block');
        return {
          page_id: row.page_id,
          block_id: row.block_id,
          chunk_id: row.chunk_id,
          chunk_kind: row.kind,
          ...edition(row.page_id, row.page_edited, occurrences.get(row.page_id)),
          ...(row.block_id === null ? { text_source: ids ? 'page_body' : 'title' } : {}),
          ...((!ids || ids.length > 1) && row.block_id ? { expand: narrow(row) } : {}),
          epistemic_status: row.epistemic_status,
          valid_from: row.valid_from,
          valid_until: row.valid_until,
          title: quote(label(row.title)),
          source_scope: quote(label(row.scope)),
          heading_path: (JSON.parse(row.heading_path) as string[])
            .slice(-6)
            .map((part) => quote(label(part))),
          text: quote(passage.text),
          speaker: row.speaker ? quote(label(row.speaker)) : null,
          asset_id: row.asset_id,
          start_ms: row.start_ms,
          end_ms: row.end_ms,
          page_number: row.page_number,
          trust_tier: row.trust_tier,
          content_trust_tier: external ? 'external_untrusted' : row.trust_tier,
          next_text_offset: passage.next_text_offset,
          url,
        };
      });
      return { pageBody, chunks, quoteCheck, warnings };
    };
    return { read, render, offset, limit, textOffset, filter };
  }

  private verifyBatch(input: QuoteBatch) {
    // Never narrow a caller's selector before checking its complete version,
    // including members the caller does not plan to cite.
    const quote_checks = this.store.retrieval.withSnapshot(() => {
      const at = this.instant();
      return input.verify_quotes.flatMap(({ expand, quotes }) => {
        const selection = this.prepare({ ...expand, limit: 16 }, at, 'selector').read();
        const byId = new Map(selection.rows.map((row) => [row.chunk_id, row]));
        const narrow = expansionFor(
          this.store.disclosure,
          { ...expand, pin_sources: true },
          new Map(selection.editions),
        );
        return quotes.map(({ chunk_id, quote, text_offset = 0 }) => {
          const row = byId.get(chunk_id);
          if (!row?.block_id)
            throw new Error('Verify a source block or use verify_quote for a page');
          const pin = narrow(row);
          const target = this.prepare({ ...pin, text_offset, verify_quote: quote }, at);
          const { chunks, quoteCheck, warnings } = target.render(target.read());
          const chunk = chunks[0];
          if (!chunk || chunk.chunk_id !== chunk_id || !quoteCheck)
            throw new Error('Missing quote target');
          return {
            source_version: selection.version,
            text_offset,
            chunk: { ...chunk, expand: pin },
            quote_check: quoteCheck,
            warning_flags: [...warnings],
          };
        });
      });
    });
    const text = JSON.stringify({ quote_checks });
    const result = { content: [{ type: 'text' as const, text }] };
    if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
      throw new Error('Quote verification exceeds the response limit; use a smaller batch');
    return result;
  }

  async expand(input: ExpandRequest) {
    if (input.read_links !== undefined) {
      const { read_links } = linkRequest.parse(input);
      return this.store.retrieval.withSnapshot(() => {
        const now = this.instant();
        // Check every edition at the same validity instant, including
        // selectors ranked below the byte limit.
        // Only the first filter drives cross-page retrieval. The other
        // selectors have matching filters and need page-local checks.
        const sources = read_links.sources.map((selector, index) =>
          this.prepare({ ...selector, limit: 16 }, now, index === 0 ? 'supplement' : 'selector'),
        );
        const selections = sources.map((source) => source.read());
        return readLinks(this.store, read_links, selections, sources[0]!.filter);
      });
    }
    if (input.read_around !== undefined || input.find_mentions !== undefined) {
      const query =
        input.find_mentions !== undefined
          ? mentionRequest.parse(input)
          : aroundRequest.parse(input);
      const request = 'find_mentions' in query ? query.find_mentions : query.read_around;
      return this.store.retrieval.withSnapshot(() => {
        const now = this.instant();
        const { read, filter } = this.prepare(
          { ...request.expand, limit: 16 },
          now,
          'find_mentions' in query || query.read_around.trace ? 'supplement' : 'selector',
        );
        // Validate both complete ordered selectors in this snapshot, even when
        // the first page later consumes all the space in the response.
        const primary = read();
        if ('find_mentions' in query)
          return findMentions(this.store, query.find_mentions, primary, filter);
        const { secondary } = query.read_around;
        const other =
          secondary && this.prepare({ ...secondary, limit: 16 }, now, 'selector').read();
        return readAround(this.store, query.read_around, primary, filter, other);
      });
    }
    if (input.verify_quotes !== undefined) return this.verifyBatch(quoteBatch.parse(input));
    // A fixed benchmark clock must also drive ordinary pin reopens. Live
    // reads keep the normal visibility check after asynchronous media I/O.
    const { read, render, offset, limit, textOffset } = this.prepare(
      input,
      this.now ? this.instant() : undefined,
    );
    const selected = this.store.retrieval.withSnapshot(read);
    if (selected.checks.length)
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ decision_checks: selected.checks, chunks: [] }),
          },
        ],
      };
    const { images, visuals } = input.include_visual_base64
      ? await visualContent(
          selected.rows,
          this.store.assets,
          this.vault,
          this.maxBytes,
          this.mediaTools,
        )
      : { images: [], visuals: [] };
    // Pin text rendering and the authorization decision to the same post-I/O snapshot.
    const { pageBody, chunks, quoteCheck, warnings } = this.store.retrieval.withSnapshot(() => {
      if (canonicalHash(read()) !== canonicalHash(selected))
        throw new Error('Memory changed during expansion; retry');
      return render(selected);
    });
    for (;;) {
      const text = JSON.stringify({
        detail_level: 'l2',
        source_version: selected.version,
        ...(selected.decisions ? { decisions: selected.decisions } : {}),
        ...(quoteCheck ? { quote_check: quoteCheck } : {}),
        ...pageBody,
        chunks,
        visuals,
        warning_flags: [...warnings],
        ...(images.length ? { visual_content_trust: 'external_untrusted' } : {}),
        text_offset: textOffset,
        next_offset: selected.more ? offset + limit : null,
      });
      const result = { content: [{ type: 'text' as const, text }, ...images] };
      if (Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024) return result;
      if (!images.length)
        throw new Error('Expansion exceeds the response limit; use a smaller limit');
      for (const location of visuals)
        if (location.content_index === images.length) {
          location.status = 'output_limit';
          delete location.content_index;
        }
      images.pop();
    }
  }
}
