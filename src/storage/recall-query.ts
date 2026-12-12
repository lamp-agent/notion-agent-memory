import { literalIdentifier, matchExpression, tokenize } from './segmenter.js';

// Question scaffolding can otherwise outrank the only subject match on a small
// personal index. Preserve the complete phrase and keep literal lookups intact.
const filler = new Set(
  `a an the and or of to for in on at by from with about as that this these those
  i me my mine we our you your it its he she they their
  is am are was were be been being do does did have has had can could would should
  what what's which who where when why how
  我 我的 我们 我们的 你 你的 的 是 了 在 和 与 吗 呢 啊 什么 哪 哪个 哪些 哪里
  怎么 如何 为什么 请问 请 问 的是 是什么`.split(/\s+/),
);

export function isSubject(term: string) {
  return !filler.has(term.replaceAll('’', "'"));
}

// Keep inflections conservative. Do not stem identifiers, numbers or short tokens.
export function alternate(term: string) {
  if (!/^[a-z]{4,}$/.test(term) || /(?:us|is|ss|news)$/.test(term)) return;
  if (term.endsWith('ies')) return term.slice(0, -3) + 'y';
  if (/(?:ch|sh|ss|x|z)es$/.test(term)) return term.slice(0, -2);
  if (term.endsWith('s')) return term.slice(0, -1);
  if (/[^aeiou]y$/.test(term)) return term.slice(0, -1) + 'ies';
  return term + (/(?:ch|sh|x|z)$/.test(term) ? 'es' : 's');
}

export function recallQuery(query: string) {
  const tokens = tokenize(query);
  const subjects = new Set(tokens.filter(isSubject));
  if (tokens.length < 2 || tokens.length > 64 || !subjects.size || literalIdentifier(query.trim()))
    return { terms: tokens, expression: matchExpression(query) };
  const terms = new Set(subjects);
  for (const word of subjects) {
    const other = alternate(word);
    if (other) terms.add(other);
  }
  const clauses = new Set([tokens.join(' '), ...terms]);
  // Reward adjacent concepts without turning separated words into a false phrase.
  for (const [i, word] of tokens.entries()) {
    const next = tokens[i + 1];
    if (next && subjects.has(word) && subjects.has(next)) clauses.add(word + ' ' + next);
  }
  const expression = [...clauses]
    .map((term) => '"' + term.replaceAll('"', '""') + '"')
    .join(' OR ');
  return { terms: [...terms], expression };
}
