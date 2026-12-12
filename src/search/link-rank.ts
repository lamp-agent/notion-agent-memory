import { eligibleTitle, quotedNames } from './link-names.js';
import { references, referenceJoin } from './reference-join.js';
import { linkedPath } from './link-paths.js';
import { turnLabel } from './speaker-label.js';
import { aliasCue } from './alias-cues.js';
import { paragraphMatcher } from './paragraph-match.js';
import { alternate } from '../storage/recall-query.js';
import { noise, linkBody } from './context-terms.js';
import { questionTopics } from './mention-rank.js';

export interface LinkNode {
  id: string;
  page: string;
  text: string;
  neighbors: { id: string; offset: number }[];
}

function content(text: string) {
  return linkBody(text.slice(0, 768));
}
function concepts(text: string) {
  const body = content(text);
  const subjects = questionTopics(body);
  const words = new Set(subjects);
  // Segmentation can split a Chinese name differently in a reply. Use
  // overlapping pairs for matching only, not as standalone FTS clauses.
  for (const [run] of body.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...run];
    for (let i = 1; i < chars.length && words.size < 48; i++) {
      const pair = chars[i - 1]! + chars[i]!;
      if (!noise.has(pair)) words.add(pair);
    }
  }
  return { words, subjects };
}

// A small round-robin shortlist prevents a verbose first page from
// crowding out clues supplied by the other pinned pages.
export function linkTerms(question: string, nodes: LinkNode[], used: Set<string>, follow = false) {
  const excluded = concepts(question).words;
  const asked = question.normalize('NFKC');
  const lists = nodes.map((n) => {
    const body = content(n.text);
    const words = questionTopics(body).filter((t) => !excluded.has(t) && !used.has(t));
    // A title at the end of a long note may be beyond the normal topic
    // limit. Use one term from the title itself, within the same probe cap.
    for (const name of quotedNames(body)) {
      if (!eligibleTitle(name, asked)) continue;
      const term = questionTopics(name).find((t) => !used.has(t) && !excluded.has(t));
      if (!term) continue;
      const i = words.indexOf(term);
      if (i >= 0) words.splice(i, 1);
      words.unshift(term);
      break;
    }
    return words;
  });
  // Give a code introduced by a newly found paragraph a chance in the
  // second round, even when it comes after the first few words.
  if (follow)
    for (const [index, words] of lists.entries()) {
      const keys = references(linkBody(nodes[index]!.text));
      const i = words.findIndex((term) => keys.has(term));
      if (i > 0) words.unshift(...words.splice(i, 1));
    }
  const terms = new Set<string>();
  for (let i = 0; i < 16; i++) {
    for (const words of lists) {
      const word = words[i];
      if (!word) continue;
      used.add(word);
      terms.add(word);
      if (terms.size === 32) return [...terms];
    }
  }
  return [...terms];
}

// Give singular and plural forms one vote, even when both occur.
function key(term: string) {
  const other = alternate(term);
  return other && other.length < term.length ? other : term;
}

const promptWords = new Set(
  'exactly finally want decide need supposed put time someone anyone somewhere told asked says said from about 最后 具体 现在 我想 哪儿 哪种 哪位'.split(
    ' ',
  ),
);

// Look for one pair of paragraphs that address different parts of the
// question, yet share several specific clues outside it. Limit the comparison
// to 496 pairs per pass. Repeated alternatives must not consume every slot.
function complementaryPair(
  ranked: { row: LinkNode; topical: number }[],
  topics: (row: LinkNode) => string[],
  query: Set<string>,
  weight: (word: string) => number,
) {
  const shortlist = ranked
    .filter((x) => x.topical > 0)
    .slice(0, 32)
    .map(({ row }) => ({
      row,
      asked: topics(row).filter((word) => query.has(word)),
      clues: new Set(topics(row).filter((word) => !query.has(word))),
    }));
  // One rare word weighs at most 1/sqrt(2) across two paragraphs.
  // Over two units requires at least three distinct shared clues.
  let strongest = 2;
  let pair: [LinkNode, LinkNode] | undefined;
  for (const [i, a] of shortlist.entries()) {
    for (let j = 0; j < i; j++) {
      const b = shortlist[j]!;
      if (
        a.row.page === b.row.page ||
        !a.asked.some((q) => !b.asked.includes(q)) ||
        !b.asked.some((q) => !a.asked.includes(q))
      )
        continue;
      let shared = 0;
      for (const word of a.clues) if (b.clues.has(word)) shared += weight(word);
      if (shared > strongest) {
        strongest = shared;
        pair = [a.row, b.row];
      }
    }
  }
  return pair;
}

