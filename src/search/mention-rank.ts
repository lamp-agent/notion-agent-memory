import { alternate, isSubject } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';
import { noise, subjectTerms, withoutLabel } from './context-terms.js';
import { paragraphPattern } from './paragraph-match.js';

const maxTopics = 16;

// A compound unfamiliar to the segmenter can become a run of single
// characters, all discarded by subjectTerms. Recover disjoint pairs only
// within such runs, attaching a trailing singleton to the preceding pair.
function* hanFragments(question: string) {
  for (const run of question.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const singles: string[] = [];
    for (const word of [...tokenize(run), '']) {
      if (/^\p{Script=Han}$/u.test(word) && isSubject(word)) {
        singles.push(word);
        continue;
      }
      // No more than two votes from one unsegmented span.
      for (let i = 0; i < 4 && i + 1 < singles.length; i += 2) {
        const part = singles.slice(i, singles.length === i + 3 ? i + 3 : i + 2).join('');
        if (isSubject(part) && !noise.has(part)) yield part;
      }
      singles.length = 0;
    }
  }
}

// When tracing a name the repeated phrase is already compulsory.
export function questionTopics(question: string | undefined, phrase = '') {
  if (!question) return [];
  const name = phrase.normalize('NFKC').toLowerCase().trim();
  const normalized = question.normalize('NFKC').toLowerCase();
  // A Han name can share a segment with the next word. Keep a separator
  // when removing it so characters on opposite sides cannot join.
  let text = normalized;
  if (/\p{Script=Han}/u.test(name)) {
    const literal = paragraphPattern(name);
    text = normalized.replace(new RegExp(literal, literal.flags + 'g'), ' ');
  }
  const seen = new Set(tokenize(phrase));
  const result: string[] = [];
  for (const word of subjectTerms(text, seen, true)) {
    const variant = alternate(word);
    if (variant && seen.has(variant)) continue;
    result.push(word);
    seen.add(word);
    if (result.length === maxTopics) return result;
  }
  // Keep recognized words first and cap the contribution from fragments.
  const limit = Math.min(maxTopics, result.length + 4);
  for (const part of hanFragments(text)) {
    if (name.includes(part) || result.some((term) => term.includes(part))) continue;
    result.push(part);
    if (result.length === limit) break;
  }
  return result;
}

export type MentionTopics =
  string[] | { question: string[]; anchor: string[]; identifiers: string[] };

const maxIdentifiers = 8;
const conversational =
  /^(?:yes|yeah|yep|hey|okay|thanks?|sure|wow|nice|glad|great|no|so|oh|好吧|谢谢|好的|哈哈|不错|收到)$/u;

// A lone letter has little value. Retain it only with a neighboring
// designator, such as "B wing", "C组" or "区 D".
function designator(body: string, offset: number) {
  const letter = body[offset]!;
  const after = body.slice(offset + 1);
  const suffix = /^[ -]?\p{Script=Han}/u.exec(after)?.[0];
  if (suffix) return letter + suffix;
  const prefix = /\p{Script=Han}[ -]?$/u.exec(body.slice(0, offset))?.[0];
  if (prefix) return prefix + letter;
  if (letter === 'A' || letter === 'I') return;
  const noun = /^[ -]([a-zA-Z]{3,30})\b/u.exec(after)?.[1]?.toLowerCase();
  if (noun && isSubject(noun) && !noise.has(noun))
    return body.slice(offset, offset + 2 + noun.length);
}

function anchorVariant(word: string) {
  // A short noun in a note can be plural in a later list.
  if (/^[a-z]{3}$/u.test(word) && !/(?:[sxzy]|sh|ch)$/u.test(word)) return word + 's';
  return alternate(word);
}

