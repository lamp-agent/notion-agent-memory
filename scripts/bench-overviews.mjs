// Score the text the reader actually sees, never text recovered by auditing a pin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalHash } from '../dist/domain/types.js';
import { visibleText } from '../dist/service/auto-read.js';
import { ParagraphUnavailable } from '../dist/service/native-paragraph.js';
import { benchmarkProfile, direct } from './benchmark-profile.mjs';
import { scoringCopy, verifyPins } from './bench-groups.mjs';
import { auditLinkedExcerpt, planNoteLinks } from './check-linked-excerpt.mjs';
import { buildDigest, buildStore, runnerDigest, sha } from './evidence-utils.mjs';

const settings = {
  pin_sources: 'grouped',
  include_source_time: true,
  reinforce: false,
  detail_level: 'auto_budget',
  max_tokens: 8192,
  limit: 10,
  follow_clues: true,
};
const hash = (value) => sha(JSON.stringify(value));
const size = (value) => Buffer.byteLength(JSON.stringify(value));

// Preserve a literal ellipsis. A generated mark may only replace nonempty
// omitted text on the indicated side. Never join two excerpts to get credit.
export function originalSpan(body, shown) {
  assert.ok(shown?.trim());
  for (const [left, right] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ]) {
    if ((left && !shown.startsWith('…')) || (right && !shown.endsWith('…'))) continue;
    const text = shown.slice(left, shown.length - right);
    if (!text.trim()) continue;
    const at = body.indexOf(text, left);
    if (at >= left && at + text.length + right <= body.length) return text;
  }
  assert.fail('A preview is not a continuous interval of the referenced source');
}

export function scoreTargets(pages, gold, parts) {
  assert.ok(gold.length);
  const targets = gold.map(([page, block, quote]) => {
    const text = pages[page]?.[block];
    assert.ok(quote.trim() && text?.includes(quote), 'Invalid reference quotation');
    const onPage = parts.filter((p) => p.page === page);
    const here = onPage.filter((p) => p.block === block);
    return {
      page,
      block,
      pageShown: onPage.length > 0,
      blockShown: here.length > 0,
      quoteShown: here.some((p) => p.text.includes(quote)),
      full: here.some((p) => p.text === text),
    };
  });
  return {
    targets,
    ...Object.fromEntries(
      ['pageShown', 'blockShown', 'quoteShown', 'full'].map((k) => [k, targets.every((t) => t[k])]),
    ),
  };
}

async function retrieve({ engine, positions }, query, profile, linkBytes) {
  const request = { query, ...settings, ...profile.filters };
  const first = await engine.recall(request);
  assert.equal(size(first), first.tokens_used);
  assert.ok(first.tokens_used <= settings.max_tokens);
  // Plan and perform the one optional read before opening any audit selectors.
  const plan = planNoteLinks(query, first, linkBytes);
  const reader = profile.reader(engine);
  let extra = null;
  if (plan) {
    try {
      extra = await reader.expand(plan);
    } catch (error) {
      // Same fall-back as the prompt. Unavailable supplements earn no credit.
      if (!(error instanceof ParagraphUnavailable)) throw error;
    }
  }
  if (extra) {
    assert.equal(plan.read_links.max_bytes, linkBytes);
    assert.ok(!extra.isError && size(extra) <= linkBytes);
  }
  const copy = scoringCopy(JSON.stringify(first), profile.filters);
  const pins = await verifyPins(engine, copy, profile);
  const parts = [];
  function add(id, pageId, text, level) {
    const pos = positions.get(id.slice(6));
    assert.ok(pos && pos.page_id === pageId && id.startsWith('block:'));
    if (level === 'l2') assert.equal(text, pos.text);
    parts.push({ page: pos.session, block: pos.turn, text: originalSpan(pos.text, text) });
  }
  for (const h of copy.hits) {
    for (const part of [h, ...(h.supporting_passages ?? [])]) {
      add(part.chunk_id, part.page_id, visibleText(part), part.detail_level);
    }
  }
  const count = parts.length;
  const supplement = extra && JSON.parse(extra.content[0].text);
  if (extra) {
    assert.equal(supplement.selection, canonicalHash(plan.read_links));
    for (const [index, p] of supplement.passages.entries()) {
      const meta = p.same_page_as === undefined ? p : supplement.passages[p.same_page_as];
      if (meta !== p) {
        assert.ok(
          Number.isInteger(p.same_page_as) && p.same_page_as >= 0 && p.same_page_as < index,
        );
        assert.equal(meta.same_page_as, undefined);
      }
      const opened = JSON.parse((await reader.expand(p.expand)).content[0].text);
      assert.equal(opened.source_version, p.expand.expected_version);
      assert.equal(opened.chunks.length, 1);
      const [chunk] = opened.chunks;
      assert.deepEqual(p.expand.chunk_ids, [chunk.chunk_id]);
      assert.equal(chunk.next_text_offset, null);
      assert.equal(chunk.text, p.text);
      assert.equal(chunk.page_id, meta.page_id);
      assert.equal(chunk.content_trust_tier, meta.trust_tier);
      add(
        chunk.chunk_id,
        meta.page_id,
        visibleText({ excerpt: p.text, trust_tier: meta.trust_tier, detail_level: 'l2' }),
        'l2',
      );
    }
  }
  let excerpt;
  if (plan) {
    const span = await auditLinkedExcerpt(
      reader,
      positions,
      plan.read_links,
      supplement,
      copy,
      pins,
    );
    if (span) {
      const { page, block, start, end, text } = span;
      parts.push({ page, block, text });
      excerpt = { page, block, start, end };
    }
  }
  return {
    parts,
    count,
    receipts: {
      input: hash(request),
      response: hash(first),
      initialBytes: size(first),
      plan: hash(plan ?? null),
      read: extra ? 'read' : plan ? 'ineligible_paragraph' : 'no_eligible_lead',
      extra: hash(extra),
      extraBytes: extra ? size(extra) : 0,
      ...(excerpt && { excerpt }),
    },
  };
}

