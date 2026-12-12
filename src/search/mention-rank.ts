import { alternate, isSubject } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';
import { noise, subjectTerms } from './context-terms.js';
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

// The repeated phrase is already compulsory. Only additional subject words
// from the caller's question can distinguish one mention from another.
export function mentionTopics(question: string | undefined, phrase: string) {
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

// Require the same spelling in both representations. Hidden link targets and
// generated Markdown cannot promote an otherwise unrelated paragraph.
export function mentionScore(topics: string[]) {
  const concepts = topics.map((word) => {
    const variant = alternate(word);
    return (variant ? [word, variant] : [word]).map(paragraphPattern);
  });
  return (plain: string, rendered: string) => {
    const original = plain.normalize('NFKC');
    const displayed = plain === rendered ? original : rendered.normalize('NFKC');
    let score = 0;
    for (const forms of concepts) {
      if (
        forms.some(
          (form) => form.test(original) && (original === displayed || form.test(displayed)),
        )
      )
        score++;
    }
    return score;
  };
}
