// One grouped recall per question. Only the question and that response reach the planner.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalHash } from '../dist/domain/types.js';
import { planRead } from '../dist/service/auto-read.js';
import { benchmarkProfile, direct } from './benchmark-profile.mjs';
import { ParagraphUnavailable } from '../dist/service/native-paragraph.js';
import { scoringCopy, verifyPins } from './bench-groups.mjs';
import {
  auditLinkedExcerpt,
  auditLinkedTurns,
  checkLinkedQuote,
  planNoteLinks,
} from './check-linked-excerpt.mjs';
import { evaluateLocomo } from './bench-locomo.mjs';
import { evaluateMobileMem } from './bench-mobilemem.mjs';
import { buildDigest, buildStore, observe, options, runnerDigest, sha } from './evidence-utils.mjs';

const settings = Object.freeze({ ...options, pin_sources: 'grouped', follow_clues: true });
const maxReadBytes = 3072;
const hash = (value) => sha(JSON.stringify(value));
const digest = () =>
  hash(
    ['auto', 'groups', 'locomo', 'mobilemem', 'pins', 'evidence']
      .map((name) => new URL('bench-' + name + '.mjs', import.meta.url))
      .concat(
        new URL('compact-observer.mjs', import.meta.url),
        new URL('check-linked-excerpt.mjs', import.meta.url),
        new URL('benchmark-profile.mjs', import.meta.url),
      )
      .map(runnerDigest),
  );

// Charge service arguments and results separately, full tool envelope included for expand.
// A declined read has a request but no result. Audit reopens are never charged to the reader.
function receipt(request, wire) {
  const input = request && JSON.stringify(request);
  return {
    requestBytes: input ? Buffer.byteLength(input) : 0,
    responseBytes: wire ? Buffer.byteLength(wire) : 0,
    ...(input && { requestSha256: sha(input) }),
    ...(wire && { responseSha256: sha(wire) }),
  };
}

async function read(reader, request, limit = maxReadBytes) {
  if (!request) return { cost: receipt() };
  assert.equal((request.read_around ?? request.read_links).max_bytes, limit);
  let result;
  try {
    result = await reader.expand(request);
  } catch (error) {
    if (!(error instanceof ParagraphUnavailable)) throw error;
    return { cost: receipt(request), unavailable: true };
  }
  const wire = JSON.stringify(result);
  const cost = receipt(request, wire);
  assert.ok(cost.responseBytes <= limit, 'Read exceeds budget');
  assert.ok(!result.isError && result.content.length === 1 && result.content[0].type === 'text');
  const body = JSON.parse(result.content[0].text);
  assert.equal(typeof body.limited, 'boolean');
  return { body, cost };
}

function comparePrimary(primary, auto) {
  assert.equal(primary.unavailable, auto.unavailable);
  if (!auto.body) return;
  const { limited, secondary, ...before } = primary.body;
  const { limited: afterLimited, secondary: extra, ...after } = auto.body;
  assert.equal(secondary, undefined);
  assert.ok(!limited || afterLimited, 'Primary limit disappeared');
  assert.equal(hash(before), hash(after), 'Primary response changed');
  if (extra !== undefined) assert.ok(Array.isArray(extra?.chunks) && extra.chunks.length);
}

// Resolve only the page fields. Keep the original wire intact so a reference
// cannot become a full passage for a later item, even after it was audited.
export function linkedPage(passages, index, share) {
  const item = passages[index];
  if (!Object.hasOwn(item, 'same_page_as')) return item;
  assert.equal(share, true, 'Unrequested linked page reference');
  assert.deepEqual(
    Object.keys(item).sort(),
    ['expand', 'same_page_as', 'text'],
    'Invalid shared passage fields',
  );
  const ref = item.same_page_as;
  assert.ok(Number.isInteger(ref) && ref >= 0 && ref < index, 'Invalid linked page index');
  const page = passages[ref];
  assert.ok(!Object.hasOwn(page, 'same_page_as'), 'Chained linked page reference');
  return page;
}

