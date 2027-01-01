import { canonicalHash, type MemoryTier } from '../domain/types.js';
import type { DisclosureStore } from '../storage/disclosure-store.js';

export function citation(page: string, block?: string | null) {
  return (
    'https://www.notion.so/' +
    page.replaceAll('-', '') +
    (block ? '#' + block.replaceAll('-', '') : '')
  );
}

export type SourcePins = boolean | 'compact' | 'grouped';

export interface EvidenceFilter {
  decision_context?: boolean;
  scope?: string;
  as_of_iso?: string;
  include_history?: boolean;
  tiers?: MemoryTier[];
}

export interface EvidenceSelection extends EvidenceFilter {
  page_text?: 'plain' | 'annotated' | 'auto';
  page_id?: string;
  chunk_ids?: string[];
}

/** Version only the requested sources and filters. Offsets and window sizes
 * may change between calls. A version never replaces a fresh visibility check. */
export function sourceVersion(selection: EvidenceSelection, editions: readonly string[]) {
  const hash = canonicalHash([
    selection.decision_context ? 'memory-expansion-decisions-v1' : 'memory-expansion-v1',
    ...(selection.page_text === undefined ? [] : [selection.page_text + '-page-v1']),
    selection.page_id ?? null,
    selection.chunk_ids ?? null,
    selection.scope ?? null,
    selection.as_of_iso === undefined ? null : new Date(selection.as_of_iso).toISOString(),
    selection.include_history ?? false,
    selection.tiers ? [...new Set(selection.tiers)].sort() : null,
    editions,
  ]);
  return Buffer.from(hash, 'hex').toString('base64url');
}

/** Memoize within one ranking snapshot only. Several tentative display
 * levels and supplementary passages can refer to the same page. */
export function expansionFor(
  store: DisclosureStore,
  input: EvidenceFilter & {
    all_scopes?: boolean;
    include_superseded?: boolean;
    pin_sources?: SourcePins;
  },
  pages = new Map<string, string>(),
  occurrences?: Map<string, string | undefined>,
) {
  const filters: EvidenceFilter = {
    ...(input.decision_context ? { decision_context: true } : {}),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.as_of_iso === undefined
      ? {}
      : { as_of_iso: new Date(input.as_of_iso).toISOString() }),
    ...(input.include_history || input.include_superseded ? { include_history: true } : {}),
    ...(input.tiers ? { tiers: [...new Set(input.tiers)] } : {}),
  };
  const rendered = new Map<string, boolean>();
  return (
    hit: { page_id: string; block_id: string | null; chunk_id: string },
    pageText?: EvidenceSelection['page_text'],
  ) => {
    const version = input.pin_sources
      ? (pages.get(hit.page_id) ?? store.sourceEdition(hit.page_id, occurrences, rendered))
      : undefined;
    if (pageText === 'auto') {
      // Reuse the version check. Preloaded editions from a shared ranking
      // snapshot may already exist without a corresponding presentation hint.
      const changed = rendered.get(hit.page_id) ?? store.hasRenderedParagraph(hit.page_id);
      rendered.set(hit.page_id, changed);
      if (!changed) pageText = undefined;
    }
    const selection = {
      ...(hit.block_id === null ? { page_id: hit.page_id } : { chunk_ids: [hit.chunk_id] }),
      ...(pageText ? { page_text: pageText } : {}),
      ...filters,
      // Cross-project results issue single-project citations. Reusing one
      // selector must never authorize an unscoped expansion.
      ...(input.all_scopes ? { scope: store.decisionWindow.scope(hit.page_id) } : {}),
    };
    if (version === undefined) return selection;
    pages.set(hit.page_id, version);
    return { ...selection, expected_version: sourceVersion(selection, [version]) };
  };
}

/** Budget the optional date member in the question JSON together with
 * the evidence. The caller may filter validity separately via as_of_iso. */
export function answerRecall(question: string, askedAt?: string) {
  const cost = askedAt ? Buffer.byteLength(JSON.stringify({ asked_at: askedAt })) - 1 : 0;
  return {
    query: question,
    pin_sources: 'compact' as const,
    include_source_time: true,
    reinforce: false,
    detail_level: 'auto_budget' as const,
    max_tokens: 8192 - cost,
    limit: 10,
  };
}

// Temporal queries select by validity. A later edit of an existing page
// does not supply a historical snapshot of the earlier text.
export function editionTimes(store: DisclosureStore, asOf?: string) {
  // A window can show many blocks from one page. Reuse the edition check
  // within this snapshot only. Keep the page's own timestamp intact.
  const checks = new Map<string, boolean>();
  return (id: string, edited: string, occurrence?: string) => {
    const later = asOf && (checks.get(id) ?? store.decisionWindow.editedAfter(id, edited, asOf));
    if (typeof later === 'boolean') checks.set(id, later);
    return {
      page_last_edited_time: edited,
      ...(occurrence ? { source_occurred_at: occurrence } : {}),
      ...(later ? { edited_after_as_of: true } : {}),
    };
  };
}

export function validQuote(value: string) {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    value.length <= 4096 &&
    !/\p{Surrogate}/u.test(value)
  );
}

/** Only compare original text in the disclosed window, never the XML
 * envelope, metadata, a neighboring block, or a different edition. */
export function checkQuote(
  window: { text: string; next_text_offset: number | null; ranges?: [number, number][] },
  quote: string,
  offset: number,
  url: string,
  inSource: () => boolean,
) {
  const { text, next_text_offset: next } = window;
  let index = -1;
  for (const [from, to] of window.ranges ?? [[0, text.length]]) {
    const at = text.slice(from, to).indexOf(quote);
    if (at >= 0) {
      index = from + at;
      break;
    }
  }
  // Carry the longest possible partial match into the next window. Even the
  // smallest expansion window exceeds the maximum accepted quote length.
  if (index < 0 || !inSource())
    return {
      status: 'not_found_in_window' as const,
      url,
      next_text_offset: next === null ? null : next - [...quote].length + 1,
    };
  const start = offset + [...text.slice(0, index)].length;
  return { status: 'found' as const, url, start, end: start + [...quote].length };
}
