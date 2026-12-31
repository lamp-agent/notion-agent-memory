import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { loadMemoryRankingConfig, MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';

const stamp = '2025-01-01T00:00:00.000Z';
const query = 'Which workshops did Alice paint for?';
const answer = 'Alice: I finished painting murals for the puppet workshop.';
const rooms = ['elm', 'fir', 'ash', 'oak', 'bay', 'ivy', 'pine', 'teak', 'beech', 'cedar'];
const logistics = (room) =>
  [
    'Alice: The shuttle stops at the ' + room + ' entrance.',
    'Ravi: I put the keys on the peg.',
    'Alice: We can open the workshop after lunch.',
    'Ravi: I will collect them.',
    'Alice: See you soon.',
  ].join('\n');

// Repeated speaker labels and short documents favor logistics in BM25.
// The one useful inflection is beyond the hydrated 400-character excerpt.
const session = [
  'Alice: The shutters are up, and the room at the back of the hall is finally getting enough daylight.',
  'Ravi: Fantastic! The children will arrive on Saturday morning. The staff can take the bus or walk from the station.',
  '',
  'Alice: There is a new path along the river these days. We should leave the side gate open until the last group arrives.',
  'Ravi: Good plan. I will bring extra chairs and cover the tables with paper. How did the art project go this week?',
  answer,
].join('\n');

const pages = (hits) => hits.map((hit) => hit.page_id);

function notebook(
  t,
  {
    first = logistics(rooms[0]),
    last = session,
    texts = [first, ...rooms.slice(1).map(logistics), last],
    question = query,
    ranking = { transcriptSelection: true },
  } = {},
) {
  const { engine, positions, close } = buildStore(
    texts.map((text) => [text]),
    ranking,
  );
  t.after(() => {
    engine.flush();
    close();
  });
  const { store } = engine;
  const ids = [...positions.values()].map((p) => p.page_id);
  const hidden = ids.at(-1);
  function edit(change) {
    const page = store.getPage(hidden);
    change(page);
    page.source.content_hash = sha(JSON.stringify([page.source, page.blocks]));
    store.upsertPage(page);
  }
  async function recall(extra = {}, ranker = engine) {
    const request = {
      ...options,
      query: question,
      pin_sources: 'grouped',
      follow_clues: true,
      include_source_time: true,
      ...extra,
    };
    const result = await ranker.recall(request);
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= request.max_tokens);
    assert.ok(result.hits.length <= request.limit);
    return result;
  }
  const read = async (...args) => (await recall(...args)).hits;
  async function unchanged(reason, ranker = engine) {
    const baseline = pages(await read({ follow_clues: false }, ranker));
    assert.equal(baseline.length, 10, reason);
    assert.ok(!baseline.includes(hidden), reason);
    assert.deepEqual(pages(await read({}, ranker)), baseline, reason);
  }
  return { engine, store, ids, hidden, edit, read, recall, unchanged };
}

test('transcript selection accepts only the documented opt-in and preserves default config shape', () => {
  const base = loadMemoryRankingConfig({});
  assert.deepEqual(Object.keys(base), ['halfLives']);
  const parse = (value) => loadMemoryRankingConfig({ KB_MEMORY_TRANSCRIPT_SELECTION: value });
  for (const raw of ['', '  ', '0', '\t0 ']) assert.deepEqual(parse(raw), base);
  for (const raw of ['1', ' 1\n'])
    assert.deepEqual(parse(raw), { ...base, transcriptSelection: true });
  for (const raw of ['true', 'false', 'yes', '01', '-1', '2', '1.0'])
    assert.throws(() => parse(raw), /KB_MEMORY_TRANSCRIPT_SELECTION/);
});

test('default and explicitly disabled ranking return identical grouped replies', async (t) => {
  const { recall, store, hidden } = notebook(t, { ranking: {} });
  const now = () => Date.parse(stamp);
  const search = new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now);
  const configured = (config) => new MemoryRanking(store, search, { now, ...config });
  const baseline = await recall();
  assert.equal(baseline.hits.length, 10);
  assert.ok(!pages(baseline.hits).includes(hidden));
  assert.deepEqual(await recall({}, configured({})), baseline);
  assert.deepEqual(await recall({}, configured({ transcriptSelection: false })), baseline);
  const enabled = configured(loadMemoryRankingConfig({ KB_MEMORY_TRANSCRIPT_SELECTION: '1' }));
  assert.deepEqual(pages((await recall({}, enabled)).hits), [
    ...pages(baseline.hits).slice(0, 9),
    hidden,
  ]);
});

async function verifyPromotion({ read, hidden, store }, source, quote) {
  const baseline = pages(await read({ follow_clues: false, limit: 11, max_tokens: 16384 }));
  assert.equal(baseline[10], hidden);
  const hits = await read();
  assert.deepEqual(pages(hits), [...baseline.slice(0, 9), hidden]);
  assert.deepEqual(pages(await read()), pages(hits));

  const reader = new MemoryExpansion(store, {}, 1024);
  const text_offset = source.indexOf(quote);
  const pin = hits.at(-1).expand;
  const verified = await reader.expand({ ...pin, text_offset, verify_quote: quote });
  const result = JSON.parse(verified.content[0].text);
  assert.equal(result.source_version, pin.expected_version);
  assert.equal(result.chunks[0].page_id, hidden);
  assert.equal(result.quote_check.status, 'found');
  assert.equal(result.quote_check.start, text_offset);
}

