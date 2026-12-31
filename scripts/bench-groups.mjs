// Two independently built indexes. Score the original recall bytes before opening any pin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkDecision, direct } from './benchmark-profile.mjs';
import { evaluateLocomo } from './bench-locomo.mjs';
import { evaluateMobileMem } from './bench-mobilemem.mjs';
import { buildDigest, buildStore, observe, options, runnerDigest, sha } from './evidence-utils.mjs';

const hash = (value) => sha(JSON.stringify(value));
const beforeOptions = Object.freeze({ ...options, pin_sources: 'compact' });
const afterOptions = Object.freeze({ ...beforeOptions, pin_sources: 'grouped' });
const runners = [
  'benchmark-profile',
  'bench-groups',
  'bench-locomo',
  'bench-mobilemem',
  'bench-pins',
  'bench-evidence',
  'compact-observer',
];
const digest = () =>
  hash(runners.map((name) => runnerDigest(new URL(name + '.mjs', import.meta.url))));

export function validatePin(pin, length, filters) {
  const { chunk_ids, expected_version } = pin;
  assert.deepEqual(pin, { chunk_ids, expected_version, ...filters });
  assert.match(expected_version, /^[\w-]{43}$/u);
  assert.ok(Array.isArray(chunk_ids) && chunk_ids.length === length, 'Pin cardinality mismatch');
  assert.equal(new Set(chunk_ids).size, length, 'Duplicate selector');
  for (const id of chunk_ids) assert.match(id, /^block:.+/u);
}

function identify(part, id) {
  assert.ok(!('block_id' in part) && !('chunk_id' in part), 'Ambiguous block locator');
  Object.defineProperties(part, {
    block_id: { value: id.slice(6) },
    chunk_id: { value: id },
  });
}

// These datasets contain native paragraphs only. Expose the locators already
// present on the wire to observe(), without serializing any additional fields.
export function scoringCopy(wire, filters = direct.filters) {
  const copy = JSON.parse(wire);
  for (const main of copy.hits) {
    if (!('grouped_passages' in main)) {
      if ('supporting_passages' in main)
        assert.ok(
          Array.isArray(main.supporting_passages) && main.supporting_passages.length <= 6,
          'Invalid page size',
        );
      for (const part of [main, ...(main.supporting_passages ?? [])]) {
        assert.ok(!('grouped_passages' in part), 'Nested group');
        validatePin(part.expand, 1, filters);
        identify(part, part.expand.chunk_ids[0]);
      }
      continue;
    }
    const parts = main.grouped_passages;
    assert.ok(!('supporting_passages' in main), 'Ambiguous group');
    assert.ok(Array.isArray(parts) && parts.length > 0 && parts.length <= 6, 'Invalid group size');
    validatePin(main.expand, parts.length + 1, filters);
    identify(main, main.expand.chunk_ids[0]);
    Object.defineProperty(main, 'supporting_passages', { value: parts });
    for (const [i, part] of parts.entries()) {
      assert.ok(
        Object.keys(part).every((k) =>
          ['detail_level', 'excerpt', 'matched_via', 'warnings'].includes(k),
        ),
        'Unexpected group member field',
      );
      assert.ok(typeof part.excerpt === 'string' && ['l1', 'l2'].includes(part.detail_level));
      if ('warnings' in part) assert.ok(Array.isArray(part.warnings));
      identify(part, main.expand.chunk_ids[i + 1]);
      Object.defineProperties(part, {
        page_id: { value: main.page_id },
        trust_tier: { value: main.trust_tier },
      });
    }
  }
  assert.equal(JSON.stringify(copy), wire);
  return copy;
}

