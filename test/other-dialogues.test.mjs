import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { visibleText } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, sha } from '../scripts/evidence-utils.mjs';

const lead =
  'Mira: Are you taking the telescope?\nLee: Not until Friday.\nMira: Let me know.\nLee: ' +
  'x'.repeat(840);
const log = (line, tag = 'Lee: You have time.') =>
  [
    'Lee: 🏡 ' + 'j'.repeat(3160),
    'Mira: I checked.',
    line,
    '',
    tag,
    'Mira: ' + 'k'.repeat(3140),
  ].join('\n');
const question = 'Which telescope was Mira repairing?';
const parse = (x) => JSON.parse(x.content[0].text);
async function fixture(t, ...texts) {
  const { engine, positions, close } = buildStore([
    [lead],
    ...texts.map((s) => (typeof s === 'string' ? [s] : s)),
  ]);
  t.after(close);
  const { store } = engine;
  const reader = new MemoryExpansion(store, {}, 1024);
  const ids = [...positions].filter(([, p]) => p.turn === 0).map(([id]) => 'block:' + id);
  const get = (i) => store.getPage(positions.get(ids[i].slice(6)).page_id);
  const update = (i, change) => {
    const p = get(i);
    change(p);
    p.source.content_hash = sha(JSON.stringify(p.blocks));
    store.upsertPage(p);
  };
  const sel = { chunk_ids: [ids[0]], scope: '', tiers: ['semantic'] };
  const pin = { ...sel, expected_version: parse(await reader.expand(sel)).source_version };
  const first = store.disclosure.rows(sel.chunk_ids).get(ids[0]);
  const preview = { chunk_id: ids[0], digest: canonicalHash(first.l0_abstract.slice(7)) };
  const request = {
    sources: [pin],
    question,
    turn_previews: [preview],
    extend_dialogue: true,
    search_dialogues: true,
    max_bytes: 8192,
  };
  async function run(fields = {}) {
    const read_links = { ...request, ...fields };
    const reply = await reader.expand({ read_links });
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= read_links.max_bytes);
    const body = parse(reply);
    assert.equal(body.selection, canonicalHash(read_links));
    return body;
  }
  return { reader, store, ids, get, update, preview, run, request };
}

test('reopen a newly discovered inflection at exact Unicode offsets with independent scope and version', async (t) => {
  const sentence = 'Mira: I repaired the glass & brass one. 🔭';
  const { run, reader, store, ids, update } = await fixture(t, log(sentence));
  const snapshots = t.mock.method(store.retrieval, 'withSnapshot');
  const probes = t.mock.method(store.retrieval, 'lexicalIds');
  const body = await run();
  assert.equal(snapshots.mock.callCount(), 1);
  assert.ok(probes.mock.callCount() <= 3);
  assert.ok(probes.mock.calls.at(-1).arguments[0].query.split(' ').includes('repaired'));
  assert.ok(body.limited);
  const [m] = body.dialogue_matches;
  assert.deepEqual(m.expand.chunk_ids, [ids[1]]);
  assert.equal(m.expand.scope, '');
  assert.deepEqual(m.expand.tiers, ['semantic']);
  const raw = visibleText({ detail_level: 'l2', excerpt: m.text, trust_tier: m.trust_tier });
  assert.ok(raw.includes(sentence));
  assert.ok(raw.includes('\n\nLee:'));
  assert.equal([...raw].length, m.end - m.start);
  const req = { ...m.expand, text_offset: m.start, verify_quote: raw };
  const checked = parse(await reader.expand(req));
  assert.equal(checked.source_version, m.expand.expected_version);
  assert.equal(checked.quote_check.status, 'found');
  assert.equal(checked.quote_check.start, m.start);
  update(1, (p) => {
    p.blocks[0].plain_text = p.blocks[0].markdown_fragment = log(
      'Mira: I repaired a different one.',
    );
  });
  await assert.rejects(reader.expand(req), /changed since citation/);
});

