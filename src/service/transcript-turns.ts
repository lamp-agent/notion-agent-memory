import { questionTopics } from '../search/mention-rank.js';
import { paragraphPattern } from '../search/paragraph-match.js';
import { named, prefix, turnLabel } from '../search/speaker-label.js';
import { alternate, recallQuery } from '../storage/recall-query.js';
import type { ExpansionRow } from '../storage/retrieval.js';
import { createFocusLocator } from '../storage/segmenter.js';
import { locateLinePreview, locateOverviewPreview } from './line-preview.js';
import { protectParagraph } from './native-paragraph.js';

type Row = ExpansionRow & { original?: string };
export type TurnWindow = { chunk_id: string; start: number; end: number; text: string };

// A preview may begin or end mid-line. Check the complete source separately.
export function conversation(text: string) {
  const names = new Set<string>();
  let labeled = 0;
  for (const line of text.split('\n')) {
    const who = turnLabel(line);
    if (!who) continue;
    names.add(who);
    if (++labeled >= 3 && names.size >= 2) return true;
  }
  return false;
}

// Keep both units. Preview ranges use UTF-16 but verified quotes use code points.
// A trailing LF is a terminator. Never cross an unlabeled continuation line.
export function dialogueLines(text: string, allowSpacing = false) {
  const parts = [];
  const names = new Set<string>();
  let start = 0,
    offset = 0;
  const source = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = source.split('\n');
  if (lines.length > 256) return;
  for (const line of lines) {
    // Blank separators carry no utterance. Keep their original bytes and
    // positions if a deeper window spans them. Never skip unlabelled prose.
    if (allowSpacing && !line.trim()) {
      start += line.length + 1;
      offset += [...line].length + 1;
      continue;
    }
    const who = turnLabel(line);
    if (!who) return;
    names.add(who);
    const end = start + line.length,
      limit = offset + [...line].length;
    parts.push({
      start,
      end,
      offset,
      limit,
      who,
      body: line.replace(prefix, '').normalize('NFKC'),
    });
    start = end + 1;
    offset = limit + 1;
  }
  if (parts.length >= 3 && names.size >= 2) return { parts, names };
}

export function dialogueTopics(question: string) {
  return questionTopics(question).map((word) => {
    const variant = alternate(word);
    const patterns = [paragraphPattern(word), ...(variant ? [paragraphPattern(variant)] : [])];
    return { word, matches: (body: string) => patterns.some((p) => p.test(body)) };
  });
}

// Protect an independent conversation containing a question topic. A speaker's
// name alone does not count as a topic, and names are local to their own block.
export function indirectDialogue(question: string, texts: string[]) {
  if (!texts.length) return false;
  const terms = dialogueTopics(question);
  return texts.every((text) => {
    const chat = dialogueLines(text);
    if (!chat) return false;
    const subjects = terms.filter((t) => !chat.names.has(t.word));
    return subjects.length > 0 && !chat.parts.some((l) => subjects.some((t) => t.matches(l.body)));
  });
}

function candidates(
  row: Row,
  digest: string,
  overview: boolean,
  locate: ReturnType<typeof createFocusLocator>,
  query: string,
  terms: ReturnType<typeof dialogueTopics>,
  progressive: boolean,
  retained?: TurnWindow,
) {
  const body = row.text;
  if (body !== row.original) return [];
  const shown = (overview ? locateOverviewPreview : locateLinePreview)(body, digest, locate);
  if (!shown) return [];
  const chat = dialogueLines(body, progressive);
  if (!chat) return [];
  const { parts, names } = chat;
  const subjects = terms.filter((t) => !names.has(t.word));
  if (!subjects.length) return [];
  const speakers = new Set([...names].filter((who) => named(query, who)));
  const covered = parts.map((l) => l.start >= shown.start && l.end <= shown.end);
  const touches = parts.map((l) => l.start < shown.end && l.end > shown.start);
  const matches = parts.map((l) => subjects.reduce((n, t) => n + Number(t.matches(l.body)), 0));
  const containsTopic = matches.some((m, i) => m && touches[i]);
  const centers = [];
  for (const [i, line] of parts.entries()) {
    if (covered[i]) continue;
    const nearby = touches[i - 1] || touches[i + 1];
    const direct = matches[i]!;
    if (!direct && !(containsTopic && (touches[i] || nearby))) continue;
    // Prefer a direct match or a clipped turn. A named speaker breaks close
    // ties, but cannot make an unrelated conversation eligible.
    const score =
      direct * 3 +
      (touches[i] ? 3 : nearby ? 1 : 0) +
      (speakers.has(line.who) ? 2 : 0) +
      (matches[i - 1] || matches[i + 1] ? 1 : 0);
    centers.push({ score, a: i, b: i });
  }
  function window(a: number, b: number): TurnWindow | undefined {
    const first = parts[a],
      last = parts[b];
    if (!first || !last || (a === 0 && b === parts.length - 1) || last.end - first.start > 3072)
      return;
    // Once a window reaches a complete line already shown in an overview,
    // stop in that direction instead of spending the budget on it again.
    if (overview && (covered[a] || covered[b])) return;
    const raw = body.slice(first.start, last.end);
    const text = protectParagraph({ ...row, text: raw, original: raw });
    if (text) return { chunk_id: row.chunk_id, text, start: first.offset, end: last.limit };
  }
  if (retained) {
    // Resume only an exact line interval on this same validated snapshot.
    const a = parts.findIndex((line) => line.offset === retained.start);
    const b = parts.findIndex((line) => line.limit === retained.end);
    if (a < 0 || b < a || window(a, b)?.text !== retained.text) return [];
    return [{ a, b, score: 0, window, id: row.chunk_id }];
  }
  // One very long utterance need not rule out a short reply on the same page.
  return centers
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((c) => ({ ...c, window, id: row.chunk_id }));
}

export function transcriptTurns(
  question: string,
  previews: { row: Row; digest: string; overview: boolean }[],
  fits: (items: TurnWindow[]) => boolean,
  limit = 8,
  retained?: readonly TurnWindow[],
) {
  const result = retained ? [...retained] : [];
  if (!previews.length || limit <= 0) return result;
  const locate = createFocusLocator(recallQuery(question).terms);
  const query = question.normalize('NFKC').toLowerCase();
  const terms = dialogueTopics(question);
  const previous = new Map(result.map((part) => [part.chunk_id, part]));
  const options = previews
    .flatMap(({ row, digest, overview }) =>
      candidates(
        row,
        digest,
        overview,
        locate,
        query,
        terms,
        !!retained,
        previous.get(row.chunk_id),
      ),
    )
    .sort((a, b) => b.score - a.score);
  // Cover distinct conversations before expanding context in either direction.
  const chosen = result.map((part) => options.find((opt) => opt.id === part.chunk_id));
  const used = new Set(previous.keys());
  for (const choice of options) {
    if (result.length >= limit) break;
    if (used.has(choice.id)) continue;
    const part = choice.window(choice.a, choice.b);
    if (!part || !fits([...result, part])) continue;
    result.push(part);
    chosen.push(choice);
    used.add(choice.id);
  }
  for (let pass = 0; pass < 5; pass++) {
    let grew = false;
    for (const [i, c] of chosen.entries()) {
      if (!c) continue;
      for (const d of [1, -1]) {
        const left = c.a + Math.min(d, 0),
          right = c.b + Math.max(d, 0);
        const part = c.window(left, right);
        if (!part || !fits(result.with(i, part))) continue;
        result[i] = part;
        c.a = left;
        c.b = right;
        grew = true;
      }
    }
    if (!grew) break;
  }
  return result;
}
