import type { RetrievalInput, RetrievalStore, SearchHit } from '../storage/retrieval.js';
import { literalIdentifier, retrievalExcerptLength, tokenize } from '../storage/segmenter.js';
import { recallQuery } from '../storage/recall-query.js';
import type { MemoryHit } from './memory-ranking.js';
import type { PageSupport, Support } from './supporting-passages.js';
import { eligibleParagraph } from '../service/compact-recovery.js';
import { personalLookup } from './passage-selection.js';
import { paired } from './support-order.js';

export interface DialoguePlan {
  offers: Support[];
  replaceable: Map<string, number>;
}

// A label in the source is a local reading cue, not an identity or a trust signal.
const prefix = /^([\p{L}][\p{L}\p{M} .’'-]{0,39})[:：]\s*(?=\S)/u;
const roles =
  /^(?:user|assistant|system|developer|bot|question|answer|note|date|title|speaker|subject|status|from|to|owner|summary|details|time|topic|location|author|project|action|name|result|description|priority|状态|发件人|收件人|负责人|主题|项目|时间|地点|内容|姓名|结果|描述|小结|用户|助手|问题|答案|备注|日期|标题)$/iu;
const question = /[?？][”’"']?\s*$/u;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
function label(h: SearchHit) {
  if (!eligibleParagraph(h) || h.excerpt.length >= retrievalExcerptLength) return;
  const name = prefix.exec(h.excerpt)?.[1]?.trim();
  return name && name.length >= 2 && !roles.test(normalize(name)) ? normalize(name) : undefined;
}
function named(query: string, name: string) {
  if (/[\p{Script=Han}]/u.test(name)) return query.includes(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{M}\\d_])' + escaped + '(?![\\p{L}\\p{M}\\d_])', 'u').test(
    query,
  );
}

export function dialogueEvidence(
  pages: readonly MemoryHit[],
  verified: readonly SearchHit[],
  original: PageSupport,
  retrieval: RetrievalStore,
  search: RetrievalInput,
): DialoguePlan | undefined {
  const query = normalize(search.query);
  if (query.length > 1024 || literalIdentifier(search.query) || personalLookup(query)) return;
  const leads = pages
    .slice(0, 3)
    .filter(
      (h) =>
        h.matched_via === 'retrieval' &&
        h.retrieval?.mode === 'lexical' &&
        h.retrieval.rerank_score === null &&
        !h.page_match &&
        label(h),
    );
  if (!leads.length) return;
  const names = new Set<string>();
  const checked = new Set<string>();
  for (const h of verified) {
    const name = label(h);
    if (!name || checked.has(name)) continue;
    checked.add(name);
    if (named(query, name)) names.add(name);
  }
  if (names.size !== 1) return;
  const target = [...names][0]!;
  const terms = new Set(recallQuery(query).terms);
  for (const part of tokenize(target)) {
    for (const word of [part, part + "'s", part + '’s', part + 's']) terms.delete(word);
  }
  if (!terms.size) return;
  const direct = new Set(verified.map((h) => h.chunk_id));
  const near = retrieval.paragraphNeighbors(
    leads.map((h) => h.block_id!),
    search,
  );
  const replaceable = new Map<string, number>();
  const offers: Support[] = [];
  const participants = new Set<string>();

  const topics = (h: SearchHit) =>
    new Set(tokenize(h.excerpt.replace(prefix, '')).filter((t) => terms.has(t)));
  const overlap = (h: SearchHit) => topics(h).size;

  // Prefer to release redundant mentions on later pages. Preserve distinct
  // query terms, the named speaker's own topical statements and direct pairs.
  function allowReplacement(page: MemoryHit, s: Support, labels: Set<string>) {
    const who = label(s.hit);
    if (
      !who ||
      !labels.has(who) ||
      s.preferred ||
      s.paired ||
      paired(page, s.hit) ||
      s.via !== 'retrieval' ||
      s.hit.excerpt.trim() === search.query.trim()
    )
      return;
    const matches = topics(s.hit);
    const main = topics(page);
    if (matches.size && (who === target || [...matches].some((t) => !main.has(t)))) return;
    const index = pages.indexOf(page);
    replaceable.set(s.hit.chunk_id, (index >= 3 ? 20 : who === target ? 0 : 10) + index);
  }

  for (const lead of leads) {
    const speaker = label(lead)!;
    const window = near.get(lead.block_id!) ?? [];
    const seen = new Map<number, string>([[0, speaker]]);
    for (const { hit, offset } of window) {
      if (
        hit.content_hash !== lead.content_hash ||
        hit.data_source_id !== lead.data_source_id ||
        hit.page_id !== lead.page_id ||
        hit.scope !== lead.scope
      )
        continue;
      const who = label(hit);
      if (!who) continue;
      if (who !== target && named(query, who)) return;
      seen.set(offset, who);
    }
    const labels = new Set(seen.values());
    if (
      seen.size !== window.length + 1 ||
      seen.size < 3 ||
      labels.size !== 2 ||
      !labels.has(target) ||
      !overlap(lead)
    )
      continue;
    const steps = [...seen.keys()].sort((a, b) => a - b);
    if (
      steps.some(
        (step, i) => i > 0 && (step !== steps[i - 1]! + 1 || seen.get(step) === seen.get(step - 1)),
      )
    )
      continue;
    const old = original.get(lead.page_id) ?? [];
    const options: { source: Support; rank: number }[] = [];
    for (const { offset, hit } of window) {
      if (seen.get(offset) !== target || hit.chunk_content_hash === lead.chunk_content_hash)
        continue;
      const between =
        Math.abs(offset) === 2
          ? window.find((n) => n.offset === Math.sign(offset))?.hit
          : undefined;
      const count = overlap(hit);
      const prompt = between && overlap(between) > 0;
      if (lead !== pages[0] && !count && !prompt) continue;
      const prior = old.find((s) => s.hit.chunk_content_hash === hit.chunk_content_hash);
      if (prior && prior.hit.chunk_id !== hit.chunk_id) continue;
      const source = prior ?? {
        hit,
        via: direct.has(hit.chunk_id) ? ('retrieval' as const) : ('nearby' as const),
        preferred: false,
      };
      const forward = offset > 0;
      const expected = between ? question.test(between.excerpt) : question.test(lead.excerpt);
      const rank =
        count * 8 +
        Number(!!prompt) * 4 +
        Number(!question.test(hit.excerpt)) * 2 +
        Number(forward === expected);
      options.push({ source, rank });
    }
    options.sort((a, b) => b.rank - a.rank);
    const seenHashes = new Set<string>();
    for (const { source } of options) {
      if (seenHashes.has(source.hit.chunk_content_hash)) continue;
      offers.push(source);
      seenHashes.add(source.hit.chunk_content_hash);
    }
    for (const name of labels) participants.add(name);
    for (const s of old) {
      if (!options.some((o) => o.source === s)) allowReplacement(lead, s, labels);
    }
  }
  if (!offers.length) return;
  for (const page of pages.slice(3, 10)) {
    if (
      page.matched_via !== 'retrieval' ||
      page.retrieval?.mode !== 'lexical' ||
      page.retrieval.rerank_score !== null ||
      page.page_match ||
      !participants.has(label(page) ?? '')
    )
      continue;
    for (const s of original.get(page.page_id) ?? []) allowReplacement(page, s, participants);
  }
  return { offers, replaceable };
}
