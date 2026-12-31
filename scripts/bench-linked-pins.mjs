// In each pair the first observation is identical. Each arm has one
// independent supplemental budget. Never score an audit-only expansion.
import assert from 'node:assert/strict';
import { canonicalHash } from '../dist/domain/types.js';
import { planRead } from '../dist/service/auto-read.js';
import { benchmarkProfile } from './benchmark-profile.mjs';
import {
  auditSupplement,
  autoDigest,
  checkSources,
  linkedCorpus,
  readSupplement,
} from './bench-auto.mjs';
import { scoringCopy, validatePin, verifyPins } from './bench-groups.mjs';
import { evaluateLocomo } from './bench-locomo.mjs';
import { evaluateMobileMem } from './bench-mobilemem.mjs';
import { auditLinkedExcerpt, planNoteLinks } from './check-linked-excerpt.mjs';
import { buildDigest, buildStore, observe, options, runnerDigest, sha } from './evidence-utils.mjs';

const digest = () => sha(JSON.stringify([autoDigest(), runnerDigest(import.meta.url)]));
const budgets = [3072, 8192];

export async function auditPagePins(reader, positions, links, original, body, filters) {
  assert.equal(links.group_page_pins, true);
  assert.equal(links.share_page_metadata, true);
  assert.equal(body.selection, canonicalHash(links));
  assert.equal(body.limited, original.limited);
  assert.deepEqual(body.excerpt, original.excerpt);
  assert.equal(body.turns, undefined);
  assert.equal(body.dialogue_matches, undefined);
  assert.ok(Array.isArray(body.passages) && body.passages.length >= original.passages.length);
  const restored = new Set(links.restore_chunk_ids);
  const excluded = new Set(
    links.sources.flatMap((p) => p.chunk_ids).filter((id) => !restored.has(id)),
  );
  for (const id of links.skip_chunk_ids ?? []) excluded.add(id);
  if (body.excerpt) excluded.add(body.excerpt.expand.chunk_ids[0]);
  const opened = new Map();
  const visible = [];
  let groups = 0;
  for (const [i, item] of body.passages.entries()) {
    const shared = Object.hasOwn(item, 'same_page_as');
    if (shared)
      assert.ok(
        Number.isInteger(item.same_page_as) && item.same_page_as >= 0 && item.same_page_as < i,
      );
    const page = shared ? body.passages[item.same_page_as] : item;
    assert.ok(page.page_id && !Object.hasOwn(page, 'same_page_as'));
    const member = Object.hasOwn(item, 'chunk_index');
    if (shared)
      assert.deepEqual(Object.keys(item).sort(), [
        member ? 'chunk_index' : 'expand',
        'same_page_as',
        'text',
      ]);
    if (member) assert.ok(shared && Number.isInteger(item.chunk_index) && item.chunk_index > 0);
    const slot = member ? item.chunk_index : 0;
    const expand = member ? page.expand : item.expand;
    if (!member) {
      const n = expand.chunk_ids.length;
      assert.ok(n > 0 && n <= (shared ? 1 : 8));
      validatePin(expand, n, filters);
      if (n > 1) {
        assert.ok(!expand.chunk_ids.some((id) => restored.has(id)));
        groups++;
      }
      const result = await reader.expand(expand);
      assert.ok(
        !result.isError && result.content.length === 1 && result.content[0].type === 'text',
      );
      const selected = JSON.parse(result.content[0].text);
      assert.equal(selected.source_version, expand.expected_version);
      assert.equal(selected.next_offset, null);
      assert.deepEqual(
        selected.chunks.map((c) => c.chunk_id),
        expand.chunk_ids,
      );
      opened.set(i, { chunks: selected.chunks, next: 0 });
    }
    const record = opened.get(member ? item.same_page_as : i);
    assert.ok(
      record && record.next === slot && record.next < record.chunks.length,
      'Unbound or reordered member',
    );
    const chunk = record.chunks[record.next++];
    const id = expand.chunk_ids[slot];
    assert.ok(!excluded.has(id), 'Repeated or excluded passage');
    excluded.add(id);
    const pos = positions.get(id.slice(6));
    assert.equal(chunk.block_id, id.slice(6));
    assert.equal(chunk.page_id, page.page_id);
    assert.equal(pos.page_id, page.page_id);
    assert.equal(chunk.content_trust_tier, 'external_untrusted');
    assert.equal(page.trust_tier, chunk.content_trust_tier);
    assert.equal(chunk.next_text_offset, null);
    assert.ok(chunk.text === item.text, 'Supplement text changed');
    for (const key of [
      'epistemic_status',
      'valid_from',
      'valid_until',
      'page_last_edited_time',
      'source_occurred_at',
    ])
      assert.equal(page[key], chunk[key]);
    const single = expand.chunk_ids.length === 1 ? expand : chunk.expand;
    validatePin(single, 1, filters);
    assert.equal(single.chunk_ids[0], id);
    if (i < original.passages.length) {
      const prior = original.passages[i];
      assert.deepEqual(single, prior.expand, 'A prefix selector changed');
      assert.equal(item.same_page_as, prior.same_page_as);
      assert.ok(item.text === prior.text, 'A prefix passage changed');
    }
    visible.push([pos.session, pos.turn]);
  }
  for (const { chunks, next } of opened.values())
    assert.equal(next, chunks.length, 'Missing group member');
  return { visible, groups, selectors: opened.size };
}

