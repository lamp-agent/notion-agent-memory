import { paragraphMatcher, paragraphPattern, validFind } from './paragraph-match.js';
import { isSubject } from '../storage/recall-query.js';
import { noise, terms } from './context-terms.js';

type Source = { id: string; text: string };
type Name = Source & { find: string; priority: number };

// A name can appear for the first time in the answer to a topical question.
// Keep its exact spelling and source. Do not join pieces of adjacent excerpts.
// Match the relationship first. The value is parsed separately so the name
// is not lowercased along with the surrounding English words.
const naming = [
  /(?:改名(?:为|叫|成)?|更名(?:为|叫)?|改叫|现称|现名|新代号|新名字|改用代号|取名|命名|起名|代号|别名|名字|叫做|简称|绰号|存成|记作|名为|标着|写着|叫它|叫(?!声|喊|卖|嚷|唤|醒|过|人|好|来|上))(?:为|是|叫|作)?[\t :：=]*/gu,
  /\b(?:renamed(?: it| them)?(?: from [^,.!?:;]{1,48}? to| to)?|now (?:called|known as)|new (?:name|code)|code[ -]?name|nicknamed|nickname|labelled|labeled|known (?:to [^,.!?:;]{1,32}? )?as|goes by|named(?: it| them)?|call(?:s|ed)? (?:it|them)|called|short for|alias|(?:filed|saved|listed|stored) (?:(?:it|them) |(?:the|our|this) (?:[\p{L}-]{1,20} ){1,3})?(?:as|under)|marked|tagged|registered as|under the (?:label|name))\b(?:\s+is\b)?[\t :：=]*/giu,
];
const current = /^(?:改名|更名|改叫|新代号|新名字|改用|现名|现称|renamed|now |new )/iu;
const tentative =
  /建议|打算|可能|提议|提案|考虑|拟|准备|候选|如果|假如|要不要|计划|备选|暂定|未定|从未|不再|不要|不是|没有|取消|作废|弃用|停用|\b(?:not|no longer|never|instead of|rejected|retired|obsolete|cancelled|suggested?|consider(?:ed|ing)?|might|would|could|should|may|proposal|proposed|pending|will|planned|perhaps|tentativ\w*|if|maybe|was going to)\b|n['’]t\b/iu;
const outdated =
  /以前|过去|当年|曾经|原先|原来|原本|一度|旧|从前|曾|原名|\b(?:old|former(?:ly)?|previous(?:ly)?|originally|once|used to)\b/iu;
const revoked =
  /^(?:已|现已|正式|后来)?(?:废弃|失效|作废|撤销|不用了|取消|停用|弃用|被否决|不再使用|暂未确定)|^(?:(?:is|was|has been|got)\s+)?(?:retired|rejected|obsolete|withdrawn|cancelled|no longer|a proposal)\b/iu;
export const delimiters: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
  '《': '》',
};
const latinName =
  /^(?:[\p{Lu}\d][\p{Script=Latin}\p{M}\d’'-]*)(?: [\p{Lu}\d][\p{Script=Latin}\p{M}\d’'-]*){0,3}/u;