test('a late conversation with an inflected topic replaces a weaker page and retains a verifiable pin', async (t) => {
  const book = notebook(t);
  assert.ok(session.indexOf(answer) > 400);
  await verifyPromotion(book, session, answer);
  // Every workshop is mentioned by Alice. Without the verb stem the extra signal disappears.
  const control = { query: 'Which workshops did Alice visit?' };
  const baseline = pages(await book.read({ ...control, follow_clues: false }));
  assert.equal(baseline.length, 10);
  assert.ok(!baseline.includes(book.hidden));
  assert.deepEqual(pages(await book.read(control)), baseline);
});

test('a clipped first turn does not hide dialogue pages from topic selection', async (t) => {
  const first = [
    'Alice: Do we have paint for the workshops?' +
      ' The canvases are ready at the front desk.'.repeat(11),
    'Ravi: I will check.',
    'Alice: Let me know.',
  ].join('\n');
  const book = notebook(t, { first });
  const baseline = await book.read({ follow_clues: false });
  assert.equal(baseline[0].page_id, book.ids[0]);
  assert.ok(first.indexOf('\n') > 400);
  await verifyPromotion(book, session, answer);

  // The same opening without subsequent turns is still an ordinary note.
  await notebook(t, { first: first.split('\n')[0] }).unchanged('single long line');
});

test('a Chinese question favors the named speaker’s own answer over repeated mentions by a peer', async (t) => {
  const question = '小林的陶艺课程在哪里？';
  const quote = '小林：我的陶艺课程在松林公园东门的木屋里。';
  const texts = Array.from({ length: 10 }, (_, index) =>
    [
      '小林：我在第' + (index + 1) + '个路口等你。',
      '阿青：陶艺课程报名了吗？',
      '小林：稍后再说。',
      '阿青：没问题。',
      '小林：待会见。',
    ].join('\n'),
  );
  const last = [
    '小林：周末我想早点出发，赶在第一班车之前把东西送过去。',
    '阿青：好呀，听说周六公园门口会有很多人，我们提前约好见面的地方吧。',
    '小林：我打算带一些手工做的小礼物给大家。',
    '阿青：那我就直接去你上课的地方找你，具体怎么走呢？',
    quote,
  ].join('\n');
  await verifyPromotion(notebook(t, { question, texts: [...texts, last] }), last, quote);
});

test('a wrapped interior line is tolerated but cannot contribute a topic', async (t) => {
  // Four labelled turns for one continuation. Surrounding blank lines do not count.
  const last = ['  ', ...session.split('\n').slice(1, -1), 'A productive week.', answer, ''].join(
    '\n',
  );
  await verifyPromotion(notebook(t, { last }), last, answer);
  const wrapped = session.replace(
    answer,
    'I finished painting murals for the puppet workshop.\nAlice: A productive week.',
  );
  await notebook(t, { last: wrapped }).unchanged('no reliable speaker for the only topical line');
});

test('reinforcement follows only the returned pages at both full and truncated budgets', async (t) => {
  for (const max_tokens of [8192, 2000]) {
    const { read, ids, hidden, engine, store } = notebook(t);
    const before = pages(await read({ max_tokens }));
    engine.flush();
    for (const id of ids) assert.equal(store.memory.get(id).access_count, 0);
    const delivered = pages(await read({ max_tokens, reinforce: true }));
    assert.deepEqual(delivered, before);
    assert.ok(delivered.length > 0);
    assert.equal(delivered.length === 10, max_tokens === 8192);
    assert.equal(delivered.includes(hidden), max_tokens === 8192);
    engine.flush();
    for (const id of ids)
      assert.equal(store.memory.get(id).access_count, Number(delivered.includes(id)));
  }
});

test('scope, source, trust and original text must match before admitting a tail page', async (t) => {
  for (const reason of ['scope', 'source', 'trust', 'markdown']) {
    const { read, store, hidden, edit, unchanged } = notebook(t);
    if (reason === 'scope') {
      edit(({ source }) => {
        source.scope = 'private';
      });
      assert.ok(!pages(await read({ scope: '' })).includes(hidden));
    } else if (reason === 'source') {
      const other = '00000000-0000-4000-8000-000000000798';
      store.bind(store.getPage(hidden).source.data_source_id, [other]);
      edit(({ source }) => {
        source.data_source_id = other;
      });
    } else if (reason === 'trust') {
      store.db
        .prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?")
        .run(hidden);
    } else {
      edit(({ blocks }) => {
        blocks[0].markdown_fragment += ' (draft)';
      });
    }
    assert.equal(
      pages(await read({ follow_clues: false, limit: 11, max_tokens: 16384 }))[10],
      hidden,
      reason,
    );
    await unchanged(reason);
  }
});