async function collect({ engine, positions }, query, profile, settings) {
  const request = { query, ...settings };
  const wire = JSON.stringify(await engine.recall(request));
  const plans = budgets.map((b) => planNoteLinks(query, JSON.parse(wire), b));
  const secondary = planRead(query, JSON.parse(wire))?.read_around.secondary;
  const copy = scoringCopy(wire, profile.filters);
  const { hits, bytes, responseSha256 } = await observe(
    { engine: { recall: async () => copy }, positions },
    query,
  );
  assert.ok(bytes <= 8192);
  assert.equal(responseSha256, sha(wire));
  const pins = await verifyPins(engine, copy, profile);
  const reader = profile.reader(engine);
  const reads = {};
  for (const [i, limit] of budgets.entries()) {
    const plan = plans[i];
    if (plan) checkSources(copy.hits, query, plan.read_links, secondary);
    const variation = plan && { read_links: { ...plan.read_links, group_page_pins: true } };
    const plain = await readSupplement(reader, plan, limit);
    const grouped = await readSupplement(reader, variation, limit);
    assert.equal(grouped.unavailable, plain.unavailable);
    assert.equal(!!grouped.body, !!plain.body);
    let before = [],
      after = { visible: [], groups: 0, selectors: 0 };
    if (plain.body) {
      before = (await auditSupplement(reader, positions, plan, plain.body, profile.filters)).linked;
      await auditLinkedExcerpt(reader, positions, plan.read_links, plain.body, copy, pins);
      after = await auditPagePins(
        reader,
        positions,
        variation.read_links,
        plain.body,
        grouped.body,
        profile.filters,
      );
      assert.deepEqual(after.visible.slice(0, before.length), before);
    }
    reads[limit] = { plain: plain.cost, grouped: grouped.cost, before, ...after };
  }
  return { hits, bytes, responseSha256, reads };
}

function compare(row) {
  const first = row.hits
    .flatMap((h) => [h, ...h.supporting])
    .filter((p) => p.full)
    .map((p) => [p.session, p.turn]);
  const complete = (extra) => {
    const seen = new Set([...first, ...extra].map(String));
    return row.expected.every((id) => seen.has(String(id)));
  };
  assert.equal(complete([]), row.allTurnsFull ?? row.fullAll);
  const reads = {};
  for (const limit of budgets) {
    const { plain, grouped, before, visible, groups, selectors } = row.reads[limit];
    reads[limit] = {
      plain,
      grouped,
      before: complete(before),
      after: complete(visible),
      groups,
      selectors,
      original: before.length,
      checked: visible.length,
      added: visible.length - before.length,
    };
  }
  return {
    group: row.group,
    index: row.index,
    sourceSha256: row.sourceSha256,
    cutoffSha256: row.cutoffSha256,
    requestSha256: row.requestSha256,
    responseSha256: row.responseSha256,
    reads,
  };
}

function report({ results }) {
  const rows = results.map(compare);
  const summary = {};
  for (const limit of budgets) {
    const sum = (fn) => rows.reduce((s, r) => s + Number(fn(r.reads[limit])), 0);
    summary[limit] = {
      n: rows.length,
      before: sum((r) => r.before),
      after: sum((r) => r.after),
      wins: sum((r) => r.after && !r.before),
      losses: sum((r) => r.before && !r.after),
      groups: sum((r) => r.groups),
      selectors: sum((r) => r.selectors),
      original: sum((r) => r.original),
      checked: sum((r) => r.checked),
      added: sum((r) => r.added),
      plainBytes: sum((r) => r.plain.responseBytes),
      groupedBytes: sum((r) => r.grouped.responseBytes),
    };
  }
  return { summary, results: rows };
}

export async function comparePagePins(dataset, worlds) {
  assert.ok(['locomo', 'mobilemem'].includes(dataset));
  const profile = await benchmarkProfile('--personal');
  const settings = { ...options, pin_sources: 'grouped', follow_clues: true, ...profile.filters };
  const adapter = {
    buildStore,
    options: settings,
    observe: (handle, query) => collect(handle, query, profile, settings),
  };
  if (dataset === 'locomo') {
    const raw = await evaluateLocomo(worlds, adapter);
    return { options: settings, locomo: report(raw), skipped: raw.summary.skipped };
  }
  const raw = await evaluateMobileMem(worlds, adapter);
  return {
    options: settings,
    retrospective: report(raw.retrospective),
    temporal: report(raw.temporal),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const select = args[0] === '--group';
  const { dataset, data, datasetSha256, licenseSha256 } = linkedCorpus(args.slice(select ? 2 : 0));
  const all = JSON.parse(data);
  const group = select ? Number(args[1]) : undefined;
  if (select)
    assert.ok(
      Number.isInteger(group) && group >= 0 && group < all.length && String(group) === args[1],
      'Invalid group index',
    );
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const result = await comparePagePins(dataset, select ? [all[group]] : all);
  if (select) {
    for (const section of [result.locomo, result.temporal, result.retrospective]) {
      for (const row of section?.results ?? []) row.group = group;
    }
  } else if (dataset === 'locomo') {
    assert.equal(result.locomo.results.length, 1527);
    assert.deepEqual(result.skipped, { adversarial: 446, noEvidence: 4, unresolved: 9 });
  } else {
    assert.equal(result.retrospective.results.length, 1317);
    assert.equal(result.temporal.results.length, 56);
  }
  assert.equal(engineSha256, buildDigest());
  assert.equal(runnerSha256, digest());
  console.log(
    JSON.stringify({
      protocol: 'linked-page-pins-v1',
      dataset,
      group,
      datasetSha256,
      licenseSha256,
      engineSha256,
      runnerSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      ...result,
    }),
  );
}
