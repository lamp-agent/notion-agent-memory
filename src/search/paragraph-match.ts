// A name or code can sit next to Han text without a space. On Latin
// and numeric edges reject partial words (for example Q72 inside Q720).
const edge = /[\p{Script=Latin}\p{N}\p{M}_]/u;
const normalize = (value: string) => value.normalize('NFKC');

export function validFind(value: string) {
  return (
    value.length <= 128 &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
    (value.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2
  );
}

// Callers scoring several terms can normalize a paragraph once.
export function paragraphPattern(value: string) {
  const term = normalize(value).trim();
  const letters = [...term];
  const start = edge.test(letters[0]!) ? '(?<!' + edge.source + ')' : '';
  const end = edge.test(letters.at(-1)!) ? '(?!' + edge.source + ')' : '';
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(start + literal + end, 'iu');
}

export function paragraphMatcher(value: string) {
  const pattern = paragraphPattern(value);
  return (text: string) => pattern.test(normalize(text));
}