function extract(tail: string) {
  const end = delimiters[tail[0] ?? ''];
  if (end) {
    const close = tail.indexOf(end, 1);
    if (close < 3 || close > 65) return;
    const word = tail.slice(1, close);
    if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ’'.-]*$/u.test(word)) return;
    return { word, rest: tail.slice(close + 1) };
  }
  const word =
    /^[\p{Script=Han}]{2,8}(?=$|[，。；！、,;!.\s])/u.exec(tail)?.[0] ?? latinName.exec(tail)?.[0];
  if (!word || /[-'’]$/u.test(word)) return;
  return { word, rest: tail.slice(word.length) };
}

// Bound all grammatical checks to the same clause. An old and a new name
// often occur on opposite sides of a comma in the same paragraph.
function prefix(text: string, index: number) {
  return text
    .slice(0, index)
    .split(/[，。；！？,;.!?]/u)
    .at(-1)!;
}

function excluded(find: string, question: string) {
  const lower = find.normalize('NFKC').toLowerCase();
  return (
    !validFind(find) ||
    find.length > 64 ||
    find.trim() !== find ||
    !isSubject(lower) ||
    noise.has(lower) ||
    !/[\p{L}]/u.test(lower) ||
    /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|yes|no|the|we|i|待定|暂无|未定|未知|保密|不详)$/u.test(
      lower,
    ) ||
    paragraphMatcher(find)(question)
  );
}

function conditional(rest: string) {
  const sentence = rest.split(/[。；.;!?！？]/u, 1)[0]!;
  return /(?:待批|待确认|待定|提案|考虑中|尚未|未通过|未批准|未生效|暂未|被驳回|没有通过|被否决)|\b(?:if|unless|subject to|pending|proposed|proposal|awaiting|not approved|not final|rejected|withdrawn|on hold)\b/iu.test(
    sentence,
  );
}

function suggestion(text: string, index: number, before: string) {
  if (tentative.test(before) || /(?:不|未|没|并非)$/u.test(before)) return true;
  // A condition can precede the clause introducing the tentative name.
  return /(?:如果|假如|备选方案|建议|\b(?:if|proposed|suggested)\b)[^。；.!?;！？]{0,40}[，,]\s*[^，,。；.!?;！？]*$/iu.test(
    text.slice(0, index),
  );
}

// An ambiguous or withdrawn label is still useful to read, but should
// not by itself move a cross-page association ahead of other evidence.
export function uncertainName(text: string, index: number, length: number) {
  const before = prefix(text, index).replace(/[ “‘"『「《']+$/u, '');
  const after = text.slice(index + length).replace(/^[ ”’"』」》',，]*/u, '');
  return (
    suggestion(text, index, before) ||
    /(?:并非|别用|误写|曾用名|旧名|旧代号)$/u.test(before) ||
    conditional(after) ||
    revoked.test(after) ||
    /^(?:并非|不是|不对应|不属于)/u.test(after)
  );
}

function nominations(source: Source, question: string) {
  const { text } = source;
  const found: Name[] = [];
  function add(word: string, priority: number) {
    if (excluded(word, question) || !paragraphMatcher(word)(text)) return;
    found.push({ ...source, find: word, priority });
  }
  for (const pattern of naming)
    for (const match of text.matchAll(pattern)) {
      const before = prefix(text, match.index);
      const tail = text.slice(match.index + match[0].length);
      const name = extract(tail);
      if (
        !name ||
        suggestion(text, match.index, before) ||
        (!current.test(match[0]) && outdated.test(before)) ||
        (/^(?:叫|名字)/u.test(match[0]) &&
          /(?:^|[，。；\s])(?:我|他|她|你|大家)$/u.test(before.trim()) &&
          !match[0].startsWith('叫它')) ||
        /(?:或|还是|待定|已废弃|已取消|已作废|已停用|未确定|不用了)/u.test(name.word) ||
        /^\s*(?:or\b|或者|还是|或)/iu.test(name.rest) ||
        conditional(name.rest) ||
        revoked.test(name.rest.trimStart()) ||
        /^[^,.;，。；!?！？]*[?？]/u.test(name.rest)
      )
        continue;
      // Avoid treating a phone call, greeting or unnamed alternative as an alias.
      if (
        /^called\s*$/iu.test(match[0]) &&
        (/\b(?:i|we|she|he|they|you|just|also|then)\s*$/iu.test(before) ||
          /^(?:back|last|on|today|yesterday|this|at)\b/iu.test(name.rest.trimStart()))
      )
        continue;
      add(name.word, current.test(match[0]) ? 3 : 2);
    }
  // An appositive proper name or a mark drawn on a label is a weaker clue.
  // Require explicit delimiters and a nearby description of the object.
  for (const m of text.matchAll(/, +([\p{Lu}][\p{L}’-]{2,}(?: [\p{Lu}][\p{L}’-]{1,}){0,2}),/gu)) {
    const before = prefix(text, m.index);
    if (before.trim().split(/\s+/u).length >= 3 && !tentative.test(before)) add(m[1]!, 1);
  }
  for (const m of text.matchAll(
    /(?:标记|图案|标签|货签|封面|背面|盖着|画着)[^。；，！？]{0,12}?(?:一只|一枚|一个|一张|手画的)([\p{Script=Han}]{2,4})(?=[，。；！]|$)/gu,
  )) {
    if (!tentative.test(prefix(text, m.index) + m[0])) add(m[1]!, 1);
  }
  return found;
}

function retired(word: string, sources: Source[]) {
  const literal = paragraphPattern(word);
  const all = new RegExp(literal, literal.flags + 'g');
  for (const source of sources) {
    const text = source.text.normalize('NFKC');
    for (const hit of text.matchAll(all)) {
      const after = text.slice(hit.index + hit[0].length).replace(/^[ ”’"』」》',，]*/u, '');
      const before = prefix(text, hit.index).replace(/[ “‘"『「《']+$/u, '');
      if (
        /(?:没|并未|未|不|拟|提议|提案|考虑|计划|建议|\b(?:suggested|proposed|not|never|if|may|might|could|should))[^。,.?!;，！？；]{0,16}$/iu.test(
          before,
        )
      )
        continue;
      if (revoked.test(after)) return true;
      if (
        /(?:作废|取消|弃用|停用|不再使用|旧代号|旧名|曾用名|\b(?:retired|abandoned|formerly|rejected|renamed from|no longer called))$/iu.test(
          before,
        ) &&
        !conditional(after)
      )
        return true;
    }
  }
  return false;
}

const generic = new Set([
  'name',
  'named',
  'called',
  'under',
  'filed',
  'code',
  'known',
  'now',
  'marked',
  'label',
  'changed',
  '名字',
  '名称',
  '代号',
  '叫做',
  '改名',
  '更名',
]);

// A group can contain separate discussions. Do not replace the lead's name
// solely because another selected note mentions a newer name for something else.
function connected(source: Source, question: string, primary: Source | undefined) {
  if (source === primary) return true;
  const text = source.text;
  if (
    /^(?:改名|更名|新名|现名|代号|后来改|它|这(?:个|件|份|套|批)|我(?:们)?把它|(?:now )?(?:renamed|called)\b|(?:it|they|this|these|its)\b|(?:we|i) (?:filed|saved|named|call(?:ed)?|renamed|labelled|labeled) (?:it|them)\b)/iu.test(
      text.trimStart(),
    )
  )
    return true;
  const context = question + '\n' + (primary?.text ?? '');
  return [...terms(text, generic, true)].some((t) => paragraphMatcher(t)(context));
}

export function aliasCue(question: string, sources: Source[], leadId = sources[0]?.id) {
  const primary = sources.find((s) => s.id === leadId);
  const choices: Name[] = [];
  for (const source of sources) {
    const proposed = nominations(source, question);
    if (proposed.length && connected(source, question, primary)) choices.push(...proposed);
    // Long glossaries are too ambiguous for a single automatic lookup.
    if (choices.length > 16) return;
  }
  if (!choices.length) return;
  const viable = choices.filter((c) => !retired(c.find, sources));
  const best = viable.sort((a, b) => b.priority - a.priority)[0];
  if (!best) return;
  // Order in a grouped selector carries no chronology. Never break a tie
  // between competing names using retrieval rank or position.
  const key = (s: string) => s.normalize('NFKC').toLowerCase();
  if (viable.some((c) => c.priority === best.priority && key(c.find) !== key(best.find))) return;
  return { id: best.id, find: best.find, anchor_quote: best.text };
}
