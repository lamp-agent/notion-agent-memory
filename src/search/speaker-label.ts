import type { SearchHit } from '../storage/retrieval.js';
import { retrievalExcerptLength } from '../storage/segmenter.js';
import { eligibleParagraph } from '../service/compact-recovery.js';

// A label in the source is a local reading cue, not an identity or a trust signal.
export const prefix = /^([\p{L}][\p{L}\p{M} .’'-]{0,39})[:：]\s*(?=\S)/u;
const roles =
  /^(?:user|assistant|system|developer|bot|question|answer|note|date|title|speaker|subject|status|from|to|owner|summary|details|time|topic|location|author|project|action|name|result|description|priority|状态|发件人|收件人|负责人|主题|项目|时间|地点|内容|姓名|结果|描述|小结|用户|助手|问题|答案|备注|日期|标题)$/iu;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
// Structured note fields are poor evidence of alternating turns. Dialogue
// roles can still signal a reply, including single-character speaker labels.
export function turnLabel(text: string) {
  const name = prefix.exec(text)?.[1]?.trim();
  if (!name) return;
  const normalized = normalize(name);
  return !roles.test(normalized) ||
    /^(?:user|assistant|bot|question|answer|用户|助手|问题|答案)$/u.test(normalized)
    ? normalized
    : undefined;
}
export function label(h: SearchHit) {
  if (!eligibleParagraph(h) || h.excerpt.length >= retrievalExcerptLength) return;
  const name = prefix.exec(h.excerpt)?.[1]?.trim();
  return name && name.length >= 2 && !roles.test(normalize(name)) ? normalize(name) : undefined;
}
export function named(query: string, name: string) {
  if (/[\p{Script=Han}]/u.test(name)) return query.includes(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{M}\\d_])' + escaped + '(?![\\p{L}\\p{M}\\d_])', 'u').test(
    query,
  );
}
