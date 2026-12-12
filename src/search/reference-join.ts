import { nameLinks } from './link-names.js';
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

type End = { row: LinkNode; clues: Set<string>; named: boolean };

// An index entry can be the only place connecting two descriptions.
// Connect separately grounded pins through a shared reference or two titles.
// Each intervening paragraph needs corroboration on its own side of the
// join. Use distinct word tokens, never the overlapping bigrams used for rank.
export function referenceJoin(
  seeds: LinkNode[],
  ranked: LinkNode[],
  terms: (row: LinkNode) => string[],
  query: ReadonlySet<string>,
  frequency: ReadonlyMap<string, number>,
  question: string,
  candidates: LinkNode[] = ranked,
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

  const shortlist = ranked.slice(0, 32);
  const names = nameLinks(question, [lead, ...anchors], shortlist, [...seeds, ...candidates]);
  const codes = new Map<LinkNode, string[]>();
  const explicit = references(question);
  const seen = new Map<LinkNode, Set<string>>();
  function identifiers(row: LinkNode) {
    const known = seen.get(row);
    if (known) return known;
    const ids = references(linkBody(row.text));
    seen.set(row, ids);
    return ids;
  }
  // Do not assign a name to a different record in a list or silently
  // substitute a different identifier for the one in the question.
  function consistent(rows: LinkNode[]) {
    const ids = new Set(explicit);
    for (const row of rows) for (const id of identifiers(row)) ids.add(id);
    return ids.size <= 1;
  }
  const checked = new Map<string, number>();
  for (const row of [...seeds, ...shortlist]) {
    if (!terms(row).some(reference)) continue;
    const whole = identifiers(row);
    const keys = terms(row).filter((t) => {
      const count = frequency.get(t) ?? 0;
      return count >= 2 && count <= 3 && !query.has(t) && !explicit.has(t) && whole.has(t);
    });
    if (keys.length) codes.set(row, keys);
    for (const key of keys) checked.set(key, (checked.get(key) ?? 0) + 1);
  }
  // A single note can supply both names without a separate catalogue.
  // Require explicit delimiters on all four mentions in that case.
  let choice: LinkNode[] = [];
  for (const row of shortlist) {
    if (names.match(lead, row) !== 'both') continue;
    if (!anchors.some((pin) => names.match(pin, row) === 'both' && consistent([lead, pin, row])))
      continue;
    if (choice.length) return [];
    choice = [row];
  }
  if (codes.size < 2) return choice;
  const pinned = new Set(seeds);
  function ends(pin: LinkNode) {
    const topics = new Set(
      terms(pin).filter((t) => !query.has(t) && !reference(t) && (frequency.get(t) ?? 0) <= 4),
    );
    const result = new Map<string, End[]>();
    for (const [row, keys] of codes) {
      if (row !== pin && (pinned.has(row) || row.page === pin.page)) continue;
      const clues = new Set(
        terms(row).filter(
          (t) => topics.has(t) && !names.fragment(pin, t) && !names.fragment(row, t),
        ),
      );
      const named = names.match(pin, row) !== undefined;
      if (row !== pin && !named && clues.size < 2) continue;
      for (const key of keys) {
        // A third hit outside the shortlist or an incomplete token could
        // hide another candidate for this end of the join.
        if (checked.get(key) !== frequency.get(key)) continue;
        const group = result.get(key) ?? [];
        group.push({ row, clues, named });
        result.set(key, group);
      }
    }
    return result;
  }

  const left = ends(lead);
  if (!left.size) return choice;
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
      if (a.named || b.named) {
        if (!consistent([lead, ...path, anchor])) continue;
        if (a.row === lead && !names.grounded(lead)) continue;
        if (b.row === anchor && !names.grounded(anchor)) continue;
      }
      // A shared template is not two independent pieces of evidence.
      if (
        (a.row !== lead && !a.named && ![...a.clues].some((t) => !b.clues.has(t))) ||
        (b.row !== anchor && !b.named && ![...b.clues].some((t) => !a.clues.has(t)))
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