// Expansion is a binding check only. Return the single-block selectors from the
// same snapshot to allow a direct comparison with the compact arm.
export async function verifyPins(engine, response, profile = direct) {
  const reader = profile.reader(engine);
  const pins = [];
  async function reopen(pin, parts, index) {
    validatePin(pin, parts.length, profile.filters);
    const expanded = JSON.parse((await reader.expand(pin)).content[0].text);
    if (profile.filters.decision_context) checkDecision(response.hits, index, expanded);
    assert.equal(expanded.source_version, pin.expected_version);
    assert.equal(expanded.next_offset, null);
    assert.equal(expanded.chunks.length, parts.length);
    for (const [i, part] of parts.entries()) {
      const chunk = expanded.chunks[i];
      assert.equal(chunk.page_id, parts[0].page_id);
      assert.equal(chunk.page_id, part.page_id);
      assert.equal(chunk.chunk_id, pin.chunk_ids[i]);
      assert.equal(chunk.chunk_id, part.chunk_id);
      assert.equal(chunk.block_id, part.block_id);
      assert.equal(chunk.content_trust_tier, part.trust_tier);
      if (part.detail_level === 'l2') {
        assert.equal(chunk.next_text_offset, null);
        assert.equal(chunk.text, part.excerpt);
      }
      const single = parts.length === 1 ? pin : chunk.expand;
      validatePin(single, 1, profile.filters);
      assert.equal(single.chunk_ids[0], part.chunk_id);
      pins.push(single);
    }
  }
  for (const [index, main] of response.hits.entries()) {
    const parts = [main, ...(main.supporting_passages ?? [])];
    if (main.grouped_passages) await reopen(main.expand, parts, index);
    else for (const part of parts) await reopen(part.expand, [part], index);
  }
  return pins;
}

// Reconstruct the complete prior compact response. Only grouped pages may
// have a suffix. Their views inherit page and trust, never a replacement pin.
export function checkAdditions(before, after, measured, pins) {
  const added = [];
  let cursor = 0;
  assert.equal(after.hits.length, before.hits.length, 'Page count changed');
  const restored = after.hits.map((hit, i) => {
    const old = before.hits[i];
    const { grouped_passages: parts, ...main } = hit;
    if (!parts) {
      cursor += 1 + (hit.supporting_passages?.length ?? 0);
      return hit;
    }
    const keep = old.supporting_passages?.length ?? 0;
    assert.ok(parts.length >= keep, 'Prior evidence removed');
    main.expand = pins[cursor++];
    if (old.supporting_passages) main.supporting_passages = [];
    for (const [j, part] of parts.entries()) {
      const expand = pins[cursor++];
      if (j < keep) {
        main.supporting_passages.push({
          ...part,
          page_id: hit.page_id,
          trust_tier: hit.trust_tier,
          expand,
        });
        continue;
      }
      const { session, turn, full } = measured[i].supporting[j];
      assert.equal(session, measured[i].session, 'Cross-page addition');
      assert.ok(full && part.detail_level === 'l2', 'Incomplete addition');
      assert.ok(!part.warnings?.length, 'Warning on addition');
      const via = part.matched_via === undefined ? 'retrieval' : part.matched_via;
      assert.ok(['nearby', 'retrieval'].includes(via), 'Unexpected origin');
      added.push({ session, turn, via, main: false });
    }
    return main;
  });
  assert.equal(cursor, pins.length);
  assert.ok(added.length <= 6, 'Too many additions');
  assert.deepEqual(
    { ...after, tokens_used: before.tokens_used, hits: restored },
    before,
    'Prior evidence changed',
  );
  return added;
}

function delta(a, b) {
  assert.equal(a.results.length, b.results.length);
  for (const [i, old] of a.results.entries()) {
    const row = b.results[i];
    for (const key of [
      'group',
      'index',
      'sourceSha256',
      'cutoffSha256',
      'expected',
      'category',
      'sessions',
      'turns',
    ])
      assert.deepEqual(row[key], old[key], 'Unpaired ' + key);
    for (const item of [old, row]) assert.equal(item.actualRequestSha256, item.requestSha256);
    assert.deepEqual(row.earlier?.expected, old.earlier?.expected);
    assert.equal(row.sessionAll, old.sessionAll);
    assert.equal(
      row.pins - row.added.length,
      old.hits.reduce((n, h) => n + 1 + h.supporting.length, 0),
    );
    const marked = row.added.filter(({ session, turn }) =>
      row.expected.some(([s, t]) => session === s && turn === t),
    );
    assert.equal(
      row.fullTurns - old.fullTurns,
      marked.length,
      'Unexplained change in marked turns',
    );
  }
  const additions = b.results.flatMap((row) => row.added);
  const gains = (key) => b.summary[key] - a.summary[key];
  return {
    questions: b.results.length,
    changed: b.results.filter((row) => row.added.length).length,
    kept: b.results.reduce((n, row) => n + row.pins, 0) - additions.length,
    addedPages: additions.filter((item) => item.main).length,
    addedPassages: additions.length,
    addedMarkedTurns: gains('fullTurns'),
    addedFullAll: gains('fullAll'),
    ...(a.summary.earlier
      ? { addedEarlierFullAll: b.summary.earlier.fullAll - a.summary.earlier.fullAll }
      : {}),
  };
}

