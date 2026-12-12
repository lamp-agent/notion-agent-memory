import { isSubject } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';

export const noise = new Set(
  `like just also one some any other there here more much very all each out off into only get got over
  not her him his she than back still will them then but our been after before last now about both through
  too well going want know really great good think looks would should could
  这个 那个 可以 因为 所以 我们 他们 你们 已经 还是 还有 现在 如果 今天 昨天 明天 不要 一个 一下 需要`.split(
    /\s+/u,
  ),
);

export function withoutLabel(text: string) {
  // Repeated transcript labels are not topical links between statements.
  return text.replace(/^[\p{L}\p{M}\d_. -]{1,48}[:：]\s*/u, '');
}

// A time or ratio does not introduce a speaker. Use the same body for
// tokenizing link clues and checking whole identifiers in the original.
export function linkBody(text: string) {
  return withoutLabel(text.normalize('NFKC').replace(/(?<=\p{Nd}):(?=\p{Nd})/gu, ' '));
}

export function terms(text: string, excluded: ReadonlySet<string>, includeCodes = false) {
  return subjectTerms(withoutLabel(text), excluded, includeCodes);
}

export function subjectTerms(text: string, excluded: ReadonlySet<string>, includeCodes = false) {
  return new Set(
    tokenize(text).filter(
      (t) =>
        isSubject(t) &&
        !noise.has(t) &&
        !excluded.has(t) &&
        (/^(?:[\p{Script=Han}]{2,12}|[\p{L}\p{M}]{3,30})$/u.test(t) ||
          (includeCodes && /^(?=.*[a-z])(?=.*[0-9])[a-z0-9]{2,24}$/u.test(t))),
    ),
  );
}
