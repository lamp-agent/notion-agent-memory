import { z } from 'zod';
import { NOTION_ID_PATTERN, normalizeId } from '../domain/types.js';
import { validQuote } from '../service/evidence.js';
import { nativeId, pinnedBlocks } from '../service/pinned-selector.js';

const pageId = z.string().regex(NOTION_ID_PATTERN).transform(normalizeId);
const pinnedPage = pinnedBlocks.omit({ chunk_ids: true }).extend({
  page_id: pageId,
  page_text: z.enum(['plain', 'annotated', 'auto']).exactOptional(),
});
const citation = z.strictObject({
  page_id: pageId,
  chunk_id: nativeId.exactOptional(),
  quote: z
    .string()
    .refine(validQuote)
    .refine((q) => !q.includes('\0')),
  expand: z.union([pinnedPage, pinnedBlocks]),
});
const envelope = z.strictObject({ citations: z.array(citation).min(1).max(16) });
export type Citation = z.infer<typeof citation>;

// JSON.parse validates syntax but keeps only the last occurrence of a key.
// Check escaped key names too, before accepting any project or version.
function unique(text: string) {
  const value: unknown = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/gu)) {
    if (token[0] === '{') stack.push(new Set());
    else if (token[0] === '}') stack.pop();
    else if (token[1]) {
      const key: string = JSON.parse(token[0].slice(0, -token[1].length));
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new Error('Duplicate key');
      keys.add(key);
    }
  }
  return value;
}

export async function readCitations(input: AsyncIterable<Uint8Array>) {
  try {
    let bytes = 0;
    const parts = [];
    for await (const part of input) {
      bytes += part.byteLength;
      if (bytes > 128 * 1024) return;
      parts.push(part);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
    return envelope.parse(unique(text)).citations;
  } catch {
    // Parse errors can contain quoted passages and private identifiers.
    return;
  }
}
