import { untrustedEnvelope } from '../security/memory-trust.js';
import { eligibleParagraph } from '../service/compact-recovery.js';
import type { MemoryFilter } from '../storage/memory-store.js';
import { literalIdentifier, retrievalExcerptLength } from '../storage/segmenter.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import type { MemoryHit } from './memory-ranking.js';
import { questionTopics } from './mention-rank.js';
import { named, prefix, turnLabel } from './speaker-label.js';

// For ranking only. A shared stem is never sufficient to match a citation,
// a person's name, or an identifier. Leave digits and mixed scripts alone.
export function stem(term: string) {
  if (!/^[a-z]{4,}$/u.test(term)) return term;
  let base = term
    .replace(/ies$/u, 'y')
    .replace(/(ch|sh|x|z)es$/u, '$1')
    .replace(/([^sui])s$/u, '$1');
  if (base.length >= 6 && /(?:ing|ed)$/u.test(base))
    base = base.replace(/(?:ing|ed)$/u, '').replace(/([b-df-hj-np-tv-z])\1$/u, '$1');
  if (base.length >= 4) base = base.replace(/e$/u, '');
  return base.length >= 3 ? base : term;
}

function transcript(text: string) {
  if (text.length > 8192 || /[\r\0\p{Surrogate}]/u.test(text)) return;
  const lines = text.split('\n');
  if (lines.length < 3 || lines.length > 256) return;
  const names = new Set<string>();
  const parts = [];
  let skipped = 0;
  let continuation = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const who = turnLabel(line);
    // A wrapped line has no reliable speaker. Ignore its text entirely.
    // Require labeled turns at both ends and throughout most of the page.
    if (!who) {
      if (!parts.length) return;
      skipped++;
      continuation = true;
      continue;
    }
    continuation = false;
    names.add(who);
    parts.push({ who, body: line.replace(prefix, '').normalize('NFKC').toLowerCase() });
  }
  if (!continuation && parts.length >= Math.max(3, 4 * skipped) && names.size > 1)
    return { names, parts };
}

type Conversation = NonNullable<ReturnType<typeof transcript>>;

function topicalMatches(chat: Conversation, query: string, topics: string[]) {
  const speakers = new Set([...chat.names].filter((name) => named(query, name)));
  const words = new Set(topics.filter((t) => !chat.names.has(t)).map(stem));
  const han = [...words].filter((term) => /\p{Script=Han}/u.test(term));
  const starts = new Set([...words].map((w) => w.slice(0, 2)));
  const seen = new Set<string>();
  const lines = [];
  for (const { who, body } of chat.parts) {
    const matches = new Set(han.filter((term) => body.includes(term)));
    for (const token of body.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []) {
      if (!starts.has(token.slice(0, 2))) continue;
      const term = stem(token);
      if (words.has(term)) matches.add(term);
    }
    if (!matches.size) continue;
    for (const term of matches) seen.add(term);
    lines.push({ matches, speaker: speakers.has(who) });
  }
  return { seen, lines };
}

// Only the membership of the tail can change. This never creates a new hit,
// replaces a provider score, or attaches whole source text to a response.
export function selectTranscriptPages(
  ordered: MemoryHit[],
  ranked: MemoryHit[],
  question: string,
  retrieval: Pick<SqliteStore['retrieval'], 'paragraphRows'>,
  memory: MemoryFilter,
) {
  const limit = ranked.length;
  if (limit < 5 || limit > 16 || ordered.length <= limit || literalIdentifier(question)) return;
  const first = ordered[0]!;
  const pool = ordered.slice(0, 32);
  const eligible = (h: MemoryHit) =>
    h.scope === first.scope &&
    h.data_source_id === first.data_source_id &&
    h.memory.trust_tier === first.memory.trust_tier &&
    h.matched_via === 'retrieval' &&
    h.retrieval?.mode === 'lexical' &&
    h.retrieval.rerank_score === null &&
    !h.retrieval.degraded_stages.length &&
    eligibleParagraph(h);
  if (!ranked.every(eligible)) return;
  // A clipped preview can fit entirely inside one turn. Check the original below.
  if (first.excerpt.length < retrievalExcerptLength && !first.excerpt.includes('\n')) return;
  const candidates = pool.filter(eligible);
  if (candidates.length <= limit) return;
  const topics = questionTopics(question);
  if (!topics.length) return;
  const query = question.normalize('NFKC').toLowerCase();
  // Hydrated excerpts are cropped at 400 UTF-16 units and can omit the only
  // useful line. Fetch current originals in one bounded batch in this snapshot.
  const ids = candidates.map((h) => h.chunk_id);
  const rows = new Map(retrieval.paragraphRows(ids, memory, true).map((r) => [r.chunk_id, r]));
  const frequency = new Map<string, number>();
  const docs = [];
  for (const [index, hit] of pool.entries()) {
    const row = rows.get(hit.chunk_id);
    const chat =
      row &&
      row.page_id === hit.page_id &&
      row.block_id === hit.block_id &&
      row.page_hash === hit.content_hash &&
      row.chunk_hash === hit.chunk_content_hash &&
      row.scope === hit.scope &&
      row.data_source_id === hit.data_source_id &&
      row.trust_tier === hit.memory.trust_tier &&
      row.text_length <= 8192 &&
      row.original === row.text &&
      !untrustedEnvelope(row.text, hit.url).warnings.length &&
      transcript(row.text);
    if (!chat) {
      if (index < limit) return;
      continue;
    }
    const matches = topicalMatches(chat, query, topics);
    for (const term of matches.seen) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    docs.push({ ...matches, index, hit });
  }
  if (!frequency.size || docs.length <= limit) return;
  const weights = new Map(
    [...frequency].map(([term, n]) => [term, 0.3 + Math.log((docs.length + 1) / (n + 0.5))]),
  );
  // Give each distinct topic one vote, reward their co-occurrence in a
  // single utterance and saturate repeated mentions across a long dialogue.
  const scored = docs.slice(3).map(({ index, hit, seen, lines }) => {
    const attributed = new Set<string>();
    let best = 0,
      total = 0;
    for (const { matches, speaker } of lines) {
      let value = 0;
      for (const term of matches) {
        value += weights.get(term)!;
        if (speaker) attributed.add(term);
      }
      best = Math.max(best, value);
      total += value;
    }
    return {
      hit,
      index,
      bare: !seen.size,
      score: seen.size + attributed.size + best + Math.log1p(total) - index / 8,
    };
  });
  const selected = scored.sort((a, b) => b.score - a.score).slice(0, limit - 3);
  const kept = new Set(selected.map((s) => s.hit));
  const promoted = selected.filter((s) => s.index >= limit);
  let next = 0;
  for (let i = 3; i < limit; i++) if (!kept.has(ranked[i]!)) ranked[i] = promoted[next++]!.hit;
  // A participant label alone is a weak reading cue. Keep a short preview
  // and the same versioned pin, leaving space for pages with topic hits.
  return new Set(selected.filter((s) => s.bare).map((s) => s.hit.chunk_id));
}
