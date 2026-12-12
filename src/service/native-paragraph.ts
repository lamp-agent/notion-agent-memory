import { z } from 'zod';
import { validFind } from '../search/paragraph-match.js';
import { isUntrustedPassage, untrustedEnvelope } from '../security/memory-trust.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import { citation } from './evidence.js';

export const findPhrase = z
  .string()
  .max(128)
  .refine(validFind, 'Use one line of up to 128 UTF-16 units with at least two letters or digits.');

export const paragraphBudget = z
  .number()
  .int()
  .min(1024)
  .max(8192)
  .exactOptional()
  .describe('UTF-8 bytes for the serialized tool result. Default 3072.');

export type ParagraphSelection = {
  rows: ExpansionRow[];
  version: string;
  editions: readonly (readonly [string, string])[];
  occurrences: [string, string | undefined][];
};

export function native(row: ExpansionRow) {
  return (
    row.block_id &&
    row.chunk_id === 'block:' + row.block_id &&
    row.kind === 'text_block' &&
    row.block_type === 'paragraph' &&
    !row.asset_id &&
    !row.modality
  );
}

type Paragraph = ExpansionRow & { original?: string };
export const oversized = (row: Paragraph) =>
  row.text_length > 8192 ||
  (row.original !== undefined && row.original.length > 8192 && [...row.original].length > 8192);
export const protectParagraph = (row: Paragraph) => {
  if (!native(row) || !row.text.trim()) return;
  const url = citation(row.page_id, row.block_id);
  // A different Markdown rendition cannot clear a native warning.
  if (
    !row.original?.trim() ||
    (row.original !== row.text && untrustedEnvelope(row.original, url).warnings.length)
  )
    return;
  const quoted = untrustedEnvelope(row.text, url);
  if (!quoted.warnings.length)
    return isUntrustedPassage(row.trust_tier, row) ? quoted.text : row.text;
};

// A compact preview may hide a non-paragraph block or an ineligible original.
// Only this explicit refusal may skip an optional read. Stale pins still fail.
export class ParagraphUnavailable extends Error {}
