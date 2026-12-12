import { delimiters, uncertainName } from './alias-cues.js';
import { isSubject } from '../storage/recall-query.js';
import { linkBody, noise } from './context-terms.js';
import type { LinkNode } from './link-rank.js';

// Preserve the name as written. A segmented title can look like two
// independent clues, even when another edition only shares its prefix.
const quotes = /["'「『《“‘]\p{Script=Han}{2,12}["'」』》”’]/gu;

export function quotedNames(body: string) {
  return Array.from(body.matchAll(quotes), (m) => m[0])
    .filter((s) => delimiters[s[0]!] === s.at(-1))
    .map((s) => s.slice(1, -1));
}

export function eligibleTitle(name: string, question: string) {
  return (
    !question.includes(name) &&
    isSubject(name) &&
    !noise.has(name) &&
    !/^(?:待定|暂无|未定|未知|保密|不详|无名|默认|取消|完成|备注|测试|其他|已完成|未完成)$/u.test(
      name,
    )
  );
}

// The other occurrence may be unquoted only when it has independent
// boundaries. In particular, neither a longer quoted title nor an embedded
// substring can be inferred from the words supplied by the segmenter.
function bare(body: string, name: string, i: number) {
  const stack: string[] = [];
  for (const char of body.slice(0, i)) {
    if (char === stack.at(-1)) stack.pop();
    else if (delimiters[char]) stack.push(delimiters[char]);
  }
  if (stack.length) return false;
  return (
    /(?:^|[\s,.;:!?、。]|叫|叫作|叫做|名为|记作|写着|写的|填的|的是|标为|代号|编号|标签|这份|这张|那份|那张|给|把|将|用|按|是|的)$/u.test(
      body.slice(0, i),
    ) &&
    /^(?:$|[\s,.;:!?、。]|的|这一|那一|那张|这张|那份|这份|对应|归入|记在|归在|编号|归到|列在|一栏|这条|那条|一项)/u.test(
      body.slice(i + name.length),
    )
  );
}

type Names = { titles: string[]; body: string };
type Match = 'both' | 'single';

export function nameLinks(
  question: string,
  pins: LinkNode[],
  shortlist: LinkNode[],
  pool: LinkNode[],
) {
  const labels = new Map<LinkNode, Names>();
  const confirmed = new Set<string>();
  const pairs = new Map<LinkNode, Map<LinkNode, Match>>();
  const asked = question.normalize('NFKC');
  const names = new Set<string>();
  for (const row of [...pins, ...shortlist]) {
    if (!/["'「『《“‘＂＇]/u.test(row.text)) continue;
    const body = linkBody(row.text);
    const titles = quotedNames(body.slice(0, 768));
    if (!titles.length) continue;
    labels.set(row, { titles, body });
    for (const title of titles) if (eligibleTitle(title, asked)) names.add(title);
  }
  // A long glossary is not a reliable way to resolve a pair of pins.
  if (names.size && names.size <= 32) {
    const sources = new Map(pool.map((row) => [row, labels.get(row)?.body ?? linkBody(row.text)]));
    for (const name of names) {
      const found: LinkNode[] = [];
      for (const [row, body] of sources) {
        if (body.includes(name)) found.push(row);
        if (found.length > 2) break;
      }
      // A mention anywhere in the checked pool, even outside the shortlist,
      // can make the name ambiguous. Never infer corpus-wide uniqueness.
      if (found.length !== 2) continue;
      const pin = found.find((row) => pins.includes(row));
      const target = found.find(
        (row) => row !== pin && (shortlist.includes(row) || pins.includes(row)),
      );
      if (!pin || !target || pin.page === target.page) continue;
      const marked = (row: LinkNode) => labels.get(row)?.titles.includes(name);
      const usable = (row: LinkNode) => {
        const body = sources.get(row)!;
        const i = body.indexOf(name);
        if (
          i + name.length > 768 ||
          body.indexOf(name, i + 1) >= 0 ||
          uncertainName(body, i, name.length)
        )
          return false;
        return marked(row) || bare(body, name, i);
      };
      if (!usable(pin) || !usable(target)) continue;
      // A register entry may already have been shown. Its title still
      // needs the same independent confirmation as an unseen entry.
      if (pins.includes(target)) {
        confirmed.add(name);
        continue;
      }
      const links = pairs.get(pin) ?? new Map<LinkNode, Match>();
      if (links.get(target) !== 'both')
        links.set(target, marked(pin) && marked(target) ? 'both' : 'single');
      pairs.set(pin, links);
    }
  }
  return {
    grounded: (row: LinkNode) =>
      !labels.get(row)?.titles.some((t) => !asked.includes(t) && !confirmed.has(t)),
    match: (pin: LinkNode, target: LinkNode) => pairs.get(pin)?.get(target),
    fragment: (row: LinkNode, word: string) =>
      labels.get(row)?.titles.some((title) => title.includes(word)),
  };
}
