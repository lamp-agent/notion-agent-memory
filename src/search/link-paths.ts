import { isSubject } from '../storage/recall-query.js';
import { noise } from './context-terms.js';
import type { LinkNode } from './link-rank.js';

type Edge = { next: LinkNode; key: string; strength: number };
// Admit up to three headings and six referring rows. Keep one extra
// occurrence to distinguish a common key from a list exactly at the cap.
const maxHeads = 3;
const maxSources = 6;
const maxEdges = 6;
const shortlist = 4;

type Mention = { key: string; offset: number; raw: string };

// Index Han pairs without relying on identical segmentation on both pages.
function* mentions(text: string, filter?: ReadonlyMap<string, unknown>) {
  const pattern =
    /(?=(\p{Script=Han}{2}))|[\p{Script=Latin}\p{M}0-9_]+(?:-[\p{Script=Latin}\p{M}0-9_]+)*/gu;
  for (const m of text.matchAll(pattern)) {
    const raw = m[1] ?? m[0];
    if (raw.length > 32) continue;
    const key = raw.toLowerCase();
    if (filter && !filter.has(key)) continue;
    if (!isSubject(key) || noise.has(key)) continue;
    if (!m[1] && !/^(?:\d{2,6}|(?=.*\p{L})[\p{L}\p{M}\d_-]{3,})$/u.test(raw)) continue;
    yield { key, offset: m.index, raw };
  }
}

// A phrase or a reference at a clause boundary provides stronger evidence.
// A single lowercase word, such as a verb, cannot connect two notes.
function match(body: string, m: Mention, head: string, ambiguous: boolean) {
  const tail = body.slice(m.offset + m.raw.length).toLowerCase();
  const after = head.slice(m.key.length);
  let length = 0;
  if (/^\p{Script=Han}/u.test(m.key)) {
    for (const char of after) {
      if (length >= 8 || !/^\p{Script=Han}$/u.test(char) || !tail.startsWith(char, length)) break;
      length += char.length;
    }
  } else {
    const noun = /^ ([\p{Script=Latin}]{3,24})(?![\p{L}\p{M}\p{N}_-])/u.exec(after);
    if (
      noun &&
      isSubject(noun[1]!) &&
      !noise.has(noun[1]!) &&
      tail.startsWith(noun[0]) &&
      !/^[\p{L}\p{M}\p{N}_-]/u.test(tail.slice(noun[0].length))
    )
      length = noun[0].length;
    if (!length && !/^\p{Lu}|\d/u.test(m.raw)) return 0;
  }
  if (ambiguous && !length) return 0;
  const end = /^(?:\s*[,，。！？.?!;；、”’"']|\s*$)/u.test(tail.slice(length));
  return 1 + Number(end) + Number(length > 0);
}

// A reference inside one note can be the subject at the start of another.
// Shared prefixes require a longer match. Ignore common openings and
// repeated mentions within one paragraph.
function references(query: string, bodies: Map<LinkNode, string>) {
  const asked = new Set(Array.from(mentions(query), (m) => m.key));
  const heads = new Map<string, LinkNode[]>();
  for (const [row, body] of bodies) {
    const m = mentions(body).next().value;
    if (m?.offset !== 0 || asked.has(m.key)) continue;
    const group = heads.get(m.key) ?? [];
    if (group.length <= maxHeads) group.push(row);
    heads.set(m.key, group);
  }
  const postings = new Map<string, Map<LinkNode, Mention>>();
  for (const [row, body] of bodies) {
    for (const m of mentions(body, heads)) {
      if (!m.offset || heads.get(m.key)!.length > maxHeads) continue;
      const items = postings.get(m.key) ?? new Map<LinkNode, Mention>();
      if (items.size <= maxSources && !items.has(row)) items.set(row, m);
      postings.set(m.key, items);
    }
  }
  const edges = new Map<LinkNode, Edge[]>();
  for (const [key, sources] of postings) {
    if (sources.size > maxSources) continue;
    const targets = heads.get(key)!;
    for (const next of targets) {
      const head = bodies.get(next)!.toLowerCase();
      for (const [row, m] of sources) {
        if (next.page === row.page) continue;
        const strength = match(bodies.get(row)!, m, head, targets.length > 1);
        if (!strength) continue;
        const group = edges.get(row) ?? [];
        group.push({ next, key, strength });
        edges.set(row, group);
      }
    }
  }
  for (const group of edges.values()) {
    group.sort((a, b) => b.strength - a.strength);
    group.splice(maxEdges);
  }
  return edges;
}

export function linkedPath(
  question: string,
  seeds: LinkNode[],
  ranked: LinkNode[],
  content: (text: string) => string,
  topical: (row: LinkNode) => number,
) {
  // The first four already have priority. Only search for a lower-ranked clue.
  if (ranked.length <= shortlist) return [];
  const bodies = new Map<LinkNode, string>();
  for (const row of [...seeds, ...ranked]) {
    bodies.set(row, content(row.text).replace(/^[\s“‘"'《「(（]+/u, ''));
  }
  const edges = references(question.normalize('NFKC'), bodies);
  const relevance = new Map<LinkNode, number>();
  function focus(row: LinkNode) {
    const known = relevance.get(row);
    if (known !== undefined) return known;
    const score = Math.min(1, topical(row));
    relevance.set(row, score);
    return score;
  }
  const visible = new Set(seeds);
  const early = new Set(ranked.slice(0, shortlist));
  let best = 0;
  let bundle: LinkNode[] = [];
  // Both ends need a phrase or a clause boundary. The middle of a
  // four-page chain may be a shorter name. Require independent support
  // from a pinned page, the question and a promising new passage.
  function walk(path: LinkNode[], keys: string[], strength: number, last: number) {
    if (path.length >= 3 && last >= 2 && path.some((r) => visible.has(r))) {
      const extra = path.filter((r) => !visible.has(r));
      const relevant = path.reduce((sum, r) => sum + focus(r), 0);
      if (
        relevant > 0 &&
        extra.some((r) => early.has(r) || focus(r) === 1) &&
        extra.some((r) => !early.has(r))
      ) {
        const score = strength + 2 * relevant + extra.filter((r) => early.has(r)).length;
        if (score > best) {
          best = score;
          // A weak query match confined to an already visible paragraph
          // can pull in an unrelated set of names. Require a direct match
          // in a new passage or a full unit of topic support. If the best
          // path fails, keep the normal order instead of trying weaker ones.
          bundle = relevant >= 1 || extra.some((r) => focus(r) > 0) ? extra : [];
        }
      }
    }
    if (path.length === 4) return;
    for (const edge of edges.get(path.at(-1)!) ?? []) {
      if (path.length === 1 && edge.strength < 2) continue;
      if (!keys.includes(edge.key) && !path.some((n) => n.page === edge.next.page))
        walk([...path, edge.next], [...keys, edge.key], strength + edge.strength, edge.strength);
    }
  }
  for (const row of edges.keys()) walk([row], [], 0, 0);
  return bundle;
}