export async function compareGroups(dataset, worlds) {
  assert.ok(['locomo', 'mobilemem'].includes(dataset));
  const evaluate = dataset === 'locomo' ? evaluateLocomo : evaluateMobileMem;
  const originals = [];
  let cursor = 0;
  const run = (settings, grouped) =>
    evaluate(worlds, {
      options: settings,
      buildStore(sessions) {
        return { ...buildStore(sessions), sourceSha256: hash(sessions) };
      },
      async observe({ engine, positions, sourceSha256 }, query) {
        const request = { query, ...settings };
        const actualRequestSha256 = hash(request);
        const start = performance.now();
        const result = await engine.recall(request);
        const ms = performance.now() - start;
        const wire = JSON.stringify(result);
        const response = scoringCopy(wire);
        const measured = await observe(
          { engine: { recall: async () => response }, positions },
          query,
        );
        assert.equal(measured.responseSha256, sha(wire));
        assert.equal(measured.bytes, Buffer.byteLength(wire));
        const row = { ...measured, sourceSha256, actualRequestSha256, ms };
        if (!grouped) {
          assert.ok(
            response.hits.every((hit) => !hit.grouped_passages),
            'Grouped baseline',
          );
          originals.push({ sourceSha256, actualRequestSha256, wire });
          return row;
        }
        const old = originals[cursor++];
        assert.equal(old.sourceSha256, sourceSha256);
        assert.equal(old.actualRequestSha256, hash({ query, ...beforeOptions }));
        const pins = await verifyPins(engine, response);
        const added = checkAdditions(JSON.parse(old.wire), response, measured.hits, pins);
        return { ...row, added, pins: pins.length };
      },
    });
  const before = await run(beforeOptions, false);
  const after = await run(afterOptions, true);
  assert.equal(cursor, originals.length);
  const changes =
    dataset === 'locomo'
      ? { locomo: delta(before, after) }
      : {
          temporal: delta(before.temporal, after.temporal),
          retrospective: delta(before.retrospective, after.retrospective),
        };
  return { options: { before: beforeOptions, after: afterOptions }, delta: changes, before, after };
}

if (import.meta.main) {
  const [dataset, path, license, ...extra] = process.argv.slice(2);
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
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const probe = buildStore([['Cobalt paper arrives today.', 'Cobalt paper ships tomorrow.']]);
  try {
    const response = await probe.engine.recall({ query: 'Cobalt paper', ...afterOptions });
    assert.ok(response.hits[0]?.grouped_passages?.length, 'Rebuild with grouped pin support');
  } finally {
    probe.close();
  }
  const comparison = await compareGroups(dataset, JSON.parse(data));
  for (const arm of [comparison.before, comparison.after]) {
    if (locomo) {
      const { total, scored, markedTurns, skipped } = arm.summary;
      assert.deepEqual([arm.groups.length, total, scored, markedTurns], [10, 1986, 1527, 2329]);
      assert.deepEqual(skipped, { adversarial: 446, noEvidence: 4, unresolved: 9 });
    } else {
      const { summary: t } = arm.temporal,
        { summary: r } = arm.retrospective;
      assert.deepEqual(
        [
          arm.groups.length,
          ...['total', 'emptyEvidence', 'prefixes'].map((k) =>
            arm.groups.reduce((n, g) => n + g[k], 0),
          ),
          t.scored,
          t.markedSessions,
          t.markedTurns,
          t.earlier.markedSessions,
          t.earlier.markedTurns,
          r.scored,
          r.markedSessions,
          r.markedTurns,
        ],
        [2, 1319, 2, 54, 56, 124, 163, 68, 90, 1317, 1385, 1979],
      );
    }
  }
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(digest(), runnerSha256, 'Runner changed during run');
  console.log(
    JSON.stringify({
      protocol: 'compact-groups-v1',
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
      ...comparison,
    }),
  );
}
