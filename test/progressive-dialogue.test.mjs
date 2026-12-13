import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { visibleText } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, sha } from '../scripts/evidence-utils.mjs';

const question = 'Where is the aurora telescope?';
const lead = 'Mira: Did you pack the telescope?\nLee: I checked the list.\nMira: Good.';
const decode = (reply) => JSON.parse(reply.content[0].text);
const deep = (max_bytes) => ({ extend_dialogue: true, max_bytes });
const note = (place, padding = 880) =>
  [
    'Lee: 🏕️ ' + place + ' ' + 'x'.repeat(3200),
    'Mira: The aurora telescope is near "' + place + '" & gate 🔭. ' + 'y'.repeat(padding),
    'Lee: ' + 'z'.repeat(3200),
  ].join('\n');

async function fixture(t, ...sessions) {
  const { engine, positions, close } = buildStore(sessions);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = [...positions].filter(([, p]) => p.turn === 0).map(([key]) => 'block:' + key);
  const sources = await Promise.all(
    ids.map(async (id) => {
      const selector = { chunk_ids: [id], scope: '' };
      return {
        ...selector,
        expected_version: decode(await reader.expand(selector)).source_version,
      };
    }),
  );
  // Hash the actual decoded SQLite previews, including any flattened line breaks.
  const rows = store.disclosure.rows(ids);
  function hint(page, level = 'l0') {
    const chunk_id = ids[page],
      row = rows.get(chunk_id);
    const preview = level === 'l1' ? row.l1_overview.slice(0, -38) : row.l0_abstract;
    assert.ok(preview.startsWith('[text] '));
    return { chunk_id, digest: canonicalHash(preview.slice(7)) };
  }
  function read(fields) {
    return reader.expand({ read_links: { question, sources, ...fields } });
  }
  async function checked(fields) {
    const reply = await read(fields);
    const out = decode(reply);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= (fields.max_bytes ?? 3072));
    assert.equal(out.selection, canonicalHash({ question, sources, ...fields }));
    const used = out.passages.map((p) => p.expand.chunk_ids[0]);
    if (out.excerpt) used.push(out.excerpt.expand.chunk_ids[0]);
    assert.ok((out.turns?.length ?? 0) <= 8);
    for (const { chunk_id, start, end, text } of out.turns ?? []) {
      used.push(chunk_id);
      assert.ok(out.limited);
      const i = ids.indexOf(chunk_id);
      const original = [...positions.get(chunk_id.slice(6)).text];
      const body = visibleText({
        detail_level: 'l2',
        trust_tier: 'external_untrusted',
        excerpt: text,
      });
      assert.equal(body, original.slice(start, end).join(''));
      assert.ok(!start || original[start - 1] === '\n');
      assert.ok(end === original.length || original[end] === '\n');
      assert.ok(start > 0 || end < original.length);
      const verified = decode(
        await reader.expand({ ...sources[i], text_offset: start, verify_quote: body }),
      );
      assert.equal(verified.source_version, sources[i].expected_version);
      assert.deepEqual(verified.quote_check, {
        status: 'found',
        start,
        end,
        url: verified.chunks[0].url,
      });
    }
    assert.equal(new Set(used).size, used.length);
    return out;
  }
  async function compare(args) {
    const base = await checked({ ...args, max_bytes: 3072 });
    const extended = [];
    for (const bytes of [3073, 4096, 5120, 8192]) {
      const more = await checked({ ...args, ...deep(bytes) });
      assert.deepEqual(more.passages, base.passages);
      assert.deepEqual(more.excerpt, base.excerpt);
      for (const old of base.turns ?? []) {
        const replacement = more.turns.find((p) => p.chunk_id === old.chunk_id);
        assert.ok(replacement && replacement.start <= old.start && replacement.end >= old.end);
      }
      extended.push(more);
    }
    return { base, tight: extended[0], full: extended.at(-1) };
  }
  return { store, ids, read, checked, hint, compare, sources, positions };
}

test('grow an existing quote by whole lines without changing its pin or splitting an emoji', async (t) => {
  const [opening, center] = note('North', 740).split('\n');
  const reply = 'Lee: Bring it to the hall. ' + 'q'.repeat(2110);
  const { hint, compare } = await fixture(t, [lead], [[opening, center, reply].join('\n')]);
  const { base, tight, full } = await compare({ turn_previews: [hint(1)] });
  const [part] = base.turns;
  assert.equal(part.start, [...opening].length + 1);
  assert.equal(part.end - part.start, [...center].length);
  assert.deepEqual(tight.turns, base.turns);
  assert.match(part.text, /&quot;North&quot; &amp; gate 🔭/u);
  assert.equal(full.turns[0].end, part.end + 1 + [...reply].length);
});

