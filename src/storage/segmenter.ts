const words = new Intl.Segmenter('zh', { granularity: 'word' });

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const item of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (item.isWordLike) tokens.push(item.segment);
  }
  return tokens;
}

export function searchable(text: string): string {
  return tokenize(text).join(' ');
}

/** Recognize standalone ticket numbers, function names and qualified identifiers. */
export function literalIdentifier(query: string): RegExp | undefined {
  if (
    !/^[\p{L}\d][\p{L}\d_.:/-]{1,127}$/u.test(query) ||
    !(/[_.:/\d-]/.test(query) || /[a-z][A-Z]/.test(query))
  )
    return;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\d_])' + escaped + '(?![\\p{L}\\d_])', 'iu');
}

export function matchExpression(query: string): string | null {
  const tokens = tokenize(query);
  if (!tokens.length) return null;
  const quote = (text: string) => '"' + text.replaceAll('"', '""') + '"';
  const clauses = Array.from(new Set(tokens), quote);
  // A phrase contributes an additional BM25 term when the words occur together.
  if (tokens.length > 1) clauses.unshift(quote(tokens.join(' ')));
  return clauses.join(' OR ');
}

// Prefer a cluster of distinct terms to the first occurrence of a question word.
// A repeated term counts once, even in long transcripts. Bound the work for pasted queries.
export function createFocusLocator(terms: readonly string[]) {
  const distinct = [...new Set(terms.slice(0, 64))].filter((term) => term && term.length <= 256);
  if (!distinct.length) return () => -1;
  const pattern = distinct
    .sort((a, b) => b.length - a.length)
    .map((term) => {
      const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return /^[a-z0-9]+$/.test(term) ? '(?<![a-z0-9])' + literal + '(?![a-z0-9])' : literal;
    });
  const matches = new RegExp(pattern.join('|'), 'gu');
  return (text: string, width: number) => {
    const normalized = text.normalize('NFKC').toLowerCase();
    const recent = new Map<string, number>();
    let score = 0,
      best = 0,
      index = -1;
    const weight = (term: string) => Math.min(8, term.length);
    for (const match of normalized.matchAll(matches)) {
      const term = match[0];
      for (const [word, offset] of recent) {
        if (match.index - offset <= width / 2) break;
        score -= weight(word);
        recent.delete(word);
      }
      if (!recent.delete(term)) score += weight(term);
      recent.set(term, match.index);
      if (score > best) {
        best = score;
        index = recent.values().next().value!;
        if (recent.size === distinct.length) break;
      }
    }
    // Compatibility characters and case folding can change UTF-16 offsets.
    if (index > 0 && normalized.length !== text.length) {
      let offset = 0;
      for (const part of words.segment(text)) {
        offset += part.segment.normalize('NFKC').toLowerCase().length;
        if (offset > index) return part.index;
      }
    }
    return index;
  };
}

export const retrievalExcerptLength = 400;

// Find the original offset of the first match. Length changes before and
// after it can cancel out, and there may be another match at the folded index.
function matchOffset(text: string, before: string) {
  let start = 0;
  const foldTo = (end: number) => text.slice(start, end).normalize('NFKC').toLowerCase();
  if (foldTo(before.length) === before) return before.length;
  let low = 0,
    high = text.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const prefix = foldTo(mid);
    if (prefix.length > before.length) high = mid;
    else {
      low = mid;
      // Reuse a prefix only if it folds identically in isolation. Cutting
      // through a combining sequence can change the normalized text.
      if (before.startsWith(prefix)) {
        start = mid;
        before = before.slice(prefix.length);
      }
    }
  }
  return low;
}

// Searchable text is segmented into words, then SQLite's unicode61 splits
// punctuation inside a word (for example, "docs.office" or "claim_key").
function wordIndex(text: string, segments: Intl.Segments, term: string) {
  // Consecutive Han characters have no whitespace boundary. Keep the
  // substring behavior used on an already normalized page.
  if (/^\p{Script=Han}+$/u.test(term)) return text.indexOf(term);
  let part: Intl.SegmentData | undefined;
  // Avoid repeatedly asking ICU to locate the same common letter in a long
  // OCR page. This affects excerpt placement only, never the indexed hits.
  let remaining = 8;
  const asciiWord = /^[a-z0-9]+$/.test(term);
  for (let index = text.indexOf(term); index >= 0; index = text.indexOf(term, index + 1)) {
    if (
      asciiWord &&
      (/[a-z0-9]/.test(text.charAt(index - 1)) || /[a-z0-9]/.test(text.charAt(index + term.length)))
    )
      continue;
    if (
      (index === 0 || /\s/u.test(text[index - 1]!)) &&
      (index + term.length === text.length || /\s/u.test(text[index + term.length]!))
    )
      return index;
    if (!part || index >= part.index + part.segment.length) {
      if (!remaining) continue;
      remaining--;
      part = segments.containing(index);
    }
    if (!part?.isWordLike) continue;
    const start = index - part.index;
    const end = start + term.length;
    if (
      (!start || /\p{P}$/u.test(part.segment.slice(0, start))) &&
      (end === part.segment.length || /^\p{P}/u.test(part.segment.slice(end)))
    )
      return index;
  }
  return -1;
}

/** Show original punctuation and case around a match even on a long OCR/PDF page. */
export function matchedExcerpt(
  text: string,
  terms: readonly string[],
  maxLength = retrievalExcerptLength,
): string {
  if (text.length <= maxLength) return text;
  const canonical = text.normalize('NFKC');
  const lower = canonical.toLowerCase();
  // Keep the original fast substring path on already normalized text.
  // Segment only when folding can change the spelling or UTF-16 offsets.
  if (canonical !== text || lower.length !== text.length) {
    const segments = words.segment(lower);
    for (const term of terms) {
      if (!term) continue;
      const index = wordIndex(lower, segments, term);
      if (index >= 0) return excerptAt(text, matchOffset(text, lower.slice(0, index)), maxLength);
    }
  }
  // A hit may come from a title, heading or semantic search. Retain the
  // original substring fallback when none of the query terms is a word here.
  const original = canonical === text ? lower : text.toLowerCase();
  for (const term of terms) {
    const index = original.indexOf(term);
    if (index !== -1) return excerptAt(text, index, maxLength);
  }
  return excerptAt(text, 0, maxLength);
}

export function excerptAt(text: string, index: number, maxLength: number) {
  if (text.length <= maxLength) return text;
  const { start, end } = excerptBounds(text, index, maxLength);
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

/** UTF-16 indices into the original, excluding any clipping marks. */
export function excerptBounds(text: string, index: number, maxLength: number) {
  if (text.length <= maxLength) return { start: 0, end: text.length };
  let start = Math.min(text.length - maxLength, Math.max(0, index - Math.floor(maxLength / 4)));
  let end = start + maxLength;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return { start, end };
}
