import { questionTopics } from '../search/mention-rank.js';
import { named } from '../search/speaker-label.js';
import { stem } from '../search/transcript-selection.js';
import { recallQuery } from '../storage/recall-query.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import { createFocusLocator, literalIdentifier, tokenize } from '../storage/segmenter.js';
import { isLineText, locateLinePreview, locateOverviewPreview } from './line-preview.js';
import type { LinkedExcerpt } from './linked-excerpt.js';
import { protectParagraph } from './native-paragraph.js';
import { dialogueLines, dialogueTopics, type TurnWindow } from './transcript-turns.js';

type Row = ExpansionRow & { original?: string };
type Preview = { row: Row; digest: string; overview: boolean };

// A search requires a real, clipped conversation. Remove participant names:
// their labels are often repeated on every page, even in unrelated sessions.
function subjects(question: string, previews: Preview[]) {
  if (literalIdentifier(question)) return [];
  const locate = createFocusLocator(recallQuery(question).terms);
  const labels = new Set<string>();
  for (const { row, digest, overview } of previews) {
    if (row.text !== row.original) continue;
    const shown = (overview ? locateOverviewPreview : locateLinePreview)(row.text, digest, locate);
    if (!shown || (shown.start === 0 && shown.end === row.text.length)) continue;
    const chat = dialogueLines(row.text, true);
    if (!chat) continue;
    for (const name of chat.names) for (const word of tokenize(name)) labels.add(word);
  }
  return labels.size ? questionTopics(question).filter((word) => !labels.has(word)) : [];
}

// Ask the local index about the subjects, in addition to the ordinary probes
// for terms introduced by a note. Match inflections only for reading priority.
// A stem never replaces original text, a selector, or a quote check.
function variants(words: string[]) {
  const result = new Set(words);
  for (const word of words) {
    const base = stem(word);
    if (!/^[a-z]{3,}$/u.test(base)) continue;
    for (const suffix of ['', 'e', 'ing', 'ed']) {
      const form = base + suffix;
      if (stem(form) === base) result.add(form);
      if (result.size >= 32) return [...result];
    }
  }
  return [...result];
}

