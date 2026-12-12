import { linkBody } from './context-terms.js';
import type { LinkNode } from './link-rank.js';

// A short reference such as R7 or a12b can appear anywhere in a sentence.
// Dates, times starting with a digit, and ordinary names do not qualify.
const reference = (term: string) => /^(?=[a-z0-9]*\d)[a-z][a-z0-9]{1,23}$/u.test(term);

// A tokenizer may split a version or a longer hyphenated identifier.
// Comparing its first component would join unrelated records.
export function references(text: string) {
  const result = new Set<string>();
  const pattern =
    /(?<![\p{Script=Latin}\p{M}\p{Nd}_.\p{Pd}−])[a-z][a-z0-9]{1,23}(?![\p{Script=Latin}\p{M}\p{Nd}_\p{Pd}−]|\.[a-z0-9])/gu;
  for (const [key] of text.normalize('NFKC').toLowerCase().matchAll(pattern)) {
    if (reference(key)) result.add(key);
  }
  return result;
}

type End = { row: LinkNode; clues: Set<string> };

// An index entry can be the only place connecting two descriptions.
// Connect two independently relevant pins through a single rare reference.
// Each intervening paragraph needs corroboration on its own side of the
// join. Use distinct word tokens, never the overlapping bigrams used for rank.
export function referenceJoin(
  seeds: LinkNode[],
  ranked: LinkNode[],
  terms: (row: LinkNode) => string[],
  query: ReadonlySet<string>,
  frequency: ReadonlyMap<string, number>,
  question: string,
): LinkNode[] {
  if (seeds.length < 2 || !ranked.length) return [];
  const lead = seeds[0]!;
  const asked = (n: LinkNode) => terms(n).filter((t) => query.has(t));
  const focus = asked(lead);
  if (!focus.length) return [];
  const anchors = seeds.slice(1).filter((n) => {
    if (n.page === lead.page) return false;
    const other = asked(n);
    return other.some((t) => !focus.includes(t)) && focus.some((t) => !other.includes(t));
  });
  if (!anchors.length) return [];

  const codes = new Map<LinkNode, string[]>();
  const explicit = references(question);
  const checked = new Map<string, number>();
  for (const row of [...seeds, ...ranked.slice(0, 32)]) {
    if (!terms(row).some(reference)) continue;
    const whole = references(linkBody(row.text));
    const keys = terms(row).filter((t) => {
      const count = frequency.get(t) ?? 0;
      return count >= 2 && count <= 3 && !query.has(t) && !explicit.has(t) && whole.has(t);
    });
    if (keys.length) codes.set(row, keys);
    for (const key of keys) checked.set(key, (checked.get(key) ?? 0) + 1);
  }
  if (codes.size < 2) return [];
  const pinned = new Set(seeds);
  function ends(pin: LinkNode) {
    const topics = new Set(
      terms(pin).filter((t) => !query.has(t) && !reference(t) && (frequency.get(t) ?? 0) <= 4),
    );
    const result = new Map<string, End[]>();
    for (const [row, keys] of codes) {
      if (row !== pin && (pinned.has(row) || row.page === pin.page)) continue;
      const clues = new Set(terms(row).filter((t) => topics.has(t)));
      if (row !== pin && clues.size < 2) continue;
      for (const key of keys) {
        // A third hit outside the shortlist or an incomplete token could
        // hide another candidate for this end of the join.
        if (checked.get(key) !== frequency.get(key)) continue;
        const group = result.get(key) ?? [];
        group.push({ row, clues });
        result.set(key, group);
      }
    }
    return result;
  }

  const left = ends(lead);
  if (!left.size) return [];
  let choice: LinkNode[] = [];
  for (const anchor of anchors) {
    const right = ends(anchor);
    for (const [key, start] of left) {
      const finish = right.get(key);
      if (start.length !== 1 || finish?.length !== 1) continue;
      const a = start[0]!,
        b = finish[0]!;
      const path = [a.row, b.row].filter((row) => !pinned.has(row));
      if (
        !path.length ||
        new Set([lead, ...path, anchor].map((n) => n.page)).size !== path.length + 2
      )
        continue;
      // A shared template is not two independent pieces of evidence.
      if (
        (a.row !== lead && ![...a.clues].some((t) => !b.clues.has(t))) ||
        (b.row !== anchor && ![...b.clues].some((t) => !a.clues.has(t)))
      )
        continue;
      // Competing joins should leave the ordinary ranking intact.
      if (
        choice.length &&
        (choice.length !== path.length || !path.every((n) => choice.includes(n)))
      )
        return [];
      choice = path;
    }
  }
  return choice;
}