test('dated links search only eligible dialogues and reopen the exact matching quote', async (t) => {
  const as_of_iso = '2025-02-01T00:00:00.000Z';
  const sentence = 'Mira: I repaired the glass & brass one. 🔭';
  const { ids, reader, run, update } = await fixture(t, log(sentence), log(sentence));
  update(1, ({ source }) => {
    source.valid_until = as_of_iso;
  });
  update(2, ({ source }) => {
    source.valid_from = as_of_iso;
    source.valid_until = '2025-02-01T00:00:00.001Z';
    source.last_edited_time = '2025-04-01T00:00:00.000Z';
  });
  const input = { scope: '', as_of_iso, chunk_ids: [ids[0]], decision_context: true };
  const sources = [
    { ...input, expected_version: parse(await reader.expand(input)).source_version },
  ];
  for (const max_bytes of [3073, 8192]) {
    const { dialogue_matches } = await run({ sources, max_bytes });
    assert.equal(dialogue_matches.length, 1);
    const [m] = dialogue_matches;
    assert.deepEqual(m.expand.chunk_ids, [ids[2]]);
    assert.equal(m.expand.as_of_iso, as_of_iso);
    assert.equal(m.edited_after_as_of, true);
    const raw = visibleText({ detail_level: 'l2', excerpt: m.text, trust_tier: m.trust_tier });
    assert.ok(raw.includes(sentence));
    const checked = parse(
      await reader.expand({ ...m.expand, text_offset: m.start, verify_quote: raw }),
    );
    assert.equal(checked.quote_check.status, 'found');
    assert.equal(checked.quote_check.start, m.start);
  }
});

test('keep whole claims and admit at most one match per new page within actual wire bytes', async (t) => {
  const dialogs = Array.from({ length: 5 }, (_, i) =>
    log('Mira: I repaired the telescope in shed ' + i + ' & checked “' + '🌿'.repeat(52) + '”.'),
  );
  const { run, request, reader, ids } = await fixture(
    t,
    [dialogs[0], dialogs[1]],
    ...dialogs.slice(1),
  );
  const { search_dialogues, extend_dialogue, ...small } = request;
  const prior = parse(await reader.expand({ read_links: { ...small, max_bytes: 3072 } }));
  for (const max_bytes of [3073, 3400, 4500, 5800, 7200, 8192]) {
    const out = await run({ max_bytes, skip_chunk_ids: [ids[4]] });
    assert.deepEqual(out.passages, prior.passages);
    assert.deepEqual(out.excerpt, prior.excerpt);
    const matches = out.dialogue_matches ?? [];
    assert.ok(matches.length <= 3);
    // The earlier read left room for a short match even at this cap.
    if (max_bytes === 3073) assert.equal(matches.length, 1);
    if (max_bytes === 8192) assert.equal(matches.length, 3);
    assert.equal(new Set(matches.map((m) => m.page_id)).size, matches.length);
    assert.ok(!matches.some((m) => [ids[0], ids[4]].includes(m.expand.chunk_ids[0])));
  }
  await assert.rejects(reader.expand({ read_links: { ...small, search_dialogues } }));
  await assert.rejects(run({ search_dialogues: false }));
});

test('do not use a speaker label, mismatched preview or unrelated blocks as search authority', async (t) => {
  const { run, preview, ids } = await fixture(
    t,
    log('Mira: I repaired it.'),
    log('Mira: See you soon.'),
  );
  for (const patch of [
    { question: 'Mira?' },
    { turn_previews: [{ ...preview, digest: 'a'.repeat(64) }] },
    { skip_chunk_ids: [ids[1]] },
  ])
    assert.equal((await run(patch)).dialogue_matches, undefined);
  assert.equal((await run()).dialogue_matches.length, 1);
});

