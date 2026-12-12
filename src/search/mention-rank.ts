import { alternate } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';
import { subjectTerms } from './context-terms.js';
import { paragraphPattern } from './paragraph-match.js';

// The repeated phrase is already compulsory. Only additional subject words
// from the caller's question can distinguish one mention from another.
export function mentionTopics(question: string | undefined, phrase: string) {
  if (!question) return [];
  const seen = new Set(tokenize(phrase));
  const result: string[] = [];
  for (const word of subjectTerms(question, seen, true)) {
    const variant = alternate(word);
    if (variant && seen.has(variant)) continue;
    result.push(word);
    seen.add(word);
    if (result.length === 16) break;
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