// Compute note features once per request, including across both FTS passes.
export function linkRanker(question: string, seeds: LinkNode[], checked: Iterable<LinkNode>) {
  const query = new Set([...concepts(question).words].map(key));
  const cache = new Map<string, { words: string[]; subjects: string[] }>();
  const normalize = (terms: string[]) => [
    ...new Set(terms.map(key).filter((t) => !promptWords.has(t))),
  ];
  const features = (n: LinkNode) => {
    const prev = cache.get(n.id);
    if (prev) return prev;
    const { words, subjects } = concepts(n.text);
    const primary = normalize(subjects);
    // Overlapping pairs help match names but cannot cast multiple votes
    // for a complementary passage or distinguish two copies of a template.
    const result = {
      words: words.size === subjects.length ? primary : normalize([...words]),
      subjects: primary,
    };
    cache.set(n.id, result);
    return result;
  };
  const topics = (n: LinkNode) => features(n).words;
  const anchor = seeds[0]!;
  // An already displayed sibling can establish turn-taking, without
  // supplying terms to the probes or becoming a candidate.
  const speaker = turnLabel(anchor.text);
  const dialogue =
    speaker &&
    [...checked].some((n) => {
      if (!n.neighbors.some((v) => v.id === anchor.id && Math.abs(v.offset) === 1)) return false;
      const other = turnLabel(n.text);
      return other && other !== speaker;
    });
  const first = new Set(topics(anchor));
  const alias = aliasCue(
    question,
    seeds.filter((n) => n.page === anchor.page && n.text.length <= 1024),
  );
  const named = alias && paragraphMatcher(alias.find);
  const second = seeds.find((row) => row.page !== anchor.page);
  const source = new Map(seeds.map((n) => [n.id, n]));
  const order = new Map([...new Set(seeds.map((n) => n.page))].map((p, i) => [p, i]));
  return (candidates: LinkNode[]) => {
    const frequency = new Map<string, number>();
    for (const row of [...seeds, ...candidates]) {
      for (const word of topics(row)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    }
    const weight = (t: string) =>
      Math.min(1, Buffer.byteLength(t) / 5) / Math.sqrt(frequency.get(t) ?? 1);
    const matches = (row: LinkNode, words: Set<string>) => {
      let score = 0;
      for (const word of topics(row)) if (words.has(word)) score += weight(word);
      return score;
    };
    // A repeated topic across lower-ranked pages is weak evidence unless
    // it also connects to the question or to the leading passage.
    const strength = new Map<string, number>(),
      pages = new Map<string, number>();
    for (const row of seeds) {
      const rank = order.get(row.page)!;
      const prior = 1 / (1 + rank);
      const focus = matches(row, query) + matches(row, first);
      const score = 0.6 * prior + Math.min(1.5, focus) * (0.45 + 0.55 * prior);
      strength.set(row.id, score);
      pages.set(row.page, Math.max(pages.get(row.page) ?? 0, score));
    }

    const related = new Map<string, Map<string, number>>();
    for (const seed of seeds) {
      for (const word of topics(seed)) {
        if (query.has(word)) continue;
        const links = related.get(word) ?? new Map<string, number>();
        links.set(seed.page, Math.max(links.get(seed.page) ?? 0, strength.get(seed.id)!));
        related.set(word, links);
      }
    }
    // Prefer a checked conversation over lexical overlap. A name on a
    // search hit alone cannot make it a physical reply. For ordinary notes
    // use the same soft proximity scores on both preferred pages.
    const exchange = new Map<string, number>();
    const adjacent = new Map<string, number>();
    for (const start of [anchor, second]) {
      if (!start) continue;
      for (const sign of [1, -1]) {
        for (let d = 1; d <= (start === anchor && dialogue ? 4 : 2); d++) {
          const item = candidates.find((n) =>
            n.neighbors.some((v) => v.id === start.id && v.offset === sign * d),
          );
          if (!item) continue;
          if (start === anchor && dialogue) {
            exchange.set(item.id, (d - 1) * 2 + (sign === 1 ? 0 : 1));
            continue;
          }
          if (start === anchor && d === 1 && sign === 1 && /[?？]\s*$/u.test(anchor.text))
            exchange.set(item.id, 0);
          adjacent.set(item.id, (sign === 1 ? 3 : 2.25) / (d === 1 ? 1 : 1.25));
          break;
        }
      }
    }
    // A long thread should still leave room for independent leads.
    const reserved = [...exchange.entries()].sort((a, b) => a[1] - b[1]).slice(0, 3);
    const priority = new Map(reserved);
    const base = candidates
      .map((row) => {
        const support = new Map<string, number>();
        for (const word of topics(row)) {
          for (const [page, value] of related.get(word) ?? []) {
            support.set(page, (support.get(page) ?? 0) + weight(word) * value);
          }
        }
        const byPage = [...support].sort((a, b) => b[1] - a[1]);
        const best = byPage[0]?.[1] ?? 0,
          other = byPage[1]?.[1] ?? 0;
        const page = pages.get(row.page) ?? 0;
        let near = 0;
        for (const { id, offset } of row.neighbors) {
          const seed = source.get(id)!;
          const reply =
            offset === 1 &&
            /[?？]\s*$|\b(?:asked|whether|wondering)\b|问(?:她|他|了|过|我)/iu.test(seed.text);
          const gain = reply ? 4 : offset === 1 ? 1 : offset === -1 ? 0.75 : 0.3;
          near = Math.max(near, gain * (0.35 * page + 0.65 * strength.get(id)!));
        }
        // A missing line between displayed siblings can connect both sides.
        if (row.neighbors.some((n) => n.offset === 1) && row.neighbors.some((n) => n.offset === -1))
          near += page * 1.6;
        const topical = matches(row, query);
        const local = Math.max(near, adjacent.get(row.id) ?? 0);
        const name = named?.(row.text) ? 3 : 0;
        const score = local + topical + Math.min(2, best) + Math.min(1.5, other) + name;
        // A paragraph can name both endpoints of a chain. Soften the
        // single-page cap only for support from two *other* pinned pages.
        const [left, right] = byPage.filter(([id]) => id !== row.page);
        let bridge = 0;
        if (left && right && left[1] > 2 && right[1] >= 1) {
          const distinct = (a: string, b: string) =>
            features(row).subjects.some((word) => {
              const pages = related.get(word);
              return pages?.has(a) && !pages.has(b);
            });
          if (distinct(left[0], right[0]) && distinct(right[0], left[0]))
            bridge = Math.min(4, left[1] - 2);
        }
        return { row, score, topical, bridge };
      })
      .sort((a, b) => b.score - a.score);
    // Follow evidence introduced by a likely reply. Discount links
    // confined to a single page and terms already in the question.
    const frontier = base
      .slice(0, 8)
      .map((x) => ({ ...x, words: new Set(topics(x.row).filter((w) => !query.has(w))) }));
    const pair = complementaryPair(base, (n) => features(n).subjects, query, weight);
    const ranked = base
      .map(({ row, score, bridge }) => {
        let via = 0;
        for (const next of frontier) {
          if (next.row.page === row.page) continue;
          via = Math.max(
            via,
            Math.min(1.2, matches(row, next.words)) * Math.min(1, next.score / 3),
          );
        }
        return { row, score: score + via + (pair?.includes(row) ? 4 : bridge) };
      })
      .filter((x) => x.score > 0)
      .sort(
        (a, b) =>
          (priority.get(a.row.id) ?? 8) - (priority.get(b.row.id) ?? 8) || b.score - a.score,
      )
      .map((x) => x.row);
    // Only the final packer follows chains. A protected reply can serve
    // as an anchor once it has actually fit into this result.
    function follow(replies: LinkNode[]) {
      if (dialogue) return [];
      const remaining = ranked.slice(priority.size);
      const trail = linkedPath(question, [...seeds, ...replies], remaining, content, (row) =>
        matches(row, query),
      );
      if (trail.length) return trail;
      return referenceJoin(
        seeds,
        remaining,
        (row) => features(row).subjects,
        query,
        frequency,
        question,
        candidates,
      );
    }
    return { ranked, reserved: priority.size, follow };
  };
}