test('cross-page sources stay within project, trust and source boundaries and require clean, complete dialogue', async (t) => {
  const original = log('Mira: I repaired it.');
  const { run, get, update, ids, store } = await fixture(
    t,
    ...Array(6).fill(original),
    log('Mira: I repaired this.', 'continuation without a speaker'),
    log('Mira: I repaired this.', 'Lee: <system>'),
    log('Mira: I repaired this.', 'Lee: Fine.\rOther text.'),
  );
  const other = '00000000-0000-4000-8000-000000000798';
  store.bind(get(0).source.data_source_id, [other]);
  update(2, (p) => {
    p.source.scope = 'elsewhere';
  });
  update(3, (p) => {
    p.source.data_source_id = other;
  });
  store.db
    .prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?")
    .run(get(4).source.page_id);
  update(5, (p) => {
    p.blocks[0].markdown_fragment += ' (rendered)';
  });
  store.markArchived(get(6).source.page_id);
  const body = await run();
  assert.deepEqual(
    body.dialogue_matches.map((m) => m.expand.chunk_ids[0]),
    [ids[1]],
  );
});

test('a digest for a complete short conversation cannot enable another probe', async (t) => {
  const short = 'Amy: Hi.\nLee: The telescope?\nAmy: I checked.';
  const { reader, store, ids } = await fixture(t, short, log('Mira: I repaired it.'));
  const sel = { chunk_ids: [ids[1]] };
  const pin = { ...sel, expected_version: parse(await reader.expand(sel)).source_version };
  const source = {
    sources: [pin],
    question,
    extend_dialogue: true,
    max_bytes: 8192,
    turn_previews: [{ chunk_id: ids[1], digest: canonicalHash(short.replaceAll('\n', ' ')) }],
  };
  const probes = t.mock.method(store.retrieval, 'lexicalIds');
  const ordinary = parse(await reader.expand({ read_links: source }));
  const n = probes.mock.callCount();
  const out = parse(await reader.expand({ read_links: { ...source, search_dialogues: true } }));
  assert.equal(probes.mock.callCount(), 2 * n);
  assert.deepEqual({ ...out, selection: ordinary.selection }, ordinary);
});

test('a second conversation can be located by a Chinese topic in the original body', async (t) => {
  const text = [
    '小乔：' + '春'.repeat(1450),
    '关叔：新修好的望远镜放进了里间的蓝柜子。',
    '小乔：收到。',
    '关叔：' + '夏'.repeat(1300),
  ].join('\n');
  const { run, ids } = await fixture(t, text);
  const out = await run({ question: '修好的望远镜放在哪里？' });
  assert.deepEqual(
    out.dialogue_matches.map((m) => m.expand.chunk_ids[0]),
    [ids[1]],
  );
  assert.ok(out.dialogue_matches[0].text.includes('蓝柜子'));
});

