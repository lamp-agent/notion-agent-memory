import type { SearchHit } from '../storage/retrieval.js';
import { alternate } from '../storage/recall-query.js';
import { retrievalExcerptLength } from '../storage/segmenter.js';
import { eligibleParagraph } from '../service/compact-recovery.js';
import { label } from './speaker-label.js';
import { terms } from './context-terms.js';
import { untrustedEnvelope } from '../security/memory-trust.js';

// A code or a distinctive word can connect a decision to its definition
// even if the person asking the question never saw that word.
function concepts(hit: SearchHit, query: ReadonlySet<string>) {
  const words = terms(hit.excerpt, query, true);
  const result = new Set<string>();
  for (const word of words) {
    const other = alternate(word);
    result.add(other && other < word ? other : word);
  }
  return result;
}

function overlap(a: Set<string>, b: Set<string>) {
  let score = 0;
  for (const word of a)
    if (
      b.has(word) &&
      !/^(?:wow|hey|yes|yeah|yep|thanks?|really|nice|glad|sure|sounds?|awesome|very|much|amazing|cool|love|happy|哈哈|谢谢|挺好|不错|好的)$/u.test(
        word,
      )
    )
      score += /\d/u.test(word) ? 4 : 1;
  return score;
}

const definition =
  /\b(?:means?|represents?|refers? to|stands? for|called|code for|short for|is the|is a)\b|指的是|代表|表示|就是|简称|代号|意思是|叫做/u;
const reason = /\b(?:why|reason|cause)\b|原因|为何|为什么|缘故|怎么会/u;
const decision =
  /\b(?:instead|switched|changed|settled|finally)\b|改成|改在|改为|换成|最终|最后定/u;

export type Link = { hit: SearchHit; score: number; requires?: string };

// Only traverse two continuous, visible siblings of a topical hit. A pair
// repeating a new term may also explain a list of options in the preceding
// paragraph. Its far end cannot be offered on the strength of an unseen link.
export function contextLinks(
  lead: SearchHit,
  window: ReadonlyMap<number, SearchHit>,
  query: string,
  excluded: ReadonlySet<string>,
): Link[] {
  const links: Link[] = [];
  const acceptable = (h: SearchHit | undefined): h is SearchHit =>
    !!h &&
    !!eligibleParagraph(h) &&
    h.excerpt.length < retrievalExcerptLength &&
    h.page_id === lead.page_id &&
    h.content_hash === lead.content_hash &&
    h.scope === lead.scope &&
    h.data_source_id === lead.data_source_id &&
    !untrustedEnvelope(h.excerpt, h.url).warnings.length;
  // Names in greetings frequently recur in otherwise unrelated replies.
  const eligible = new Map<number, SearchHit>([[0, lead]]);
  for (const direction of [-1, 1]) {
    for (const step of [direction, direction * 2]) {
      const hit = window.get(step);
      if (!acceptable(hit)) break;
      eligible.set(step, hit);
    }
  }
  const omit = new Set(excluded);
  for (const turn of eligible.values()) {
    const name = label(turn);
    if (name) for (const word of name.split(/\s+/u)) omit.add(word);
  }
  const root = concepts(lead, omit);
  for (const direction of [-1, 1]) {
    const one = eligible.get(direction);
    if (!one) continue;
    const center = concepts(one, omit);
    const two = eligible.get(2 * direction);
    const far = two && concepts(two, omit);
    const pair = far ? overlap(center, far) : 0;
    const shared = overlap(root, center);
    const cause = direction < 0 && reason.test(query) && decision.test(lead.excerpt);
    if (!shared && !cause && !(direction > 0 && pair >= 2)) continue;
    // A lone shared word in two asides isn't a sufficient reason to
    // expand the window. Require an explanation or a second connection.
    if (
      shared === 1 &&
      !pair &&
      !cause &&
      !definition.test(one.excerpt) &&
      !definition.test(lead.excerpt)
    )
      continue;
    const score = shared + Number(cause) + (pair >= 2 ? 4 : pair);
    links.push({ hit: one, score });
    // A distant paragraph sharing just one word with the middle turn
    // should also refer back to the lead, not drift to another subject.
    if (two && far && (pair >= 2 || (pair && overlap(root, far))))
      links.push({ hit: two, score: score * 0.9, requires: one.chunk_id });
  }
  return links;
}