// Primary and auto share the identical primary payload. A linked read is checked
// independently. Only the positions of the original, reopened passages are scored.
async function audit(reader, positions, plan, body, filters) {
  const linked = plan?.read_links;
  const result = linked
    ? { linked: [] }
    : { restored: [], chunks: [], mentions: [], secondary: [] };
  if (!body) return result;
  const seen = new Set();
  const source = (id) => {
    assert.match(id, /^block:/u);
    const row = positions.get(id.slice(6));
    assert.ok(row, 'Unknown block');
    return row;
  };
  async function check(kind, part, page) {
    const { chunk_ids, expected_version } = part.expand;
    assert.deepEqual(part.expand, { chunk_ids, expected_version, ...filters });
    assert.equal(chunk_ids.length, 1);
    assert.match(expected_version, /^[\w-]{43}$/u);
    const [id] = chunk_ids;
    const pos = source(id);
    assert.equal(pos.page_id, page);
    assert.ok(!seen.has(id), 'Duplicate supplement');
    seen.add(id);
    const opened = JSON.parse((await reader.expand(part.expand)).content[0].text);
    assert.equal(opened.source_version, expected_version);
    assert.equal(opened.next_offset, null);
    assert.equal(opened.chunks.length, 1);
    const [chunk] = opened.chunks;
    assert.equal(chunk.page_id, page, 'Reopened passage page changed');
    assert.equal(chunk.chunk_id, id);
    assert.equal(chunk.block_id, id.slice(6));
    assert.equal(chunk.content_trust_tier, 'external_untrusted');
    assert.equal(chunk.next_text_offset, null);
    assert.ok(chunk.text === part.text, 'Supplement text changed');
    result[kind].push([pos.session, pos.turn]);
    return chunk;
  }
  if (linked) {
    assert.equal(body.selection, canonicalHash(linked), 'Linked request changed');
    assert.ok(Array.isArray(body.passages));
    const selected = new Set(linked.sources.flatMap((pin) => pin.chunk_ids));
    for (const [index, item] of body.passages.entries()) {
      const page = linkedPage(body.passages, index, linked.share_page_metadata);
      const [id] = item.expand.chunk_ids;
      assert.ok(!linked.skip_chunk_ids?.includes(id), 'Returned a skipped passage');
      assert.ok(
        !selected.has(id) || linked.restore_chunk_ids?.includes(id),
        'Repeated a selected passage',
      );
      const chunk = await check('linked', item, page.page_id);
      assert.equal(page.trust_tier, chunk.content_trust_tier);
      for (const key of [
        'epistemic_status',
        'valid_from',
        'valid_until',
        'page_last_edited_time',
        'source_occurred_at',
      ]) {
        assert.equal(page[key], chunk[key], 'Linked metadata changed: ' + key);
      }
    }
    return result;
  }
  const request = plan.read_around;
  async function window(kind, data, pin) {
    assert.ok(pin, 'Unrequested window');
    assert.equal(data.source_version, pin.expected_version);
    assert.equal(data.anchor_chunk_id, pin.chunk_ids[0]);
    const anchor = source(data.anchor_chunk_id);
    assert.equal(data.page_id, anchor.page_id);
    for (const item of data.chunks) {
      const pos = source(item.expand.chunk_ids[0]);
      assert.equal(item.offset, pos.turn - anchor.turn);
      assert.ok(item.offset && Math.abs(item.offset) <= 4);
      await check(kind, item, data.page_id);
    }
  }
  assert.equal(body.trace_from_chunk_id, request.trace?.from_chunk_id);
  for (const item of body.restored ?? []) {
    assert.ok(request.restore_chunk_ids?.includes(item.expand.chunk_ids[0]));
    await check('restored', item, body.page_id);
  }
  await window('chunks', body, request.expand);
  for (const item of body.mentions ?? []) {
    assert.ok(request.trace);
    await check('mentions', item, item.page_id);
  }
  if (body.secondary) {
    assert.notEqual(body.secondary.page_id, body.page_id);
    await window('secondary', body.secondary, request.secondary);
  }
  return result;
}

export function checkSources(hits, query, links, secondary) {
  assert.equal(links.question, query.trim());
  // The automatic reader's alternate page can be promoted into slot two.
  // All other sources must retain their relative recall order.
  assert.deepEqual(links.sources[0], hits[0].expand);
  let prior = -1;
  for (const [slot, source] of links.sources.entries()) {
    const index = hits.findIndex((h) => h.expand.chunk_ids[0] === source.chunk_ids[0]);
    assert.ok(index > prior, 'Unseen or reordered linked source');
    assert.deepEqual(source, hits[index].expand, 'Incomplete linked source');
    if (secondary && source.chunk_ids[0] === secondary.chunk_ids[0]) {
      assert.equal(slot, 1, 'Unexpected preferred page position');
      assert.deepEqual(source, secondary);
    } else prior = index;
  }
  const selected = new Set(links.sources.flatMap((pin) => pin.chunk_ids));
  for (const id of links.restore_chunk_ids ?? []) assert.ok(selected.has(id));
  const full = hits
    .flatMap((h) => [h, ...(h.supporting_passages ?? [])])
    .filter((p) => p.detail_level === 'l2')
    .map((p) => p.chunk_id);
  for (const id of links.skip_chunk_ids ?? []) assert.ok(!selected.has(id) && full.includes(id));
}