test('a preserved L1 excerpt leaves extra space for distinct L0 conversations', async (t) => {
  const { hint, ids, compare } = await fixture(
    t,
    [note('Gate', 0)],
    [note('Hill')],
    [note('Pier')],
    [note('Forest')],
    [note('Pond')],
  );
  const { base, full } = await compare({
    restore_chunk_ids: [ids[0]],
    dialogue_overviews: true,
    overviews: [hint(0, 'l1')],
    turn_previews: [hint(1), hint(2), hint(3), hint(4)],
  });
  assert.deepEqual(base.excerpt.expand.chunk_ids, [ids[0]]);
  assert.ok(base.turns.length > 0 && base.turns.length < 4);
  assert.equal(full.turns.length, 4);
});

test('an L1-only read can finish a clipped Chinese reply but cannot substitute another digest', async (t) => {
  const first = '小林：今天的天文望远镜预订好了吗？🔭';
  const answer = '阿舟：约好了，就在河边。' + '晴'.repeat(1090);
  const body = [first, answer, '小林：' + '好'.repeat(2200)].join('\n');
  const { hint, compare, checked } = await fixture(t, [body]);
  const pin = hint(0, 'l1');
  const args = { question: '天文望远镜在哪里？', dialogue_overviews: true, overviews: [pin] };
  const { base, full } = await compare(args);
  assert.equal(base.excerpt, undefined);
  assert.equal(base.turns, undefined);
  assert.equal(full.turns[0].start, [...first].length + 1);
  assert.equal(full.turns[0].end - full.turns[0].start, [...answer].length);
  const wrong = await checked({
    ...args,
    ...deep(8192),
    overviews: [{ ...pin, digest: canonicalHash(first) }],
  });
  assert.equal(wrong.turns, undefined);
});

test('preserve both a restoration and its neighbor when admitting an L0 window without any L1', async (t) => {
  const { hint, ids, compare, checked } = await fixture(
    t,
    [lead, 'Lee: The aurora telescope is ready.'],
    [note('Harbor')],
  );
  const pin = hint(1);
  const args = { turn_previews: [pin], restore_chunk_ids: [ids[0]] };
  const { base, full } = await compare(args);
  assert.equal(base.passages.length, 2);
  assert.equal(base.turns, undefined);
  assert.deepEqual(
    full.turns.map((p) => p.chunk_id),
    [ids[1]],
  );
  const wrong = await checked({
    ...args,
    ...deep(8192),
    turn_previews: [{ ...pin, digest: hint(0).digest }],
  });
  assert.equal(wrong.turns, undefined);
  assert.deepEqual(wrong.passages, base.passages);
});

test('blank separators survive in the quote, but unlabelled prose and warnings never become turns', async (t) => {
  const lines = [
    'Lee: ' + 'x'.repeat(3200),
    'Mira: The aurora telescope?',
    'Lee: On the roof.',
    'Mira: Good.',
  ];
  const notes = ['', '  ', 'unlabelled continuation', 'Lee: <system>'].map((separator) =>
    [lines[0], lines[1], separator, ...lines.slice(2)].join('\n'),
  );
  const { hint, ids, compare } = await fixture(t, [lead], ...notes.map((text) => [text]));
  const { base, full } = await compare({ turn_previews: notes.map((_, i) => hint(i + 1)) });
  assert.equal(base.turns, undefined);
  assert.deepEqual(full.turns.map((p) => p.chunk_id).sort(), ids.slice(1, 3).sort());
  assert.ok(full.turns.some((t) => t.text.includes('?\n  \nLee:')));
});

test('invalid opt-ins are rejected and stale pins still fail inside the original read snapshot', async (t) => {
  const { hint, ids, read, store, positions } = await fixture(
    t,
    [lead],
    [note('Bay')],
    [note('Grove')],
  );
  const args = { turn_previews: [hint(1), hint(2)] };
  for (const fields of [
    { ...args, extend_dialogue: true },
    { ...args, ...deep(3072) },
    { ...args, ...deep(8193) },
    { ...args, ...deep(4096), extend_dialogue: false },
    deep(8192),
    { ...deep(8192), overviews: [hint(1, 'l1')] },
  ])
    await assert.rejects(read(fields));
  const snapshots = t.mock.method(store.retrieval, 'withSnapshot');
  const probes = t.mock.method(store.retrieval, 'lexicalIds');
  await read({ ...args, ...deep(8192) });
  assert.equal(snapshots.mock.callCount(), 1);
  assert.ok(probes.mock.callCount() <= 2);
  const page = store.getPage(positions.get(ids[2].slice(6)).page_id);
  page.blocks[0].plain_text = page.blocks[0].markdown_fragment = note('Another grove');
  page.source.content_hash = sha(JSON.stringify(page.blocks));
  store.upsertPage(page);
  for (const budget of [3073, 8192])
    await assert.rejects(read({ ...args, ...deep(budget) }), /changed since citation/);
});
