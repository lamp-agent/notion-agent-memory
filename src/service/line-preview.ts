import { canonicalHash } from '../domain/types.js';
import { type createFocusLocator, excerptAt, excerptBounds } from '../storage/segmenter.js';

type Locate = ReturnType<typeof createFocusLocator>;
type Bounds = { start: number; end: number };
type Preview = Bounds & { raw: string };
export type LinePreview = Preview & { text: string };

export function isLineText(text: string) {
  return text.length <= 8192 && text.includes('\n') && !/[\r\0\p{Surrogate}]/u.test(text);
}

// The visible interval excludes clipping marks. Each nested cut can keep
// the outer mark or add a new one. Literal ellipses stay in the interval.
function narrowPreview(
  view: string,
  offset: number,
  width: number,
  span: Bounds = { start: 0, end: view.length },
): Preview {
  const cut = excerptBounds(view, offset, width);
  const origin = span.start - Number(span.start > 0);
  return {
    start: Math.max(span.start, origin + cut.start),
    end: Math.min(span.end, origin + cut.end),
    raw: excerptAt(view, offset, width),
  };
}

export function focusPreview(text: string, locate: Locate, overviewOnly = false) {
  const wide = Buffer.byteLength(text) > text.length * 1.6;
  const brief = wide ? 24 : 88,
    overview = wide ? 158 : 620;
  if (text.length <= brief || (overviewOnly && text.length <= overview)) return;
  const offset = locate(text, overview);
  if (offset < 0) return;
  const body = excerptAt(text, offset, overview);
  let preview: Preview | undefined;
  if (!overviewOnly) {
    const anchor = locate(body, brief);
    if (anchor >= 0 && (anchor > brief / 4 || body.startsWith('…'))) {
      preview = narrowPreview(body, anchor, brief, excerptBounds(text, offset, overview));
      preview.raw = preview.raw.replace(/[\r\n\t]/g, ' ');
    }
  }
  return { body, offset, overview, preview };
}

// SQLite measures a prefix in code points and trims ASCII spaces. A focused
// L1 instead uses the full paragraph's width, cuts in UTF-16 and calls trim().
// Keep this order for existing excerpt readers, which prefer the cached view.
export function* overviewRanges(text: string, digest: string, locate: Locate) {
  if (text.length <= 158 || /\p{Surrogate}/u.test(text)) return;
  const render = (s: string) => s.replaceAll('\r', '').replaceAll('\t', ' ');
  const sample = [...text].slice(0, 620);
  const wide = Buffer.byteLength(sample.join('')) > sample.length * 1.6;
  const prefix = sample.slice(0, wide ? 158 : 620).join('');
  const cached = render(prefix);
  const raw = cached.replace(/^ +| +$/gu, '');
  if (canonicalHash(raw) === digest)
    yield { start: 0, end: prefix.length, trimmed: cached !== raw };

  const focused = focusPreview(text, locate, true);
  if (!focused || focused.offset <= focused.overview / 4) return;
  const visible = render(focused.body);
  if (canonicalHash(visible.trim()) === digest)
    yield {
      ...excerptBounds(text, focused.offset, focused.overview),
      trimmed: visible !== visible.trim(),
    };
}

/** Only clipped, unambiguous L1 ranges can guide dialogue windows. */
export function locateOverviewPreview(
  text: string,
  digest: string,
  locate: Locate,
): Bounds | undefined {
  if (!isLineText(text)) return;
  let match: Bounds | undefined;
  for (const { start, end, trimmed } of overviewRanges(text, digest, locate)) {
    if (trimmed || (!start && end === text.length)) return;
    if (match && (match.start !== start || match.end !== end)) return;
    match = { start, end };
  }
  return match;
}

export function headerPreview(view: string, excerptLength: number, locate: Locate, span?: Bounds) {
  const wide = Buffer.byteLength(view) > view.length * 1.6;
  if (excerptLength <= (wide ? 24 : 88) || view.length >= excerptLength) return;
  const width = wide ? 12 : 32;
  return narrowPreview(view, Math.max(0, locate(view, width)), width, span);
}

// Complete the lines already in view. Never cross into a neighboring
// record when an existing edge is itself a newline.
export function* extendedLines(text: string, { start, end }: Bounds) {
  const left = !start || text[start] === '\n' ? start : text.lastIndexOf('\n', start - 1) + 1;
  const next = text.indexOf('\n', end);
  const right = text[end - 1] === '\n' ? end : next < 0 ? text.length : next;
  const render = (a: number, b: number) => ({
    start: a,
    end: b,
    raw: (a ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : ''),
  });
  const before = text.slice(left, start).trim();
  const after = text.slice(end, right).trim();
  if (before || after) yield render(left, right);
  // Spending the last bytes on half of one long line may prevent a
  // shorter record on another page from fitting.
  if (before && after && text.slice(start, end).includes('\n')) {
    yield render(start, right);
    yield render(left, end);
  }
}

// SQLite's summaryPrefix measures the first 88 code points and uses
// substr by code point. Convert back to UTF-16 before any header cut.
function cachedPreview(text: string): Preview {
  const sample = [...text].slice(0, 88);
  const wide = Buffer.byteLength(sample.join('')) > sample.length * 1.6;
  const raw = sample
    .slice(0, wide ? 24 : 88)
    .join('')
    .replace(/[\n\t]/g, ' ');
  return { raw, start: 0, end: raw.length };
}

/** Replay the bounded set of L0 views. A digest identifies a range only
 * when all matching views have the same, untrimmed source coordinates. */
export function locateLinePreview(
  text: string,
  digest: string,
  locate: Locate,
): Bounds | undefined {
  if (!isLineText(text)) return;
  const focused = focusPreview(text, locate);
  const cached = cachedPreview(text);
  let match: Bounds | undefined;
  let ambiguous = false;
  function consider({ raw, start, end }: Preview, stable: boolean) {
    if (canonicalHash(raw) !== digest) return;
    if (!stable || (match && (match.start !== start || match.end !== end))) ambiguous = true;
    match = { start, end };
  }
  for (const base of [cached, focused?.preview]) {
    if (!base) continue;
    // SQLite trim() removes ASCII spaces. Focused summaries use JS trim().
    const raw = base === cached ? base.raw.replace(/^ +| +$/g, '') : base.raw.trim();
    const stable = raw === base.raw;
    const header =
      base === cached && focused?.preview
        ? undefined
        : headerPreview(raw, text.length, locate, base);
    for (const view of [{ ...base, raw }, header]) {
      if (!view) continue;
      consider(view, stable);
      if (stable && focused && base === focused.preview && text.length > focused.overview) {
        for (const extended of extendedLines(text, view)) consider(extended, true);
      }
    }
  }
  return ambiguous ? undefined : match;
}
