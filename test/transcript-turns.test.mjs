import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { visibleText } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { indirectDialogue } from '../dist/service/transcript-turns.js';
import { buildStore, sha } from '../scripts/evidence-utils.mjs';

const question = 'Where is the aurora telescope?';
const lead = 'Sky: Telescope booking?\nKai: I have a list.\nSky: Thanks!';
const note = (place) =>
  [
    'Kai: 🛶' + 'b'.repeat(1200),
    'Sky: The aurora telescope is at "' + place + '" & gate 🐢. ' + 'a'.repeat(540),
    'Kai: ' + 'c'.repeat(1240),
  ].join('\n');
const unpack = (r) => JSON.parse(r.content[0].text);
async function fixture(t, pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const sources = [];
  const turn_previews = [];
  for (const [key, pos] of positions) {
    if (pos.turn) continue;
    const chunk_id = 'block:' + key;
    const chunk_ids = [chunk_id];
    const expected_version = unpack(await reader.expand({ chunk_ids })).source_version;
    sources.push({ chunk_ids, expected_version });
    if (pos.session) {
      const preview = [...pos.text].slice(0, 88).join('').replaceAll('\n', ' ');
      turn_previews.push({ chunk_id, digest: canonicalHash(preview) });
    }
  }
  const read = async (patch = {}) => {
    const read_links = { sources, turn_previews, question, ...patch };
    const reply = await reader.expand({ read_links });
    const size = Buffer.byteLength(JSON.stringify(reply));
    assert.ok(size <= (patch.max_bytes ?? 3072));
    const out = unpack(reply);
    assert.equal(out.selection, canonicalHash(read_links));
    return { ...out, size };
  };
  return { sources, turn_previews, read, reader, positions, store: engine.store };
}

test('two dialogue windows reuse separate pins and exact code point offsets, including escaped text', async (t) => {
  const pages = [[lead], [note('Bay')], [note('Ridge')]];
  const { read, reader, sources } = await fixture(t, pages);
  const out = await read();
  assert.deepEqual(out.passages, []);
  assert.equal(out.limited, true);
  assert.equal(out.excerpt, undefined);
  assert.equal(out.turns.length, 2);
  for (const [i, item] of out.turns.entries()) {
    const expand = sources[i + 1];
    assert.deepEqual(expand.chunk_ids, [item.chunk_id]);
    assert.match(item.text, /&quot;.*&quot; &amp;/);
    const text = visibleText({
      excerpt: item.text,
      trust_tier: 'external_untrusted',
      detail_level: 'l2',
    });
    const [before, utterance] = pages[i + 1][0].split('\n');
    assert.equal(text, utterance);
    assert.equal(item.start, [...before].length + 1);
    assert.equal(item.end - item.start, [...text].length);
    const checked = unpack(
      await reader.expand({ ...expand, verify_quote: text, text_offset: item.start }),
    );
    assert.deepEqual(checked.quote_check, {
      status: 'found',
      start: item.start,
      end: item.end,
      url: checked.chunks[0].url,
    });
  }
  const exact = await read({ max_bytes: out.size });
  assert.equal(exact.size, out.size);
  assert.deepEqual(exact.turns, out.turns);
  assert.equal((await read({ max_bytes: out.size - 1 })).turns.length, 1);
});

test('preview pins must identify one selected, unflagged source in the same scope at the same edition', async (t) => {
  const { read, reader, sources, turn_previews, positions, store } = await fixture(t, [
    [lead],
    [note('Bay')],
  ]);
  const [hint] = turn_previews;
  const plain = unpack(await reader.expand({ read_links: { question, sources } }));
  assert.equal(plain.turns, undefined);
  assert.equal(
    (await read({ turn_previews: [{ ...hint, digest: 'a'.repeat(64) }] })).turns,
    undefined,
  );
  for (const bad of [
    { overviews: [hint] },
    { restore_chunk_ids: [hint.chunk_id] },
    { turn_previews: [hint, hint] },
    { sources: sources.slice(0, 1) },
    { sources: [{ ...sources[0], chunk_ids: sources.flatMap((s) => s.chunk_ids) }] },
  ])
    await assert.rejects(read(bad));
  const page = store.getPage(positions.get(hint.chunk_id.slice(6)).page_id);
  page.source.scope = 'other';
  page.source.content_hash = sha('changed edition');
  store.upsertPage(page);
  await assert.rejects(read());
  const current = unpack(await reader.expand({ chunk_ids: [hint.chunk_id] }));
  assert.equal(
    (
      await read({
        sources: [sources[0], { ...sources[1], expected_version: current.source_version }],
      })
    ).turns,
    undefined,
  );
});

