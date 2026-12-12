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