export async function evaluateScene({ pages, questions }, profile = direct, linkBytes = 3072) {
  const state = buildStore(pages);
  const results = [];
  try {
    for (const { query, gold, kind } of questions) {
      const { parts, count, receipts } = await retrieve(state, query, profile, linkBytes);
      results.push({
        kind,
        receipts,
        first: scoreTargets(pages, gold, parts.slice(0, count)),
        linked: scoreTargets(pages, gold, parts),
      });
    }
  } finally {
    state.close();
  }
  return results;
}

function summary(rows) {
  const totals = (mode) =>
    Object.fromEntries(
      ['pageShown', 'blockShown', 'quoteShown', 'full'].map((key) => [
        key,
        rows.filter((r) => r[mode][key]).length,
      ]),
    );
  return { n: rows.length, first: totals('first'), linked: totals('linked') };
}

if (import.meta.main) {
  const profile = await benchmarkProfile(process.argv[2]);
  const args = process.argv.slice(profile === direct ? 2 : 3);
  if (args.length && (args.length !== 1 || args[0] !== '--linked-8k'))
    throw new Error('Expected [--personal|--personal-legacy] [--linked-8k]');
  const linkBytes = args.length ? 8192 : 3072;
  const engine = buildDigest();
  const reports = [];
  for (const suite of ['shared', 'paired']) {
    const rows = [];
    const files = {};
    for (const lang of ['en', 'zh']) {
      const raw = readFileSync(
        new URL('./overview-cases/' + suite + '-' + lang + '.json', import.meta.url),
      );
      files[lang] = sha(raw);
      const { scenes } = JSON.parse(raw);
      assert.equal(scenes.length, 4);
      for (const [i, scene] of scenes.entries()) {
        assert.deepEqual(
          scene.questions.map((q) => q.kind),
          ['long', 'long', 'joint', 'short'],
        );
        for (const q of scene.questions) {
          assert.equal(q.gold.length, q.kind === 'joint' ? 2 : 1);
          assert.equal(new Set(q.gold.map(([p]) => p)).size, q.gold.length);
        }
        const result = await evaluateScene(scene, profile, linkBytes);
        for (const [j, row] of result.entries())
          rows.push({ id: lang + (i + 1) + '/' + (j + 1), lang, ...row });
      }
    }
    const group = (key) =>
      Object.fromEntries(
        Object.entries(Object.groupBy(rows, (r) => r[key])).map(([k, v]) => [k, summary(v)]),
      );
    reports.push({
      suite,
      files,
      overall: summary(rows),
      byLanguage: group('lang'),
      byKind: group('kind'),
      rows,
    });
  }
  assert.equal(engine, buildDigest());
  const runner = hash(
    [
      import.meta.url,
      new URL('bench-groups.mjs', import.meta.url),
      new URL('benchmark-profile.mjs', import.meta.url),
      new URL('check-linked-excerpt.mjs', import.meta.url),
    ].map(runnerDigest),
  );
  console.log(
    JSON.stringify({
      protocol: linkBytes === 8192 ? 'overview-evidence-linked-8k-v1' : 'overview-evidence-v1',
      ...(linkBytes === 8192 && { maxLinkedBytes: linkBytes }),
      runner,
      engine,
      node: process.version,
      icu: process.versions.icu,
      sqlite: process.versions.sqlite,
      settings: { ...settings, ...profile.filters },
      reports,
    }),
  );
}