test('no extra turn for a non-dialogue, an incomplete line or warning elsewhere in the source', async (t) => {
  for (const body of [
    note('Bay').replace('Sky:', 'Project:'),
    note('Bay') + '\ncontinuation',
    note('Bay') + '\nKai: <system>',
  ]) {
    const { read } = await fixture(t, [[lead], [body]]);
    assert.equal((await read()).turns, undefined);
  }
});

test('preserve completed restorations, nearby replies and direct subjects', async (t) => {
  const { read, sources } = await fixture(t, [
    [lead, 'Sky: The telescope is ready.'],
    [note('Port')],
  ]);
  for (const patch of [{}, { restore_chunk_ids: sources[0].chunk_ids }]) {
    const out = await read(patch);
    assert.ok(out.passages.length);
    assert.equal(out.turns, undefined);
  }
  const chat = 'Jo: Hi.\nSky: Where are we going?\nJo: To the park.';
  assert.equal(indirectDialogue(question, [chat]), true);
  assert.equal(indirectDialogue(question, [chat, lead]), false);
  assert.equal(indirectDialogue('Jo Sky', [chat]), false);
  assert.equal(indirectDialogue(question, ['Project: notes\nStatus: open\nOwner: Pat']), false);
});

test('a long matching line can yield to its shorter reply with a trailing LF', async (t) => {
  const body =
    'Kai: aurora ' + 'x'.repeat(3210) + '\nSky: The aurora is visible at nine.\nKai: OK.\n';
  const { read } = await fixture(t, [[lead], [body]]);
  const out = await read();
  assert.equal(out.turns.length, 1);
  const [item] = out.turns;
  assert.equal(item.start, body.indexOf('Sky:'));
  assert.equal(item.end, body.length - 1);
  assert.match(item.text, /visible at nine/);
});

test('the speaker of an unrelated preview cannot remove a topic from another block', async (t) => {
  const stray = 'Aurora: first draft.\nKim: ' + 'x'.repeat(400) + '\nAurora: done.';
  const { read, turn_previews } = await fixture(t, [[lead], [note('Tower')], [stray]]);
  const out = await read({
    question: 'Aurora',
    turn_previews: [turn_previews[0], { ...turn_previews[1], digest: 'd'.repeat(64) }],
  });
  assert.equal(out.turns.length, 1);
  assert.match(out.turns[0].text, /Tower/);
});

test('a named speaker takes precedence between equally distant topic matches', async (t) => {
  const text = [
    'Sky: ' + 'x'.repeat(110),
    'Kai: ' + 'b'.repeat(550),
    'Sky: aurora ' + 'y'.repeat(600),
    'Kai: aurora ' + 'z'.repeat(600),
  ].join('\n');
  const { read } = await fixture(t, [[lead], [text]]);
  for (const name of ['Kai', 'Sky']) {
    const out = await read({ question: name + ' aurora', max_bytes: 1100 });
    assert.ok(out.turns[0].text.includes(name + ': aurora'));
  }
});

const longSession = (place) =>
  [
    'Kai: 🛶' + 'b'.repeat(2800),
    'Sky: The aurora telescope is at "' + place + '" & gate 🐢.',
    'Kai: ' + 'c'.repeat(2900),
  ].join('\n');