export function mentionTopics(question: string | undefined, phrase: string): string[];
export function mentionTopics(
  question: string | undefined,
  phrase: string,
  anchorQuote?: string,
): MentionTopics;
export function mentionTopics(
  question: string | undefined,
  phrase: string,
  anchorQuote?: string,
): MentionTopics {
  const query = questionTopics(question, phrase);
  if (!anchorQuote) return query;

  const literal = paragraphPattern(phrase);
  const body = withoutLabel(anchorQuote.normalize('NFKC')).replace(
    new RegExp(literal, literal.flags + 'g'),
    '\n',
  );
  const normalizedQuestion = question?.normalize('NFKC') ?? '';
  const seen = new Set([...tokenize(phrase), ...tokenize(normalizedQuestion), ...query]);
  const identifiers: string[] = [];
  const anchor: string[] = [];
  function add(raw: string, target: string[]) {
    const word = raw.toLowerCase();
    const variant = anchorVariant(word);
    if (
      !isSubject(word) ||
      noise.has(word) ||
      conversational.test(word) ||
      seen.has(word) ||
      (variant && seen.has(variant)) ||
      (target === identifiers &&
        /[ _-]|\p{Script=Han}/u.test(word) &&
        paragraphPattern(word).test(normalizedQuestion))
    )
      return;
    seen.add(word);
    target.push(word);
  }

  // Preserve case until names and letter codes have been identified.
  // Scan these separately so incidental prose cannot consume their slots.
  for (const match of body.matchAll(
    /(?<![\p{Script=Latin}\p{M}\p{N}_])[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*(?![\p{Script=Latin}\p{M}\p{N}_])/gu,
  )) {
    const raw = match[0];
    if (/^[A-Z]$/u.test(raw)) {
      const pair = designator(body, match.index);
      if (pair) add(pair, identifiers);
    } else if (
      /^[A-Z][a-zA-Z]{1,29}$/u.test(raw) ||
      (raw.length <= 24 && /[a-zA-Z]/u.test(raw) && /[0-9]/u.test(raw))
    ) {
      add(raw, identifiers);
      // Do not count an isolated prefix of a compound code as a second link.
      if (raw.includes('-')) for (const part of tokenize(raw)) seen.add(part);
    }
    if (identifiers.length === maxIdentifiers) break;
  }
  for (const word of subjectTerms(body, seen)) {
    add(word, anchor);
    if (anchor.length === maxTopics) break;
  }
  const limit = Math.min(maxTopics, anchor.length + 4);
  for (const part of hanFragments(body)) {
    if (anchor.length === limit) break;
    if (!anchor.some((word) => word.includes(part))) add(part, anchor);
  }
  return { question: query, anchor, identifiers };
}

// Require the same spelling in both representations. Hidden link targets and
// generated Markdown cannot promote an otherwise unrelated paragraph.
export function mentionScore(topics: MentionTopics) {
  function concepts(
    words: string[],
    weight: number,
    variant?: (word: string) => string | undefined,
  ) {
    return words.map((word) => {
      const other = variant?.(word);
      return { weight, forms: (other ? [word, other] : [word]).map(paragraphPattern) };
    });
  }
  const question = concepts(Array.isArray(topics) ? topics : topics.question, 1, alternate);
  const links = Array.isArray(topics)
    ? []
    : [...concepts(topics.anchor, 2, anchorVariant), ...concepts(topics.identifiers, 3)];
  function count(groups: typeof question, original: string, displayed: string) {
    let score = 0;
    for (const { weight, forms } of groups) {
      if (
        forms.some(
          (form) => form.test(original) && (original === displayed || form.test(displayed)),
        )
      )
        score += weight;
    }
    return score;
  }
  return (plain: string, rendered: string) => {
    const original = plain.normalize('NFKC');
    const displayed = plain === rendered ? original : rendered.normalize('NFKC');
    const score = count(question, original, displayed);
    if (!links.length) return score;
    const plainBody = withoutLabel(original);
    return (
      score + count(links, plainBody, original === displayed ? plainBody : withoutLabel(displayed))
    );
  };
}
