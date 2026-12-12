import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore, options } from '../scripts/evidence-utils.mjs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

const query = 'Where did I file the kiln calibration certificate?';
const lead =
  'The kiln calibration certificate goes with the firing log. ' +
  'I checked the meter, compared both readings and recorded the difference. '.repeat(18) +
  'I filed it in the red binder on shelf seven.';
const notes = [[lead], ['The kiln needs a new gasket.', 'I cleaned the kiln in May.']];

function notebook(t, pages) {
  const { engine, close } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  return async (question, budget) => {
    const response = await engine.recall({
      ...options,
      query: question,
      max_tokens: budget,
      pin_sources: 'compact',
    });
    assert.equal(response.tokens_used, Buffer.byteLength(JSON.stringify(response)));
    assert.ok(response.tokens_used <= budget);
    const [first] = response.hits;
    const full = await reader.expand(first.expand);
    const expanded = JSON.parse(full.content[0].text);
    assert.equal(expanded.source_version, first.expand.expected_version);
    assert.equal(expanded.chunks[0].chunk_id, first.expand.chunk_ids[0]);
    assert.ok(expanded.chunks[0].text.includes(pages[0][0]));
    return response.hits;
  };
}

test('a complete lexical lead fits ahead of an incidental detail on another page', async (t) => {
  const read = notebook(t, notes);
  const [first, other] = await read(query, 2600);
  assert.equal(first.detail_level, 'l2');
  assert.ok(first.excerpt.includes(lead));
  assert.ok(notes[1].some((text) => other.excerpt.includes(text)));
  const [wide, extra] = await read(query, 3400);
  assert.deepEqual(wide.expand, first.expand);
  assert.deepEqual(other.expand, extra.expand);
  assert.equal(extra.supporting_passages.length, 1);
});

test('an oversized lead keeps its original expansion and leaves room for other evidence', async (t) => {
  const read = notebook(t, notes);
  const [first, other] = await read(query, 2300);
  assert.equal(first.detail_level, 'l1');
  assert.doesNotMatch(first.excerpt, /shelf seven/);
  for (const text of notes[1])
    assert.ok([other, ...other.supporting_passages].some((part) => part.excerpt.includes(text)));
  const [wide] = await read(query, 3400);
  assert.deepEqual(first.expand, wide.expand);
});

test('a second personal reading takes precedence over completing the same long log', async (t) => {
  const heading = 'Use the kiln calibration readings log. '.repeat(36);
  const april = 'I recorded a kiln reading of 940 degrees in April.';
  const may = 'I recorded a kiln reading of 970 degrees in May.';
  const question = 'What kiln calibration readings did I record?';
  const [single] = await notebook(t, [[heading, april]])(question, 2600);
  assert.equal(single.detail_level, 'l2');
  assert.ok(single.supporting_passages[0].excerpt.includes(april));
  const [both] = await notebook(t, [[heading, april, may]])(question, 2600);
  assert.equal(both.detail_level, 'l1');
  assert.equal(both.supporting_passages.length, 2);
  for (const text of [april, may])
    assert.ok(both.supporting_passages.some((p) => p.excerpt.includes(text)));
});

test('a nonpersonal lookup keeps the answer at the end of a long lexical lead', async (t) => {
  const report =
    'The kiln calibration certificate goes with the firing log. ' +
    'The meter was checked, the readings compared and the difference recorded. '.repeat(18) +
    'The original was filed in the red binder on shelf seven.';
  const service = 'The kiln was serviced in May 2024.';
  const manual = 'Routine kiln maintenance is recommended. '.repeat(14);
  const other = 'The kiln needs a new gasket.';
  // A short match can start in the first slot or move ahead of a longer one.
  for (const [question, extras] of [
    ['Where did you file the kiln calibration certificate?', [service]],
    ['Where was the kiln calibration certificate filed?', [manual, service]],
  ]) {
    const read = notebook(t, [[report, ...extras], [other]]);
    const [first, second] = await read(question, 2600);
    assert.equal(first.detail_level, 'l2');
    assert.ok(first.excerpt.includes(report));
    assert.ok(second.excerpt.includes(other));
    const [wide] = await read(question, 3400);
    assert.deepEqual(first.expand, wide.expand);
    assert.ok(wide.supporting_passages.some((part) => part.excerpt.includes(service)));
  }
});

test('a recommendation keeps a short preference ahead of a long lexical match', async (t) => {
  const guide =
    'The kiln calibration workshop covers kiln calibration methods. ' +
    'First check the meter against the readings in the maintenance guide. '.repeat(20);
  const preference = 'I prefer a weekend kiln workshop.';
  const read = notebook(t, [[guide, preference], ['The kiln needs a gasket.']]);
  const [recommendation] = await read('Can you recommend a kiln calibration workshop?', 2600);
  assert.notEqual(recommendation.detail_level, 'l2');
  assert.ok(recommendation.supporting_passages.some((s) => s.excerpt.includes(preference)));
  const [direct] = await read('What does the kiln calibration workshop cover?', 2600);
  assert.equal(direct.detail_level, 'l2');
});
