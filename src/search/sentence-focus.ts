import { alternate, isSubject } from '../storage/recall-query.js';
import { noise } from './context-terms.js';
import { questionTopics } from './mention-rank.js';
import { paragraphPattern } from './paragraph-match.js';

const identifier = /[a-z0-9]+(?:[_.-][a-z0-9]+)*/giu;
const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
type Span = { start: number; end: number };
type Document = { body: string; shown: Span };
type Sentence = Span & { order: number; hits: number[] };

function topics(question: string) {
  const query = question.normalize('NFKC');
  const codes = (query.match(identifier) ?? []).filter(
    (x) => /[a-z]/iu.test(x) && /[0-9]/u.test(x) && x.length <= 64,
  );
  const words = new Set([...codes.map((c) => c.toLowerCase()), ...questionTopics(query)]);
  // Cross a tokenizer boundary only for adjacent Han characters from the
  // actual question. Exclude grammatical particles and cap their influence.
  const pairs = new Set<string>();
  for (const match of query.matchAll(/(?=(\p{Script=Han})(\p{Script=Han}))/gu)) {
    const first = match[1]!,
      second = match[2]!;
    const pair = first + second;
    if (
      !words.has(pair) &&
      isSubject(first) &&
      isSubject(second) &&
      isSubject(pair) &&
      !noise.has(pair)
    )
      pairs.add(pair);
    if (pairs.size === 16) break;
  }
  return [...[...words].slice(0, 20), ...pairs].map((word) => {
    const code = codes.some((c) => c.toLowerCase() === word);
    const variant = alternate(word);
    const patterns = [paragraphPattern(word), ...(variant ? [paragraphPattern(variant)] : [])];
    return {
      code,
      weight: pairs.has(word) ? 1 : Math.min(7, word.length),
      matches: (text: string) =>
        patterns.some((p) => p.test(text)) &&
        (!code || text.match(identifier)?.some((token) => token.toLowerCase() === word) === true),
    };
  });
}

// Match terms in whole sentences, before excluding the visible part of
// the source. A crop must not manufacture the code Q72 from Q720.
export function sentenceFocus<T extends Document>(question: string, docs: T[]) {
  const terms = topics(question);
  if (!terms.length) return [];
  const hasCodes = terms.some((t) => t.code);
  const frequency = terms.map(() => 0);
  const candidates = [];
  for (const doc of docs) {
    const { body, shown } = doc;
    const parts: Sentence[] = [];
    for (const { index, segment } of sentences.segment(body)) {
      const line = segment.normalize('NFKC');
      const hits = terms.flatMap(({ matches }, i) => (matches(line) ? [i] : []));
      for (const i of hits) frequency[i] = frequency[i]! + 1;
      const start = index + segment.length - segment.trimStart().length;
      const end = index + segment.trimEnd().length;
      if (start < end) parts.push({ start, end, hits, order: parts.length });
    }
    const visible = body.slice(shown.start, shown.end).normalize('NFKC');
    const known = terms.map((t) => t.matches(visible));
    // Keep a sentence straddling a boundary. It may introduce the subject
    // within the preview and finish the assertion just beyond it.
    for (const side of [
      parts.filter((p) => p.start < shown.start),
      parts.filter((p) => p.end > shown.end),
    ]) {
      for (const [i, part] of side.entries()) {
        if (!part.hits.length) continue;
        if (hasCodes && !part.hits.some((j) => terms[j]!.code)) continue;
        candidates.push({ doc, side, i, known, parts });
      }
    }
  }
  // One vote per distinct subject. A project name repeated in the notes
  // carries less information than a rare detail missing from the overview.
  const ranked = candidates.map(({ doc, side, i, known, parts }) => {
    const used = new Set<number>();
    let score = 0;
    // Render only the extra context, but allow subjects inside the first
    // view to identify nearby sentences across either clipping boundary.
    const here = side[i]!;
    for (const d of [0, 1, -1, 2, -2]) {
      for (const key of parts[here.order + d]?.hits ?? []) {
        if (used.has(key)) continue;
        used.add(key);
        const term = terms[key]!;
        score +=
          (term.weight * (term.code ? 3 : known[key] ? 0.5 : 1)) /
          ((1 + Math.abs(d)) * Math.sqrt(frequency[key]!));
      }
    }
    // A focused preview with several distinct matches identifies the
    // subject of nearby statements, even when those use a pronoun.
    const gap = Math.max(0, here.start - doc.shown.end, doc.shown.start - here.end);
    const width = doc.shown.end - doc.shown.start;
    if (doc.shown.start > 0 && gap < width && here.hits.some((k) => known[k])) {
      const context = known.reduce(
        (n, found, k) =>
          n +
          (found && frequency[k]! > 0 && !used.has(k)
            ? terms[k]!.weight / Math.sqrt(frequency[k]!)
            : 0),
        0,
      );
      score += context * (1 - gap / width) * 0.5;
    }
    const overlap = Math.min(here.end, doc.shown.end) - Math.max(here.start, doc.shown.start);
    if (overlap > 0) score *= 1.5;
    return { doc, side, i, score };
  });
  return ranked.sort((a, b) => b.score - a.score);
}