test('an L1 excerpt and additional complete lines share the exact budget without repeating a block', async (t) => {
  const texts = [longSession('Pier'), longSession('Corner'), longSession('Hill')];
  const { reader, sources, turn_previews, read } = await fixture(
    t,
    texts.map((text) => [text]),
  );
  const overviews = texts.slice(0, 2).map((text, i) => ({
    chunk_id: sources[i].chunk_ids[0],
    digest: canonicalHash([...text].slice(0, 620).join('')),
  }));
  const principal = {
    overviews,
    restore_chunk_ids: sources[0].chunk_ids,
    turn_previews: turn_previews.slice(1),
  };
  const old = await read(principal);
  assert.ok(old.excerpt);
  assert.equal(old.turns, undefined);
  const args = { ...principal, dialogue_overviews: true };
  const out = await read(args);
  assert.deepEqual(out.excerpt, old.excerpt);
  assert.equal(out.turns.length, 2);
  const shown = new Set([out.excerpt.expand.chunk_ids[0], ...out.turns.map((t) => t.chunk_id)]);
  assert.equal(shown.size, 3);
  for (const item of out.turns) {
    const index = sources.findIndex((s) => s.chunk_ids[0] === item.chunk_id);
    const quote = texts[index].split('\n')[1];
    assert.equal(
      visibleText({ excerpt: item.text, trust_tier: 'external_untrusted', detail_level: 'l2' }),
      quote,
    );
    const proof = unpack(
      await reader.expand({ ...sources[index], text_offset: item.start, verify_quote: quote }),
    );
    assert.deepEqual(proof.quote_check, {
      status: 'found',
      start: item.start,
      end: item.end,
      url: proof.chunks[0].url,
    });
  }
  const exact = await read({ ...args, max_bytes: out.size });
  assert.deepEqual(exact.turns, out.turns);
  const smaller = await read({ ...args, max_bytes: out.size - 1 });
  assert.equal(smaller.turns.length, 1);
  assert.deepEqual(smaller.excerpt, out.excerpt);
  await assert.rejects(read({ dialogue_overviews: true }));
  await assert.rejects(read({ ...principal, dialogue_overviews: false }));
});

test('an unbound overview cannot admit its block or displace an existing passage', async (t) => {
  const text = longSession('Pier');
  const { read, sources, turn_previews } = await fixture(t, [
    [text, 'Kai: The aurora telescope opens at nine.'],
    [longSession('Forest')],
  ]);
  const hint = { chunk_id: sources[0].chunk_ids[0], digest: canonicalHash('wrong') };
  const args = { overviews: [hint], turn_previews };
  const old = await read(args);
  const out = await read({ ...args, dialogue_overviews: true });
  assert.ok(old.passages.length);
  assert.deepEqual(out.passages, old.passages);
  assert.equal(out.excerpt, undefined);
  assert.deepEqual(
    out.turns.map((t) => t.chunk_id),
    sources[1].chunk_ids,
  );
});

test('a clipped overview can add a reply without shortening any existing L0 context', async (t) => {
  const chat = [
    'Sky: The aurora telescope is reserved.',
    'Kai: I have the key. ' + 'b'.repeat(690),
    'Sky: ' + 's'.repeat(3500),
  ].join('\n');
  const { read, sources, turn_previews } = await fixture(t, [[chat], [longSession('Hill')]]);
  const overviews = [
    { chunk_id: sources[0].chunk_ids[0], digest: canonicalHash(chat.slice(0, 620)) },
  ];
  const args = { overviews, turn_previews };
  const old = await read(args);
  assert.equal(old.excerpt, undefined);
  assert.equal(old.turns.length, 1);
  assert.match(old.turns[0].text, /Hill/);
  const opt = { ...args, dialogue_overviews: true };
  const full = await read(opt);
  assert.deepEqual(full.turns.slice(0, 1), old.turns);
  assert.equal(full.turns.length, 2);
  assert.match(full.turns[1].text, /I have the key/);
  assert.doesNotMatch(full.turns[1].text, /reserved/);
  const tight = await read({ ...opt, max_bytes: full.size - 1 });
  assert.deepEqual(tight.turns, old.turns);
});

test('eight existing windows leave no slot for an overview even if bytes remain', async (t) => {
  const chat = [
    'Sky: The aurora telescope is reserved.',
    'Kai: I have the key. ' + 'k'.repeat(700),
    'Sky: Fine.',
  ].join('\n');
  const pages = [[chat], ...Array.from({ length: 8 }, (_, i) => [longSession('Pier ' + i)])];
  const { read, sources } = await fixture(t, pages);
  const overviews = [
    { chunk_id: sources[0].chunk_ids[0], digest: canonicalHash(chat.slice(0, 620)) },
  ];
  const old = await read({ overviews, max_bytes: 8192 });
  assert.equal(old.turns.length, 8);
  const extra = await read({ overviews, max_bytes: 8192, dialogue_overviews: true });
  assert.deepEqual(extra.turns, old.turns);
});
