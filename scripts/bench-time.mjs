// Paired LongMemEval_S disclosure on one date-aware index per question.
// No answer labels, question dates or session names enter the index.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answerRecall } from '../dist/service/evidence.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { evaluate, summarize } from './bench-evidence.mjs';
import { scoringCopy } from './bench-pins.mjs';
import { buildStore, buildDigest, runnerDigest, options, sha } from './evidence-utils.mjs';

const dataset = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';

// No offset in this corpus. Apply one synthetic clock to questions and notes,
// retaining exactly the supplied calendar day, hour and minute.
export function clock(value) {
  const m = /^(\d{4})\/(\d\d)\/(\d\d) \(\w+\) (\d\d:\d\d)$/.exec(value);
  assert.ok(m, 'Unexpected dataset clock');
  const timestamp = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':00Z';
  assert.equal(new Date(timestamp).toISOString(), timestamp.slice(0, -1) + '.000Z');
  return timestamp;
}

function populate(handle, dates) {
  const store = handle.engine.store;
  const pages = new Map();
  for (const { page_id, session } of handle.positions.values()) {
    if (pages.has(page_id)) continue;
    const page = store.getPage(page_id);
    const start = dates[session];
    pages.set(page_id, start);
    Object.assign(page.source, {
      raw_properties: { 'Occurred At': { type: 'date', date: { start } } },
      occurred_at: new Date(start).toISOString(),
      valid_from: '2000-01-01T00:00:00.000Z',
    });
    store.upsertPage(page);
  }
  return pages;
}

async function audit(reader, response, pages, dated) {
  let pins = 0,
    dateBytes = 0;
  for (const hit of response.hits) {
    const expected = pages.get(hit.page_id);
    assert.ok(expected);
    assert.equal(hit.source_occurred_at, dated ? expected : undefined);
    if (dated) dateBytes += Buffer.byteLength(JSON.stringify({ source_occurred_at: expected })) - 1;
    for (const part of [hit, ...(hit.supporting_passages ?? [])]) {
      if (part !== hit) assert.ok(!Object.hasOwn(part, 'source_occurred_at'));
      assert.equal(part.page_id, hit.page_id);
      const wire = await reader.expand(part.expand);
      const result = JSON.parse(wire.content[0].text);
      assert.equal(result.source_version, part.expand.expected_version);
      assert.equal(result.chunks.length, 1);
      const [chunk] = result.chunks;
      assert.equal(chunk.page_id, hit.page_id);
      assert.equal(chunk.chunk_id, part.expand.chunk_ids[0]);
      assert.equal(chunk.source_occurred_at, expected);
      pins++;
    }
  }
  return { pins, dateBytes };
}

export async function evaluateTime(item, onPreview) {
  const dates = item.haystack_dates.map(clock);
  const asked_at = clock(item.question_date);
  assert.equal(dates.length, item.haystack_sessions.length);
  const result = {};
  let store;
  try {
    let pages;
    for (const arm of ['plain', 'dated']) {
      const dated = arm === 'dated';
      const input = dated
        ? answerRecall(item.question, asked_at)
        : { ...options, query: item.question, pin_sources: 'compact' };
      const anchorBytes = dated ? Buffer.byteLength(JSON.stringify({ asked_at })) - 1 : 0;
      assert.equal(input.max_tokens + anchorBytes, options.max_tokens);
      let response, ms;
      const observation = await evaluate(item, (sessions) => {
        if (!store) {
          store = buildStore(sessions);
          pages = populate(store, dates);
        }
        return {
          positions: store.positions,
          close() {},
          engine: {
            async recall({ query }) {
              assert.equal(query, input.query);
              const start = performance.now();
              response = await store.engine.recall(input);
              ms = performance.now() - start;
              return scoringCopy(JSON.stringify(response), 'compact');
            },
          },
        };
      });
      const chargedBytes = observation.bytes + anchorBytes;
      assert.ok(chargedBytes <= options.max_tokens);
      const verified = await audit(
        new MemoryExpansion(store.engine.store, {}, 1024),
        response,
        pages,
        dated,
      );
      const timedInputSha256 = sha(JSON.stringify([observation.inputSha256, dates, asked_at]));
      result[arm] = {
        ...observation,
        ms,
        timedInputSha256,
        anchorBytes,
        chargedBytes,
        ...verified,
      };
      onPreview?.(arm, response, dated ? asked_at : undefined);
    }
    return result;
  } finally {
    store?.close();
  }
}

const total = (list, key) => list.reduce((n, r) => n + r[key], 0);
export function summarizeTime(pairs) {
  const arms = {};
  for (const name of ['plain', 'dated']) {
    const items = pairs.map((p) => p[name]);
    arms[name] = {
      ...summarize(items),
      chargedBytes: total(items, 'chargedBytes'),
      anchorBytes: total(items, 'anchorBytes'),
      dateBytes: total(items, 'dateBytes'),
      verifiedPins: total(items, 'pins'),
      maxCharged: Math.max(...items.map((x) => x.chargedBytes)),
    };
  }
  return {
    ...arms,
    wins: pairs.filter((p) => p.dated.fullAll && !p.plain.fullAll).length,
    losses: pairs.filter((p) => p.plain.fullAll && !p.dated.fullAll).length,
  };
}

const digest = () =>
  sha(
    JSON.stringify(
      [
        import.meta.url,
        new URL('./bench-evidence.mjs', import.meta.url),
        new URL('./bench-pins.mjs', import.meta.url),
      ].map(runnerDigest),
    ),
  );

if (import.meta.main) {
  const raw = readFileSync(process.argv[2]);
  assert.equal(sha(raw), dataset);
  const engineSha256 = buildDigest(),
    runnerSha256 = digest();
  const results = [];
  for (const [index, row] of JSON.parse(raw).entries()) {
    if (row.question_id.endsWith('_abs')) continue;
    results.push({ index, type: row.question_type, ...(await evaluateTime(row)) });
    if (results.length % 50 === 0) console.error('Paired', results.length);
  }
  const summary = summarizeTime(results);
  assert.deepEqual([summary.plain.scored, summary.dated.aligned], [470, 438]);
  assert.equal(engineSha256, buildDigest());
  assert.equal(runnerSha256, digest(), 'Benchmark code changed during run');
  console.log(
    JSON.stringify({
      protocol: 'longmemeval-source-time-v1',
      datasetSha256: dataset,
      engineSha256,
      runnerSha256,
      summary,
      results,
    }),
  );
}
