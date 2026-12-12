import { canonicalHash, type MemoryTier } from '../domain/types.js';
import type { DisclosureStore } from '../storage/disclosure-store.js';

export type SourcePins = boolean | 'compact';

export interface EvidenceFilter {
  scope?: string;
  as_of_iso?: string;
  include_history?: boolean;
  tiers?: MemoryTier[];
}

export interface EvidenceSelection extends EvidenceFilter {
  page_id?: string;
  chunk_ids?: string[];
}

/** Version only the requested sources and filters. Offsets and window sizes
 * may change between calls. A version never replaces a fresh visibility check. */
export function sourceVersion(selection: EvidenceSelection, editions: readonly string[]) {
  const hash = canonicalHash([
    'memory-expansion-v1',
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
  input: EvidenceFilter & { include_superseded?: boolean; pin_sources?: SourcePins },
  pages = new Map<string, string>(),
) {
  const filters: EvidenceFilter = {
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.as_of_iso === undefined
      ? {}
      : { as_of_iso: new Date(input.as_of_iso).toISOString() }),
    ...(input.include_history || input.include_superseded ? { include_history: true } : {}),
    ...(input.tiers ? { tiers: [...new Set(input.tiers)] } : {}),
  };
  return (hit: { page_id: string; block_id: string | null; chunk_id: string }) => {
    const selection = {
      ...(hit.block_id === null ? { page_id: hit.page_id } : { chunk_ids: [hit.chunk_id] }),
      ...filters,
    };
    if (!input.pin_sources) return selection;
    const version = pages.get(hit.page_id) ?? store.sourceEdition(hit.page_id);
    pages.set(hit.page_id, version);
    return { ...selection, expected_version: sourceVersion(selection, [version]) };
  };
}

// Temporal queries select by validity. A later edit of an existing page
// does not supply a historical snapshot of the earlier text.
export function editionTime(edited: string, asOf?: string) {
  return {
    page_last_edited_time: edited,
    ...(asOf && Date.parse(edited) > Date.parse(asOf) ? { edited_after_as_of: true } : {}),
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
  window: { text: string; next_text_offset: number | null },
  quote: string,
  offset: number,
  url: string,
  inSource: () => boolean,
) {
  const { text, next_text_offset: next } = window;
  const index = text.indexOf(quote);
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