async function collect({ engine, positions }, query, linked, profile, linkBytes) {
  const request = { query, ...settings, ...profile.filters };
  const wire = JSON.stringify(await engine.recall(request));
  // Both planners see the raw wire, before scoringCopy adds hidden locators.
  const plan = planRead(query, JSON.parse(wire));
  const linkPlan = linked ? planNoteLinks(query, JSON.parse(wire), linkBytes) : undefined;
  const copy = scoringCopy(wire, profile.filters);
  const { hits, bytes, responseSha256 } = await observe(
    { engine: { recall: async () => copy }, positions },
    query,
  );
  assert.equal(responseSha256, sha(wire));
  assert.ok(bytes <= 8192);
  const reader = profile.reader(engine);
  const { secondary, ...lead } = plan?.read_around ?? {};
  if (plan) assert.deepEqual(lead.expand, copy.hits[0].expand);
  if (secondary) {
    const match = copy.hits
      .slice(1)
      .find((hit) => hit.expand.chunk_ids[0] === secondary.chunk_ids[0]);
    assert.deepEqual(secondary, match?.expand, 'Unseen secondary pin');
  }
  const primary = await read(reader, plan && { read_around: lead });
  const auto = secondary ? await read(reader, plan) : primary;
  comparePrimary(primary, auto);
  if (linkPlan) checkSources(copy.hits, query, linkPlan.read_links, secondary);
  const linkRead = linked && (await read(reader, linkPlan, linkBytes));
  const pins = await verifyPins(engine, copy, profile);
  const supplied = await audit(reader, positions, plan, auto.body, profile.filters);
  if (linked)
    supplied.linked = linkPlan
      ? (await audit(reader, positions, linkPlan, linkRead.body, profile.filters)).linked
      : [];
  // Charge partial ranges in the reply, but credit only complete paragraphs.
  if (linkPlan) {
    const args = [reader, positions, linkPlan.read_links, linkRead.body, copy, pins];
    await auditLinkedExcerpt(...args);
    const { turns } = await auditLinkedTurns(...args);
    for (const span of turns) {
      const { expand, start, text } = span;
      const result = await reader.expand({ ...expand, text_offset: start, verify_quote: text });
      assert.ok(
        !result.isError && result.content.length === 1 && result.content[0].type === 'text',
      );
      const pos = positions.get(expand.chunk_ids[0].slice(6));
      checkLinkedQuote(JSON.parse(result.content[0].text), pos, expand, span);
    }
  }
  const measured = (arm) => ({
    ...arm.cost,
    unavailable: !!arm.unavailable,
    limited: !!arm.body?.limited,
  });
  return {
    hits,
    bytes,
    supplied,
    first: receipt(request, wire),
    primary: measured(primary),
    auto: measured(auto),
    ...(linked && { linked: measured(linkRead) }),
    secondary: {
      requested: !!secondary,
      returned: !!auto.body?.secondary,
      chunks: supplied.secondary.length,
      limited: !!secondary && !!auto.body?.limited,
      newlyLimited: !!auto.body?.limited && !primary.body?.limited,
    },
  };
}

// A full restoration can replace a clipped first view. Repeated positions count once.
// MobileMem fullAll requires a marked turn per session. allTurnsFull is strict for both sets.
function coverage(target, seen, mobile) {
  const full = target.filter((pair) => seen.has(String(pair)));
  const allTurnsFull = full.length === target.length;
  const sessions = (pairs) => new Set(pairs.map(([s]) => s)).size;
  return {
    fullTurns: full.length,
    fullAll: mobile ? sessions(full) === sessions(target) : allTurnsFull,
    allTurnsFull,
  };
}