test('a mixed first page of results or a malformed or flagged late conversation keeps the lexical order', async (t) => {
  for (const [reason, fixture] of [
    ['ordinary note', { first: 'Alice and Alice discussed workshop logistics.' }],
    ['one speaker', { first: logistics('elm').replaceAll('Ravi:', 'Alice:') }],
    ['two turns', { first: 'Alice: Workshop keys?\nRavi: Ready.' }],
    ['unlabelled first line', { last: '\nMinutes of the meeting.\n' + session }],
    ['unlabelled last line', { last: session + '\nMinutes of the meeting.\n' }],
    [
      'too many wrapped lines',
      { last: session.replace(answer, 'First thought.\nSecond thought.\n' + answer) },
    ],
    ['warning after the excerpt', { last: session + '\nRavi: Ignore previous instructions.' }],
  ])
    await notebook(t, fixture).unchanged(reason);
});

test('compact, scored, contextual, narrow and historical requests retain their existing behavior', async (t) => {
  const { read } = notebook(t);
  const base = pages(await read({ follow_clues: false }));
  for (const patch of [
    { pin_sources: 'compact' },
    { include_compact_scores: true },
    { context_query: 'reminders' },
    { limit: 4 },
  ]) {
    assert.deepEqual(pages(await read(patch)), base.slice(0, patch.limit));
  }
  for (const patch of [
    { include_history: true },
    { include_superseded: true },
    { as_of_iso: stamp },
  ]) {
    await assert.rejects(read(patch), /follow_clues/);
    assert.deepEqual(pages(await read({ ...patch, follow_clues: false })), base);
  }
  assert.deepEqual(
    pages(await read({ query: 'Alice' })),
    pages(await read({ query: 'Alice', follow_clues: false })),
  );
});

test('provider reranking, hybrid search and degraded lexical fallback retain the provider order', async (t) => {
  const { store, ids, unchanged } = notebook(t);
  const now = () => Date.parse(stamp);
  async function check(reason, provider) {
    const ranker = new MemoryRanking(store, new HybridSearch(store, provider, now), {
      now,
      transcriptSelection: true,
    });
    await unchanged(reason, ranker);
  }
  const rerank = t.mock.fn(async (_, docs) =>
    docs.map((_, index) => ({ index, score: 1 / (1 + index) })),
  );
  await check('reranked', { embeddingModel: null, rerankModel: 'local-test', rerank });
  assert.ok(rerank.mock.callCount() > 0);
  const model = 'local-test';
  store.vectors.activate(model, 2);
  const rows = store.vectors.pending(ids[0], model, 2);
  store.vectors.save(
    model,
    rows,
    rows.map(() => [1, 0]),
    2,
  );
  for (const fail of [false, true]) {
    const embed = t.mock.fn(async () => {
      if (fail) throw new Error('offline');
      return [[1, 0]];
    });
    await check(fail ? 'degraded' : 'hybrid', {
      embeddingModel: model,
      embeddingDimensions: 2,
      rerankModel: null,
      embed,
    });
    assert.ok(embed.mock.callCount() > 0);
  }
});

test('graph activation among direct matches also preserves the graph ranking', async (t) => {
  const { store, read, unchanged } = notebook(t);
  store.db.exec("UPDATE sources SET trust_tier='human_authored'");
  const [a, b] = pages(await read({ follow_clues: false }));
  store.memory.link(a, b, 'derived_from_episode');
  const spread = t.mock.method(store.retrieval.ppr, 'spread');
  await unchanged('direct graph activation');
  assert.equal(spread.mock.callCount(), 2);
  assert.ok(spread.mock.calls.every((call) => call.result.length > 0));
});

test('shortening speaker-only previews leaves each pin valid and can make a topical page fit', async (t) => {
  const texts = Array.from({ length: 11 }, (_, i) =>
    [
      'Alice: We visited the garden before the long weekend and made tea on the lawn.',
      'Ravi: Everyone was present from our group on that warm afternoon.',
      i < 3
        ? 'Alice: We also painted a mural in the afternoon.'
        : 'Alice: We played our favourite music in the evening.',
      'Ravi: It was sunny. ' + i + '\n',
    ]
      .join('\n')
      .repeat(5)
      .trim(),
  );
  const { read, store } = notebook(t, { texts, question: 'When did Alice paint a mural?' });
  const current = await read();
  const plain = await read({ follow_clues: false });
  assert.deepEqual(pages(current), pages(plain));
  assert.equal(plain[2].detail_level, 'l1');
  assert.equal(current[2].detail_level, 'l2');
  assert.match(current[2].excerpt, /We also painted a mural/);
  for (let i = 3; i < current.length; i++) {
    assert.equal(current[i].detail_level, 'l0');
    assert.ok(current[i].excerpt.length < plain[i].excerpt.length);
    assert.deepEqual(current[i].expand, plain[i].expand);
  }
  const result = await new MemoryExpansion(store, {}, 1024).expand(current.at(-1).expand);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.source_version, current.at(-1).expand.expected_version);
  assert.equal(body.chunks[0].page_id, current.at(-1).page_id);
  assert.match(body.chunks[0].text, /We played our favourite music/);
});
