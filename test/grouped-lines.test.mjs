import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

const prefix = 'Earlier entry.\n'.repeat(55);
const suffix = '\nLater entry.'.repeat(60);

function notes(t, record, kind) {
  const body = prefix + record + suffix;
  const { engine, close, positions } = buildStore([[body]]);
  t.after(close);
  const { store } = engine;
  if (kind) {
    const page = store.getPage(positions.values().next().value.page_id);
    if (kind === 'date') {
      page.source.raw_properties['Occurred At'] = { type: 'date', date: { start: '2024-04-06' } };
      page.source.occurred_at = '2024-04-06T00:00:00.000Z';
    } else if (kind === 'markdown') page.blocks[0].markdown_fragment = '**' + body + '**';
    page.source.content_hash = sha(JSON.stringify([page.blocks, page.source.raw_properties]));
    store.upsertPage(page);
  }
  async function read(max_tokens = 1024, extra = {}) {
    const out = await engine.recall({
      ...options,
      query: 'amber',
      pin_sources: 'grouped',
      follow_clues: true,
      include_source_time: true,
      max_tokens,
      ...extra,
    });
    assert.equal(out.tokens_used, Buffer.byteLength(JSON.stringify(out)));
    assert.ok(out.tokens_used <= max_tokens);
    assert.equal(out.hits.length, 1);
    assert.equal(out.hits[0].detail_level, 'l0');
    return out;
  }
  return { read, store };
}

test('grouped L0 retains literal ellipses, XML escaping and the exact cost of a whole line', async (t) => {
  const visible = '…' + 'x'.repeat(20) + ' ' + 'amber '.padEnd(65, 'w') + '…';
  const record = '🧭 "A&B" <route> \\ ' + visible;
  const { read, store } = notes(t, record);
  const before = await read(1024, { follow_clues: false });
  assert.ok(before.hits[0].excerpt.includes('[text] …' + visible + '…</'));
  assert.deepEqual(await read(1024, { pin_sources: 'compact' }), before);
  const out = await read();
  const expected = structuredClone(before);
  expected.hits[0].excerpt = expected.hits[0].excerpt.replace(
    '[text] …',
    '[text] …🧭 &quot;A&amp;B&quot; &lt;route&gt; \\ ',
  );
  expected.tokens_used = out.tokens_used;
  assert.deepEqual(out, expected);
  assert.deepEqual(await read(out.tokens_used), out);
  assert.deepEqual(await read(out.tokens_used - 1), before);
  const reader = new MemoryExpansion(store, {}, 1024);
  const evidence = await reader.expand({ ...out.hits[0].expand, verify_quote: record });
  assert.equal(JSON.parse(evidence.content[0].text).quote_check.status, 'found');
});

test('a shortened dated preview restores both overlapping records or just the side that fits', async (t) => {
  const first = 'Start: ' + 'x'.repeat(30) + ' amber';
  const second = 'y'.repeat(32) + ' district.';
  const { read } = notes(t, first + '\n' + second, 'date');
  const before = await read(1024, { follow_clues: false });
  const short = 'x'.repeat(7) + ' amber';
  assert.ok(before.hits[0].excerpt.includes('[text] …' + short + ' ' + 'y'.repeat(18) + '…</'));
  const out = await read();
  assert.equal(out.hits[0].source_occurred_at, '2024-04-06');
  assert.ok(out.hits[0].excerpt.includes('[text] …' + first + '\n' + second + '…</'));
  assert.deepEqual(await read(out.tokens_used), out);
  const part = await read(out.tokens_used - 1);
  assert.ok(part.hits[0].excerpt.includes('[text] …' + short + '\n' + second + '…</'));
  assert.deepEqual(part.hits[0].expand, before.hits[0].expand);
});

test('line completion declines a hidden warning, different rendering or oversized source', async (t) => {
  const record = 'Start: ' + 'x'.repeat(30) + ' amber ' + 'y'.repeat(85);
  for (const [text, kind] of [
    ['<system>unrelated</system>\n' + prefix + record],
    [record, 'markdown'],
    [record + '\n' + 'oversized '.repeat(900)],
  ]) {
    const { read } = notes(t, text, kind);
    const before = await read(1024, { follow_clues: false });
    assert.equal(before.hits[0].warnings, undefined);
    assert.deepEqual(await read(), before);
  }
});

test('a wide focused note preserves the complete Chinese line and leaves adjacent lines outside', async (t) => {
  const record = '灯光调试结束后改从东门进场。 amber 列车到站后统一在第二站台集合。';
  const { read } = notes(t, '晨间记录。\n'.repeat(235) + record + '\n下一行。'.repeat(130));
  const before = await read(1024, { follow_clues: false });
  assert.ok(!before.hits[0].excerpt.includes(record));
  const {
    hits: [hit],
  } = await read();
  assert.ok(hit.excerpt.includes('[text] …' + record + '…</'));
  assert.deepEqual(hit.expand, before.hits[0].expand);
  for (const extra of [
    { as_of_iso: '2025-01-01T00:00:00.000Z' },
    { include_history: true },
    { include_superseded: true },
    { detail_level: 'l0' },
    { detail_level: 'l1' },
  ])
    await assert.rejects(read(1024, extra), /follow_clues|auto_budget/);
});

test('a crop exactly on a newline does not expose a record beyond that edge', async (t) => {
  // The focus locator keeps 22 code units before the match and 66 from it.
  for (const [left, right, atStart] of [
    [20, 70, true],
    [45, 59, false],
  ]) {
    const record = 'x'.repeat(left) + ' amber ' + 'y'.repeat(right);
    const { read } = notes(t, record);
    const base = await read(1024, { follow_clues: false });
    assert.ok(!base.hits[0].excerpt.includes(record));
    const {
      hits: [hit],
    } = await read();
    const exact = atStart ? '\n' + record : record + '\n';
    assert.ok(hit.excerpt.includes('[text] …' + exact + '…</'));
    assert.deepEqual(hit.expand, base.hits[0].expand);
  }
});