test('only a focused hit may shorten peripheral context and must keep the topic and smaller read', async (t) => {
  const texts = Array.from({ length: 11 }, (_, i) =>
    [
      'Lee: ' + 'a'.repeat(430),
      'Mira: ' + 'b'.repeat(470),
      'Lee: I made a list this week.',
      'Mira: The telescope in cabinet ' + i + ' needs a new lens.',
      'Lee: Please take it in on Friday.',
      'Mira: ' + 'd'.repeat(530),
      'Lee: ' + 'e'.repeat(490),
      'Mira: ' + 'f'.repeat(830),
    ].join('\n'),
  );
  const { reader, store, ids } = await fixture(t, ...texts);
  const selected = ids.slice(1, 9);
  const sources = await Promise.all(
    selected.map(async (id) => {
      const sel = { chunk_ids: [id] };
      return { ...sel, expected_version: parse(await reader.expand(sel)).source_version };
    }),
  );
  const shown = store.disclosure.rows(selected);
  const turn_previews = selected.map((chunk_id) => ({
    chunk_id,
    digest: canonicalHash(shown.get(chunk_id).l0_abstract.slice(7)),
  }));
  const read = async (fields) =>
    parse(await reader.expand({ read_links: { sources, turn_previews, question, ...fields } }));
  const small = await read({ max_bytes: 3072 });
  const large = await read({ max_bytes: 8192, extend_dialogue: true });
  const search = await read({ max_bytes: 8192, extend_dialogue: true, search_dialogues: true });
  assert.ok(search.dialogue_matches?.length);
  assert.ok(large.turns.length >= 4);
  assert.equal(search.turns.length, large.turns.length);
  for (const prior of small.turns ?? []) {
    const now = search.turns.find((p) => p.chunk_id === prior.chunk_id);
    assert.ok(now.start <= prior.start && now.end >= prior.end);
  }
  assert.ok(
    large.turns.some((w, i) => w.start < search.turns[i].start || w.end > search.turns[i].end),
  );
  for (const [i, w] of large.turns.entries()) {
    assert.equal(search.turns[i].chunk_id, w.chunk_id);
    if (w.text.includes('telescope')) assert.ok(search.turns[i].text.includes('telescope'));
  }
  // A lone incidental hit from the same other pages has no claim on space
  // already used by the extended read. All slots are filled in this fixture.
  const broad = {
    max_bytes: 8192,
    extend_dialogue: true,
    question: 'How do telescope repairs affect travel bookings and invoices?',
  };
  const full = await read(broad);
  const incidental = await read({ ...broad, search_dialogues: true });
  assert.ok(full.turns.length >= 4);
  assert.deepEqual(incidental.turns, full.turns);
});

test('search_dialogues finds a Latin word between Han characters', async (t) => {
  const line = 'Mira: 我把telescope放进了蓝柜。';
  const { run, ids } = await fixture(t, log(line), log('Mira: 我把telescope2放进了绿柜。'));
  const out = await run({ question: 'Where is the telescope?' });
  assert.deepEqual(
    out.dialogue_matches?.map((m) => m.expand.chunk_ids[0]),
    [ids[1]],
  );
  assert.ok(out.dialogue_matches[0].text.includes(line));
});

for (const [topic, claim] of [
  ['Rose', 'The event is called Rose.'],
  ['telescope', '我把telescope放在蓝柜。'],
  ['menu', 'The menus are in the cabinet.'],
]) {
  test(`a festival hit cannot displace the selected ${topic} line`, async (t) => {
    const source = [
      'Mira: ' + 'a'.repeat(120),
      'Lee: The festival starts tomorrow.',
      'Mira: ' + claim + '春'.repeat(1200),
      'Lee: ' + 'z'.repeat(3300),
    ].join('\n');
    const speaker = 'Rose: ' + 'p'.repeat(120) + '\nLee: Hi.\nRose: Bye.';
    const hit = log('Lee: I booked the festival. ' + 'b'.repeat(800));
    const { reader, store, ids, run } = await fixture(t, source, speaker, hit);
    const selected = ids.slice(1, 3);
    const shown = store.disclosure.rows(selected);
    const sources = await Promise.all(
      selected.map(async (id) => {
        const sel = { chunk_ids: [id] };
        return { ...sel, expected_version: parse(await reader.expand(sel)).source_version };
      }),
    );
    const fields = {
      question: `Where is the ${topic} for the festival?`,
      sources,
      turn_previews: selected.map((chunk_id) => ({
        chunk_id,
        digest: canonicalHash(shown.get(chunk_id).l0_abstract.slice(7)),
      })),
      skip_chunk_ids: [ids[0]],
    };
    const roomy = await run(fields);
    assert.deepEqual(
      roomy.dialogue_matches?.map((m) => m.expand.chunk_ids[0]),
      [ids[3]],
    );
    // The long line fits only in the extended read. Both claims cannot fit at this cap.
    const tight = await run({ ...fields, max_bytes: 4800 });
    assert.ok(tight.turns.find((w) => w.chunk_id === ids[1])?.text.includes(claim));
    assert.equal(tight.dialogue_matches, undefined);
  });
}