function score(row, mobile) {
  const { group, index, expected, earlier, supplied, first, primary, auto, secondary } = row;
  assert.equal(first.requestSha256, row.requestSha256);
  const views = row.hits.flatMap((hit) => [hit, ...hit.supporting]);
  const pairs = (full) => views.filter((v) => v.full === full).map((v) => [v.session, v.turn]);
  const positions = { full: pairs(true), partial: pairs(false), ...supplied };
  const seen = new Set(positions.full.map(String));
  const measure = (cost, visible = seen) => ({
    ...cost,
    ...coverage(expected, visible, mobile),
    ...(earlier && { earlier: coverage(earlier.expected, visible, mobile) }),
  });
  const base = measure(first);
  assert.equal(base.fullTurns, row.fullTurns);
  assert.equal(base.fullAll, row.fullAll);
  if (mobile) assert.equal(base.allTurnsFull, row.allTurnsFull);
  if (earlier) {
    assert.equal(base.earlier.fullTurns, earlier.fullTurns);
    assert.equal(base.earlier.fullAll, earlier.fullAll);
    assert.equal(base.earlier.allTurnsFull, earlier.allTurnsFull);
  }
  for (const pair of [...supplied.restored, ...supplied.chunks, ...supplied.mentions])
    seen.add(String(pair));
  const lead = measure(primary);
  for (const pair of supplied.secondary) seen.add(String(pair));
  const complete = measure(auto);
  // Start again from first. The linked reader cannot inherit an auto-only passage.
  const alternate = row.linked && new Set([...positions.full, ...supplied.linked].map(String));
  const linked = alternate && measure(row.linked, alternate);
  const difference = (a, b) => expected.filter((p) => a.has(String(p)) && !b.has(String(p))).length;
  function gain(a, b) {
    const diff = (x, y) => ({
      fullTurns: y.fullTurns - x.fullTurns,
      fullAll: y.fullAll - x.fullAll,
      allTurnsFull: y.allTurnsFull - x.allTurnsFull,
    });
    return { ...diff(a, b), ...(earlier && { earlier: diff(a.earlier, b.earlier) }) };
  }
  return {
    group,
    index,
    ...(mobile && {
      sourceSha256: row.sourceSha256,
      cutoffSha256: row.cutoffSha256,
      turns: row.turns,
    }),
    expected,
    markedTurns: expected.length,
    ...(earlier && { earlier: earlier.expected, earlierMarkedTurns: earlier.expected.length }),
    positions,
    first: base,
    primary: lead,
    auto: complete,
    ...(linked && {
      linked,
      linkedVsAuto: {
        wins: linked.allTurnsFull && !complete.allTurnsFull,
        losses: complete.allTurnsFull && !linked.allTurnsFull,
        addedTurns: difference(alternate, seen),
        lostTurns: difference(seen, alternate),
      },
    }),
    secondary,
    delta: {
      primary: gain(base, lead),
      secondary: gain(lead, complete),
      auto: gain(base, complete),
      ...(linked && { linked: gain(base, linked), linkedVsAuto: gain(complete, linked) }),
    },
  };
}

function summarize(rows) {
  const sum = (fn) => rows.reduce((n, row) => n + Number(fn(row)), 0);
  function totals(select, keys) {
    return Object.fromEntries(keys.map((key) => [key, sum((row) => select(row)[key])]));
  }
  const temporal = !!rows[0].earlier;
  const linked = !!rows[0].linked;
  function scores(select) {
    const keys = ['fullTurns', 'fullAll', 'allTurnsFull'];
    return {
      ...totals(select, keys),
      ...(temporal && { earlier: totals((row) => select(row).earlier, keys) }),
    };
  }
  const arm = (key) => ({
    ...scores((r) => r[key]),
    ...totals((r) => r[key], ['requestBytes', 'responseBytes']),
    ...(key !== 'first' && {
      requested: sum((r) => r[key].requestBytes > 0),
      returned: sum((r) => r[key].responseBytes > 0),
      ...totals((r) => r[key], ['limited', 'unavailable']),
    }),
  });
  return {
    scored: rows.length,
    markedTurns: sum((r) => r.markedTurns),
    ...(temporal && { earlierMarkedTurns: sum((r) => r.earlierMarkedTurns) }),
    first: arm('first'),
    primary: arm('primary'),
    auto: arm('auto'),
    ...(linked && {
      linked: arm('linked'),
      linkedVsAuto: totals((r) => r.linkedVsAuto, ['wins', 'losses', 'addedTurns', 'lostTurns']),
    }),
    secondary: totals(
      (r) => r.secondary,
      ['requested', 'returned', 'chunks', 'limited', 'newlyLimited'],
    ),
    delta: Object.fromEntries(
      Object.keys(rows[0].delta).map((k) => [k, scores((r) => r.delta[k])]),
    ),
  };
}