export function otherDialogues(
  question: string,
  previews: Preview[],
  original: TurnWindow[],
  extended: TurnWindow[],
  retrieve: (words: string[]) => Row[],
  pin: (row: Row) => Omit<LinkedExcerpt, 'text' | 'start' | 'end'>,
  fits: (turns: TurnWindow[], items: LinkedExcerpt[]) => boolean,
) {
  const words = subjects(question, previews);
  if (!words.length) return;
  const query = question.normalize('NFKC').toLowerCase();
  const topics = new Set(words.map(stem));
  const starts = new Set([...topics].map((w) => w.slice(0, 2)));
  const han = words.filter((w) => /\p{Script=Han}/u.test(w));
  function matchingTerms(line: string) {
    const body = line.toLowerCase();
    const hits = new Set(han.filter((w) => body.includes(w)));
    // A Latin term can touch Han text on either side. Match Han terms
    // above using the original body and keep identifiers like Q720 whole.
    const separated = body.replace(/\p{Script=Han}+/gu, ' ');
    for (const word of separated.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []) {
      if (!starts.has(word.slice(0, 2))) continue;
      const base = stem(word);
      if (topics.has(base)) hits.add(base);
    }
    return hits;
  }

  // Protect the smaller read and the span of all query matches. Only
  // peripheral context can pay for a sufficiently focused new lead.
  // Search can discount names shared across previews. Preservation must
  // use the original per-conversation topics, including alternate forms.
  const originalTopics = dialogueTopics(question);
  const context = extended.map((window) => {
    const row = previews.find((p) => p.row.chunk_id === window.chunk_id)?.row;
    if (!row) return;
    const chat = dialogueLines(row.text, true);
    if (!chat) return;
    const local = originalTopics.filter((t) => !chat.names.has(t.word));
    const parts = chat.parts.filter((l) => l.offset >= window.start && l.limit <= window.end);
    if (parts[0]?.offset !== window.start || parts.at(-1)?.limit !== window.end) return;
    const prior = original.find((p) => p.chunk_id === window.chunk_id);
    let a = parts.length,
      b = -1;
    for (const [index, line] of parts.entries()) {
      if (prior && line.offset >= prior.start && line.limit <= prior.end) {
        a = Math.min(a, index);
        b = Math.max(b, index);
      }
      if (matchingTerms(line.body).size || local.some((t) => t.matches(line.body))) {
        a = Math.min(a, index);
        b = Math.max(b, index);
      }
    }
    if (a > b || (a === 0 && b === parts.length - 1)) return;
    const slice = (left: number, right: number) => {
      const first = parts[left],
        last = parts[right];
      if (!first || !last) return;
      const raw = row.text.slice(first.start, last.end);
      const text = protectParagraph({ ...row, text: raw, original: raw });
      if (text) return { chunk_id: window.chunk_id, text, start: first.offset, end: last.limit };
    };
    const min = slice(a, b);
    if (min) return { a, b, min, slice };
  });
  const kept = extended.map((t, i) => context[i]?.min ?? t);

  const frequency = new Map<string, Set<string>>();
  const pages = new Set<string>();
  const options = [];
  for (const row of retrieve(variants(words))) {
    if (row.text !== row.original || !isLineText(row.text)) continue;
    const chat = dialogueLines(row.text, true);
    if (!chat) continue;
    pages.add(row.page_id);
    const speakerTerms = new Set([...chat.names].map(stem));
    const speakers = new Set(
      [...chat.names].filter((name) => query.includes(name) && named(query, name)),
    );
    for (const [index, line] of chat.parts.entries()) {
      const hits = matchingTerms(line.body);
      for (const term of hits) if (speakerTerms.has(term)) hits.delete(term);
      if (!hits.size || line.end - line.start > 3072) continue;
      for (const term of hits) {
        if (!frequency.has(term)) frequency.set(term, new Set());
        frequency.get(term)!.add(row.page_id);
      }
      options.push({ row, parts: chat.parts, index, hits, speaker: speakers.has(line.who) });
    }
  }
  const ranked = options
    .map((item) => {
      let weight = 0;
      for (const term of item.hits)
        weight += 0.3 + Math.log((pages.size + 1) / (frequency.get(term)!.size + 0.5));
      return { ...item, weight: weight * (item.speaker ? 1.5 : 1) };
    })
    .sort((a, b) => b.weight - a.weight);

  // Give each new page a chance before growing a match. Bound both edition
  // lookups and wire-size trials, including when the highest lines are huge.
  const pins = new Map<string, ReturnType<typeof pin>>();
  function window(item: (typeof ranked)[number], a: number, b: number): LinkedExcerpt | undefined {
    const { row, parts } = item;
    const first = parts[a],
      last = parts[b];
    if (!first || !last || last.end - first.start > 3072) return;
    const raw = row.text.slice(first.start, last.end);
    const text = protectParagraph({ ...row, text: raw, original: raw });
    if (!text) return;
    if (!pins.has(row.chunk_id)) pins.set(row.chunk_id, pin(row));
    const { expand, ...fields } = pins.get(row.chunk_id)!;
    return { ...fields, text, expand, start: first.offset, end: last.limit };
  }
  const result: LinkedExcerpt[] = [];
  // An incidental word from a broad question should not displace replies.
  // Require a single utterance to cover at least half of the question's
  // distinct subjects before allowing any peripheral context to be trimmed.
  let trim = false;
  const chosen = [];
  const used = new Set<string>();
  let trials = 0;
  for (const item of ranked) {
    if (used.has(item.row.page_id)) continue;
    if (++trials > 12) break;
    const match = window(item, item.index, item.index);
    const direct = item.hits.size * 2 >= topics.size;
    if (!match || !fits(direct || trim ? kept : extended, [...result, match])) continue;
    if (direct) trim = true;
    used.add(item.row.page_id);
    result.push(match);
    chosen.push({ item, a: item.index, b: item.index });
    if (chosen.length === 3) break;
  }
  for (let step = 0; step < 2; step++) {
    for (const [i, c] of chosen.entries()) {
      for (const direction of [1, -1]) {
        const a = c.a + Math.min(direction, 0),
          b = c.b + Math.max(direction, 0);
        const match = window(c.item, a, b);
        if (!match || !fits(trim ? kept : extended, result.with(i, match))) continue;
        result[i] = match;
        c.a = a;
        c.b = b;
      }
    }
  }
  if (!result.length) return;
  if (!trim) return { turns: extended, matches: result };
  // Restore as much of the outer context as fits. Never exceed the original
  // windows, including when a near-exact byte boundary prevents one side.
  for (let step = 0; step < 10; step++) {
    let changed = false;
    for (const [i, c] of context.entries()) {
      if (!c) continue;
      for (const direction of [1, -1]) {
        const a = c.a + Math.min(direction, 0),
          b = c.b + Math.max(direction, 0);
        const next = c.slice(a, b);
        if (!next || !fits(kept.with(i, next), result)) continue;
        kept[i] = next;
        c.a = a;
        c.b = b;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { turns: kept, matches: result };
}
