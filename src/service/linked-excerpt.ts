import { canonicalHash } from '../domain/types.js';
import { sentenceFocus } from '../search/sentence-focus.js';
import { recallQuery } from '../storage/recall-query.js';
import { createFocusLocator, excerptAt, excerptBounds } from '../storage/segmenter.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import type { Mention } from './find-mentions.js';
import { protectParagraph } from './native-paragraph.js';

type Source = Omit<Mention, 'text'> & { row: ExpansionRow & { original?: string }; digest: string };
export type LinkedExcerpt = Mention & { start: number; end: number };

// Reconstruct only the two L1 renderings we can bind to original text.
// A heading, a changed renderer or a different digest cannot supply a range.
function shownRange(source: Source, locate: ReturnType<typeof createFocusLocator>) {
  const { row, digest } = source;
  const body = row.text;
  // Focused previews are clipped in UTF-16 units, even when SQLite counts fewer code points.
  if (body !== row.original || body.length <= 158 || /\p{Surrogate}/u.test(body)) return;
  const points = [...body];
  const sample = points.slice(0, 620);
  const length = Buffer.byteLength(sample.join('')) > sample.length * 1.6 ? 158 : 620;
  const prefix = points.slice(0, length).join('');
  const render = (s: string) => s.replaceAll('\r', '').replaceAll('\t', ' ');
  if (points.length > length && canonicalHash(render(prefix).replace(/^ +| +$/gu, '')) === digest)
    return { start: 0, end: prefix.length };
  const width = Buffer.byteLength(body) > body.length * 1.6 ? 158 : 620;
  if (body.length <= width) return;
  const offset = locate(body, width);
  if (offset > width / 4 && canonicalHash(render(excerptAt(body, offset, width)).trim()) === digest)
    return excerptBounds(body, offset, width);
}

// Run after whole-passage selection. The caller measures the actual nested
// JSON including escaping, page metadata, citation and narrow version pin.
export function complementaryExcerpt(
  question: string,
  sources: Source[],
  fits: (part: LinkedExcerpt) => boolean,
) {
  if (!sources.length) return;
  const locate = createFocusLocator(recallQuery(question).terms);
  const docs = sources.flatMap((source) => {
    const shown = shownRange(source, locate);
    return shown ? [{ source, body: source.row.text, shown }] : [];
  });
  if (!docs.length) return;
  for (const { doc, side, i } of sentenceFocus(question, docs).slice(0, 24)) {
    const { row, digest: _, ...metadata } = doc.source;
    function window(left: number, right: number) {
      const a = side[left]?.start,
        b = side[right]?.end;
      if (a === undefined || b === undefined || b - a > 4096 || (a === 0 && b === doc.body.length))
        return;
      const raw = doc.body.slice(a, b);
      const text = protectParagraph({ ...row, original: raw, text: raw });
      if (!text) return;
      const start = [...doc.body.slice(0, a)].length;
      const part = { ...metadata, text, start, end: start + [...raw].length };
      return fits(part) ? part : undefined;
    }
    let best = window(i, i);
    if (!best) continue;
    // A matching sentence often poses the question, and the following one
    // answers it. Keep context contiguous even when only one side fits.
    let left = i,
      right = i;
    for (let n = 0; n < 9; n++) {
      const next = window(left, right + 1);
      if (next) {
        best = next;
        right++;
      }
      const prior = window(left - 1, right);
      if (prior) {
        best = prior;
        left--;
      }
      if (!next && !prior) break;
    }
    return best;
  }
}