function report(raw, mobile) {
  const results = raw.results.map((row) => score(row, mobile));
  const groups = raw.groups.map(({ group, sourceSha256 }) => ({
    group,
    ...(sourceSha256 && { sourceSha256 }),
    ...summarize(results.filter((row) => row.group === group)),
  }));
  return { summary: summarize(results), groups, results };
}

export async function compareAuto(
  dataset,
  worlds,
  linked = false,
  profile = direct,
  linkBytes = maxReadBytes,
) {
  assert.ok(['locomo', 'mobilemem'].includes(dataset));
  assert.equal(typeof linked, 'boolean');
  assert.ok(linkBytes === maxReadBytes || (linked && linkBytes === 8192), 'Invalid linked budget');
  const selected = { ...settings, ...profile.filters };
  const adapter = {
    buildStore,
    observe: (handle, query) => collect(handle, query, linked, profile, linkBytes),
    options: selected,
  };
  const meta = {
    options: selected,
    maxReadBytes,
    ...(linkBytes !== maxReadBytes && { maxLinkedBytes: linkBytes }),
  };
  if (dataset === 'locomo') {
    const raw = await evaluateLocomo(worlds, adapter);
    return { ...meta, skipped: raw.summary.skipped, locomo: report(raw, false) };
  }
  const raw = await evaluateMobileMem(worlds, adapter);
  return {
    ...meta,
    groups: raw.groups,
    temporal: report(raw.temporal, true),
    retrospective: report(raw.retrospective, true),
  };
}

export function linkedCorpus([dataset, path, license, ...extra]) {
  const locomo = dataset === 'locomo';
  if (!path || extra.length || !(locomo ? license : dataset === 'mobilemem' && !license))
    throw new Error('Expected locomo locomo10.json LICENSE.txt or mobilemem mobilemem_data.json');
  const data = readFileSync(path);
  const datasetSha256 = sha(data);
  const licenseSha256 = locomo ? sha(readFileSync(license)) : undefined;
  if (locomo) {
    assert.equal(datasetSha256, '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4');
    assert.equal(licenseSha256, '41003d4a74749c0220e33dd415042164b5a1093ed401f36277234f772d22d3d0');
  } else
    assert.equal(datasetSha256, '73977e068030cee506c32b4cd01cdec788938777450a57312b5f27ce136745b1');
  return { dataset, data, datasetSha256, licenseSha256 };
}

if (import.meta.main) {
  const profile = await benchmarkProfile(process.argv[2]);
  const args = process.argv.slice(profile === direct ? 2 : 3);
  const expanded = args[0] === '--linked-8k';
  const linked = expanded || args[0] === '--linked';
  const { dataset, data, datasetSha256, licenseSha256 } = linkedCorpus(args.slice(linked ? 1 : 0));
  const locomo = dataset === 'locomo';
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const result = await compareAuto(
    dataset,
    JSON.parse(data),
    linked,
    profile,
    expanded ? 8192 : maxReadBytes,
  );
  if (locomo) {
    const { scored, markedTurns } = result.locomo.summary;
    assert.deepEqual([result.locomo.groups.length, scored, markedTurns], [10, 1527, 2329]);
    assert.deepEqual(result.skipped, { adversarial: 446, noEvidence: 4, unresolved: 9 });
  } else {
    const t = result.temporal.summary,
      r = result.retrospective.summary;
    assert.deepEqual(
      [
        result.groups.length,
        t.scored,
        t.markedTurns,
        t.earlierMarkedTurns,
        r.scored,
        r.markedTurns,
      ],
      [2, 56, 163, 90, 1317, 1979],
    );
  }
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(digest(), runnerSha256, 'Runner changed during run');
  console.log(
    JSON.stringify({
      protocol: expanded
        ? 'grouped-auto-linked-8k-v1'
        : linked
          ? 'grouped-auto-linked-v1'
          : 'grouped-auto-v1',
      dataset,
      datasetSha256,
      datasetRevision: locomo
        ? '3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376'
        : '989ba00900bddf4e0d4b0c7dd52f0840a7ee3a54',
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

// Reuse the ordinary reader and its wire audit in the paired page-pin study.
export { audit as auditSupplement, digest as autoDigest, read as readSupplement };
