import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHash } from '../dist/domain/types.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { citation } from '../dist/service/evidence.js';
import {
  auditLinkedExcerpt,
  auditLinkedTurns,
  checkLinkedQuote,
} from '../scripts/check-linked-excerpt.mjs';
import { evaluateTranscripts, packTranscript } from '../scripts/bench-transcripts.mjs';
import { sha } from '../scripts/evidence-utils.mjs';
import { observeTranscripts, previewIntervals } from '../scripts/transcript-observer.mjs';
import { compareTranscripts, coverage, stratum, summarize } from '../scripts/transcript-report.mjs';

const turn = (dia_id, text, speaker = 'A') => ({ dia_id, speaker, text });
const session = (...turns) => ({ session_1: turns });

test('session packing maps equal texts to distinct origins in Unicode code points', () => {
  const { pages, index, layout } = packTranscript({
    ...session(turn('a', '📖'), turn('b', '📖'), turn('c', '中', '李')),
    session_2: [turn('d', '📖')],
    session_1_date_time: 'not indexed',
  });
  assert.deepEqual(pages, [['A: 📖\nA: 📖\n李: 中'], ['A: 📖']]);
  assert.equal(layout[0][0].points, 14);
  assert.equal(layout[0][0].bytes, 24);
  assert.deepEqual(index.get('b'), { page: 0, block: 0, turn: 1, start: 5, end: 9 });
  assert.deepEqual(index.get('d'), { page: 1, block: 0, turn: 0, start: 0, end: 4 });
  const targets = [...index.values()];
  assert.deepEqual(coverage([{ page: 0, block: 0, intervals: [[5, 9]] }], targets), {
    fullTurns: 1,
    allTurnsFull: false,
    bits: [false, true, false, false],
  });
});

test('an exact fit includes the LF, then the next whole turn starts at offset zero', () => {
  const { pages, index } = packTranscript(
    session(turn('a', 'x'.repeat(5992)), turn('b', '😀'), turn('c', 'next')),
  );
  assert.equal(pages[0].length, 2);
  assert.equal([...pages[0][0]].length, 6000);
  assert.equal(pages[0][1], 'A: next');
  assert.equal(index.get('b').end, 6000);
  assert.deepEqual(index.get('c'), { page: 0, block: 1, turn: 2, start: 0, end: 7 });
  assert.throws(() => packTranscript(session(turn('a', 'x'.repeat(5998)))), /paragraph limit/);
});

test('long means more than 2400 UTF-8 bytes in the packed block', () => {
  const { layout, index } = packTranscript({
    ...session(turn('a', '中'.repeat(799))),
    session_2: [turn('b', '中'.repeat(799)), turn('c', 'x')],
  });
  assert.equal(stratum(layout, [index.get('a')]), 'short');
  assert.equal(stratum(layout, [index.get('c')]), 'allLong');
  assert.equal(stratum(layout, [...index.values()]), 'mixed');
});

test('ambiguous previews intersect plausible spans and keep only literal characters', () => {
  const align = (source, view, level = 'l1') => previewIntervals(source, view, level);
  assert.deepEqual(align('A: ok\nA: ok', 'A: ok'), { matches: 2, intervals: [] });
  assert.deepEqual(align('aaaa', 'aaa'), { matches: 2, intervals: [[1, 3]] });
  assert.deepEqual(align('…😀', '…😀'), { matches: 2, intervals: [[1, 2]] });
  assert.deepEqual(align('😀\nB: yes', '😀 B: yes', 'l0'), {
    matches: 1,
    intervals: [
      [0, 1],
      [2, 8],
    ],
  });
  assert.deepEqual(align('😀\t中', '😀 中'), {
    matches: 1,
    intervals: [
      [0, 1],
      [2, 3],
    ],
  });
  assert.deepEqual(align('A: x', 'A: y'), { matches: 0, intervals: [] });
});

test('a whole turn must fit a single displayed interval at the correct location', () => {
  const targets = [{ page: 0, block: 1, start: 10, end: 20 }];
  const part = (a, b) => ({ page: 0, block: 1, intervals: [[a, b]] });
  const fragments = [
    part(8, 17),
    part(15, 24),
    { ...part(0, 30), page: 1 },
    { ...part(0, 30), block: 0 },
  ];
  assert.equal(coverage(fragments, targets).fullTurns, 0);
  assert.equal(coverage([...fragments, { ...part(9, 20), partial: true }], targets).fullTurns, 1);
  assert.equal(coverage([...fragments, part(0, 30), part(0, 30)], targets).fullTurns, 1);
  assert.throws(() => coverage([], []));
});

test('invalid or ambiguous source layouts never become benchmark labels', () => {
  for (const value of [
    {},
    session(),
    session(turn('x', '')),
    session(turn('x', '\u0000')),
    session(turn('x', '\ud800')),
    session(turn('x', '1'), turn('x', '2')),
    { session_2: [turn('x', '1')] },
  ])
    assert.throws(() => packTranscript(value));
});

test('real linked prompt exposes receipts, never answer text, and replays paired scores', async () => {
  const world = {
    conversation: session(turn('one', 'The indigo ledger is on shelf Z31.')),
    qa: [
      { category: 5, evidence: ['one'] },
      { category: 1, evidence: [] },
      { category: 2, evidence: ['unknown'] },
      {
        category: 1,
        evidence: ['one', 'one'],
        question: '  Where is the indigo ledger? ',
        answer: 'hidden label',
      },
    ],
  };
  const run = await evaluateTranscripts([world]);
  assert.deepEqual(run.skipped, { adversarial: 1, noEvidence: 1, unresolved: 1 });
  const row = run.groups[0].rows[0];
  assert.equal(row.index, 3);
  assert.equal(row.observed.query, sha('Where is the indigo ledger?'));
  assert.equal(run.summary.all.marked, 1);
  assert.equal(run.summary.short.n, 1);
  assert.equal(run.summary.anyLong.n, 0);
  assert.equal(run.summary.all.first.allTurnsFull, 1);
  assert.ok(run.summary.all.costs.promptTotal.total > 0);
  assert.doesNotMatch(JSON.stringify(run), /indigo|hidden label|Z31/u);
  assert.deepEqual(summarize(run), run.summary);
  const copy = structuredClone(run);
  assert.deepEqual(compareTranscripts(run, copy).changedRows, []);
  copy.groups[0].rows[0].untrimmed = sha('different');
  assert.throws(() => compareTranscripts(run, copy));
  row.targets[0].end--;
  assert.throws(() => summarize(run));
});

test('the same MCP client opts into dialogue windows without changing the initial recall', async () => {
  const conversation = session(
    turn('a', 'Aurora telescope booking?', 'Sky'),
    turn('b', 'I have a telescope list.', 'Kai'),
    turn('c', 'Thanks!', 'Sky'),
  );
  const evidence = [];
  for (let i = 0; i < 9; i++) {
    const id = 'gate' + i;
    evidence.push(id);
    conversation['session_' + (i + 2)] = [
      turn('before' + i, 'b'.repeat(1260), 'Kai'),
      turn(id, 'The aurora telescope is at gate ' + i + ' & pier 🐢' + 'a'.repeat(160), 'Sky'),
      turn('after' + i, 'c'.repeat(1480), 'Kai'),
    ];
  }
  const worlds = [
    { conversation, qa: [{ category: 1, question: 'Where is the aurora telescope?', evidence }] },
  ];
  const linked = await evaluateTranscripts(worlds);
  const dialogue = await evaluateTranscripts(worlds, observeTranscripts, 'dialogue');
  assert.ok(!Object.hasOwn(linked, 'mode'));
  assert.equal(dialogue.mode, 'dialogue');
  const [base, opted] = [linked, dialogue].map((run) => run.groups[0].rows[0].observed);
  assert.equal(base.turnPreviews, undefined);
  assert.equal(base.turnChecks, undefined);
  assert.ok(opted.turnChecks.length > 1);
  assert.equal(
    opted.prompt.request.bytes - base.prompt.request.bytes,
    'dialogue'.length - 'linked'.length,
  );
  assert.deepEqual(opted.first, base.first);
  assert.deepEqual(summarize(JSON.parse(JSON.stringify(dialogue))), dialogue.summary);
  const extended = await evaluateTranscripts(worlds, observeTranscripts, 'dialogue_overviews');
  const expanded = extended.groups[0].rows[0].observed;
  assert.deepEqual(expanded.first, opted.first);
  assert.equal(
    expanded.prompt.request.bytes - opted.prompt.request.bytes,
    Buffer.byteLength(',"dialogue_overviews":"true"'),
  );
  assert.deepEqual(compareTranscripts(dialogue, extended).modes, {
    before: 'dialogue',
    after: 'dialogue_overviews',
  });
  assert.deepEqual(summarize(JSON.parse(JSON.stringify(extended))), extended.summary);
  const missingMode = structuredClone(dialogue);
  delete missingMode.mode;
  assert.throws(() => summarize(missingMode), /explicit dialogue mode/);
  assert.throws(() => compareTranscripts(linked, missingMode), /explicit dialogue mode/);
  const paired = compareTranscripts(linked, dialogue);
  assert.deepEqual(paired.modes, { before: 'linked', after: 'dialogue' });
  assert.equal(paired.initialChanged, 0);
  assert.equal(paired.requestChanged, 1);
  assert.ok(paired.turnWins.length > 0);
  assert.deepEqual(compareTranscripts(dialogue, linked).turnLosses, paired.turnWins);
  assert.throws(() => compareTranscripts(linked, { ...dialogue, runner: sha('other') }));
  assert.throws(() => compareTranscripts(linked, { ...dialogue, settings: { limit: 1 } }));
  for (const mode of [null, 'auto', 'dialogue-overviews', true, '']) {
    await assert.rejects(observeTranscripts([], [], mode));
    assert.throws(() => summarize({ ...dialogue, mode }));
    assert.throws(() => compareTranscripts(linked, { ...dialogue, mode }));
  }
});

test('replay rejects audit-only credit and excerpts without a matching quote check', async () => {
  const world = {
    conversation: session(turn('one', 'A short reply'), turn('two', 'Another reply')),
    qa: [{ question: ' Q ', category: 1, evidence: ['one', 'two'] }],
  };
  const receipt = { sha: sha('wire'), bytes: 100 };
  const rpc = (id) => ({ id, request: receipt, response: receipt });
  const first = {
    page: 0,
    block: 0,
    level: 'l1',
    pin: sha('pin'),
    visible: sha('A: A short reply'),
    points: 16,
    matches: 1,
    intervals: [[0, 16]],
  };
  const extra = {
    ...first,
    level: 'l2',
    partial: true,
    visible: sha('A: Another reply'),
    intervals: [[17, 33]],
  };
  const run = await evaluateTranscripts([world], async (pages, queries) => {
    assert.deepEqual(pages, [['A: A short reply\nA: Another reply']]);
    assert.deepEqual(queries, ['Q']);
    return [
      {
        query: sha('Q'),
        recall: receipt,
        initial: receipt,
        request: receipt,
        response: receipt,
        status: 'read',
        limited: true,
        selection: sha('plan'),
        overviews: 1,
        first: [first],
        extra: [extra],
        prompt: rpc(1),
        reopened: [
          [sha('first'), sha('full')],
          [sha('extra'), sha('full')],
        ],
        check: {
          ...rpc(2),
          page: 0,
          block: 0,
          start: 17,
          end: 33,
          found: true,
          quote: extra.visible,
          pin: extra.pin,
        },
      },
    ];
  });
  const row = run.groups[0].rows[0];
  assert.deepEqual(row.first.bits, [true, false]);
  assert.deepEqual(row.linked.bits, [true, true]);
  assert.equal(run.summary.all.costs.serviceTotal.total, 400);
  assert.equal(run.summary.all.costs.promptTotal.total, 200);
  const before = structuredClone(run);
  delete before.summary;
  const prior = before.groups[0].rows[0];
  prior.observed.extra = [];
  prior.observed.reopened.pop();
  prior.observed.check = null;
  prior.observed.response = { sha: sha('other'), bytes: 90 };
  prior.linked = prior.first;
  assert.deepEqual(compareTranscripts(before, run).wins, [[0, 0]]);
  assert.deepEqual(compareTranscripts(run, before).losses, [[0, 0]]);
  row.first.bits[1] = true;
  assert.throws(() => summarize(run));
  row.first.bits[1] = false;
  row.observed.check = null;
  assert.throws(() => summarize(run));
});

test('turn ranges require a displayed single-block selector, exact LF boundaries and trusted provenance', async () => {
  const block_id = '1'.repeat(36),
    page_id = '2'.repeat(36);
  const chunk_id = 'block:' + block_id,
    url = citation(page_id, block_id);
  const wrap = (text) => untrustedEnvelope(text, url).text;
  const pin = { chunk_ids: [chunk_id], expected_version: 'x'.repeat(43) };
  const text = 'A: 😀\nB: tea & coffee\nA: <thanks>\nB: bye';
  const pos = { session: 0, turn: 0, page_id, text };
  const preview = 'A: 😀 B: tea…';
  const raw = 'B: tea & coffee\nA: <thanks>';
  const start = 5,
    end = start + [...raw].length;
  const tier = 'external_untrusted';
  const make = () => ({
    links: { sources: [pin], turn_previews: [{ chunk_id, digest: canonicalHash(preview) }] },
    copy: {
      hits: [
        {
          expand: pin,
          chunk_id,
          detail_level: 'l0',
          trust_tier: tier,
          excerpt: wrap('[text] ' + preview),
        },
      ],
    },
    body: { limited: true, passages: [], turns: [{ chunk_id, start, end, text: wrap(raw) }] },
    opened: {
      source_version: pin.expected_version,
      text_offset: 0,
      next_offset: null,
      chunks: [
        {
          page_id,
          block_id,
          chunk_id,
          url,
          trust_tier: tier,
          content_trust_tier: tier,
          next_text_offset: null,
          text: wrap(text),
        },
      ],
    },
  });
  const audit = ({ links, copy, body, opened }, inspect = auditLinkedTurns) =>
    inspect(
      {
        async expand(args) {
          assert.deepEqual(args, pin);
          return { content: [{ type: 'text', text: JSON.stringify(opened) }] };
        },
      },
      new Map([[block_id, pos]]),
      links,
      body,
      copy,
      [pin],
    );
  const fixture = make();
  const { previews, turns } = await audit(fixture);
  const mixed = make();
  mixed.body.passages.push({ expand: { ...pin, chunk_ids: ['block:' + '3'.repeat(36)] } });
  await assert.rejects(audit(mixed), /Mixed turns require dialogue overviews/);
  assert.deepEqual(previews, [pin]);
  assert.deepEqual(turns, [{ page: 0, block: 0, start, end, text: raw, expand: pin }]);
  const fromOverview = () => {
    const value = make();
    const { links, copy } = value;
    links.dialogue_overviews = true;
    links.overviews = links.turn_previews;
    delete links.turn_previews;
    links.restore_chunk_ids = [chunk_id];
    Object.assign(copy.hits[0], {
      detail_level: 'l1',
      excerpt: wrap('[text] ' + preview + '\n#' + block_id),
    });
    return value;
  };
  // A requested restoration can fail to fit. Only an actual restoration
  // prevents the same source from supplying a dialogue window.
  const overview = fromOverview();
  assert.deepEqual(await audit(overview), { previews: [], overviews: [pin], turns });
  for (const change of [
    ({ links }) => delete links.dialogue_overviews,
    ({ links }) => delete links.overviews,
    ({ links }) => (links.overviews[0].digest = sha(preview)),
    ({ links, copy }) =>
      (links.sources[0] = copy.hits[0].expand = { ...pin, chunk_ids: [chunk_id, 'block:other'] }),
    ({ links, copy }) =>
      (links.sources[0] = copy.hits[0].expand = { ...pin, expected_version: 'z'.repeat(43) }),
    ({ copy }) => (copy.hits[0].detail_level = 'l0'),
    ({ body }) => body.passages.push({ expand: pin }),
    ({ body }) => (body.excerpt = { expand: pin }),
  ]) {
    const value = fromOverview();
    change(value);
    await assert.rejects(audit(value));
  }
  const overlap = fromOverview();
  overlap.body.excerpt = { expand: pin };
  await assert.rejects(audit(overlap, auditLinkedExcerpt));
  const checked = fixture.opened;
  checked.text_offset = start;
  checked.chunks[0].text = wrap([...text].slice(start).join(''));
  checked.quote_check = { status: 'found', url, start, end };
  checkLinkedQuote(checked, pos, pin, turns[0]);
  checked.quote_check.start++;
  assert.throws(() => checkLinkedQuote(checked, pos, pin, turns[0]));
  for (const change of [
    ({ links }) => delete links.turn_previews,
    ({ links }) => links.turn_previews.push(links.turn_previews[0]),
    ({ links }) => (links.turn_previews[0].digest = sha(preview)),
    ({ links }) => (links.sources = [{ ...pin, chunk_ids: [chunk_id, 'block:other'] }]),
    ({ copy }) => (copy.hits[0].detail_level = 'l1'),
    ({ body }) => (body.limited = false),
    ({ body }) => (body.excerpt = {}),
    ({ body }) => body.passages.push({ expand: pin }),
    ({ body }) => body.turns.push(body.turns[0]),
    ({ body }) => (body.turns = []),
    ({ body }) => (body.turns[0].expand = pin),
    ({ body }) => (body.turns[0].text = raw),
    ({ body }) => (body.turns[0].text = wrap(raw.toUpperCase())),
    ({ body }) => Object.assign(body.turns[0], { start: start + 1, text: wrap(raw.slice(1)) }),
    ({ body }) => Object.assign(body.turns[0], { end: end - 1, text: wrap(raw.slice(0, -1)) }),
    ({ body }) =>
      Object.assign(body.turns[0], { start: 0, end: [...text].length, text: wrap(text) }),
    ({ opened }) => (opened.source_version = 'y'.repeat(43)),
    ({ opened }) => (opened.chunks[0].text = wrap(text + '!')),
  ]) {
    const value = make();
    change(value);
    await assert.rejects(audit(value));
  }
});

test('replay binds each turn to the first pin, reopened source, displayed range and quote RPC', async () => {
  const conversation = {
    ...session(turn('a', 'red 😀'), turn('b', 'milk\ncontinuation'), turn('c', 'black')),
    session_2: [turn('d', 'white'), turn('e', 'blue'), turn('f', 'green')],
    session_3: [turn('g', 'orange')],
  };
  const { index, layout } = packTranscript(conversation);
  const question = { question: 'Q', category: 1, evidence: ['a', 'b', 'e', 'g'] };
  const receipt = { sha: sha('wire'), bytes: 100 };
  const rpc = (id) => ({ id, request: receipt, response: receipt });
  const run = await evaluateTranscripts(
    [{ conversation, qa: [question, question] }],
    async (pages) => {
      const first = pages.map((_, page) => ({
        page,
        block: 0,
        level: 'l0',
        pin: sha('pin/' + page),
        visible: sha('A: …'),
        points: 4,
        matches: 1,
        intervals: [[0, 3]],
      }));
      const opened = first.map(({ pin }, page) => [pin, sha('opened/' + page)]);
      const observation = {
        query: sha('Q'),
        recall: receipt,
        initial: receipt,
        request: receipt,
        response: receipt,
        status: 'read',
        limited: true,
        selection: sha('plan'),
        overviews: 0,
        first,
        extra: [],
        prompt: rpc(4),
        reopened: opened,
        check: null,
        turnPreviews: first.map((p) => p.pin),
      };
      const ranges = [
        [0, layout[0][0].turns[1].breaks[0]],
        [index.get('e').start, index.get('e').end],
      ];
      const extra = ranges.map(([start, end], page) => ({
        ...first[page],
        level: 'l2',
        partial: true,
        points: end - start,
        intervals: [[start, end]],
        visible: sha([...pages[page][0]].slice(start, end).join('')),
      }));
      const turnChecks = extra.map(({ page, block, pin, visible }, i) => ({
        ...rpc(i + 2),
        page,
        block,
        pin,
        quote: visible,
        found: true,
        start: ranges[i][0],
        end: ranges[i][1],
      }));
      return [
        {
          ...observation,
          extra,
          turnChecks,
          prompt: rpc(1),
          reopened: [...opened, ...opened.slice(0, 2)],
        },
        observation,
      ];
    },
    'dialogue',
  );
  const [row, noTurns] = run.groups[0].rows;
  assert.deepEqual(row.linked.bits, [true, false, true, false]);
  assert.deepEqual(noTurns.linked.bits, [false, false, false, false]);
  const { withTurnPreviews, withTurns, turnChecks, costs } = run.summary.all;
  assert.deepEqual([withTurnPreviews, withTurns, turnChecks], [2, 1, 2]);
  assert.equal(costs.serviceTotal.total, 800);
  assert.equal(costs.promptTotal.total, 400);
  assert.doesNotMatch(JSON.stringify(run), /red 😀|milk|continuation|blue|orange/u);
  const replay = () => JSON.parse(JSON.stringify(run));
  assert.deepEqual(summarize(replay()), run.summary);
  const mixed = replay();
  delete mixed.summary;
  const [r] = mixed.groups[0].rows;
  const o = r.observed;
  const block = layout[2][0];
  o.extra.unshift({
    ...o.first[2],
    level: 'l2',
    visible: block.digest,
    points: block.points,
    intervals: [[0, block.points]],
  });
  o.reopened.splice(3, 0, structuredClone(o.reopened[2]));
  r.linked = coverage([...o.first, ...o.extra], r.targets);
  assert.throws(() => summarize(mixed), /Mixed turns require dialogue overviews/);
  mixed.mode = 'dialogue_overviews';
  assert.throws(() => summarize(mixed), /Mixed turns require dialogue overviews/);
  for (const change of [
    (o) => (o.limited = false),
    (o) => (o.check = o.turnChecks[0]),
    (o) => o.turnPreviews.shift(),
    (o) => o.turnPreviews.push(o.turnPreviews[0]),
    (o) => (o.first[0].level = 'l1'),
    (o) => (o.reopened[0][0] = sha('group')),
    (o) => (o.reopened.at(-1)[1] = sha('different')),
    (o) => o.turnChecks.pop(),
    (o) => (o.turnChecks = []),
    (o) => (o.turnChecks[0].found = false),
    (o) => o.turnChecks[0].id++,
    (o) => (o.turnChecks[1].pin = o.first[0].pin),
    (o) => (o.turnChecks[1].quote = sha('forged')),
    (o) => o.extra.reverse(),
    (o) => (o.extra[0] = o.extra[1]),
    (o, r) => delete r.turnSources,
    (o, r) => {
      o.turnChecks[0].end--;
      o.extra[0].intervals[0][1]--;
      o.extra[0].points--;
      r.turnSources[0].end--;
    },
    (o, r) =>
      (o.extra[1].visible = o.turnChecks[1].quote = r.turnSources[1].digest = sha('forged')),
    (o, r, next) => next.observed.prompt.id--,
  ]) {
    const copy = replay();
    delete copy.summary;
    const [r, next] = copy.groups[0].rows;
    change(r.observed, r, next);
    assert.throws(() => summarize(copy));
  }
});

test('replay keeps a restored passage, a mid-line excerpt and an L1 turn bound to different blocks', async () => {
  const conversation = {
    ...session(turn('a', 'red'), turn('b', 'blue', 'B')),
    session_2: [turn('c', 'green'), turn('d', 'gold', 'B')],
    session_3: [turn('e', '😀'), turn('f', 'grey', 'B')],
  };
  const { pages, layout, index } = packTranscript(conversation);
  const receipt = { sha: sha('wire'), bytes: 101 };
  const rpc = (id) => ({ id, request: receipt, response: receipt });
  const first = pages.map((_, page) => ({
    page,
    block: 0,
    level: 'l1',
    pin: sha('pin/' + page),
    visible: sha('A: …'),
    points: 4,
    matches: 1,
    intervals: [[0, 3]],
  }));
  const opened = first.map(({ pin }, page) => [pin, sha('opened/' + page)]);
  function part(page, start, end) {
    const visible = sha([...pages[page][0]].slice(start, end).join(''));
    return { ...first[page], level: 'l2', visible, points: end - start, intervals: [[start, end]] };
  }
  const whole = part(0, 0, layout[0][0].points);
  const excerpt = { ...part(1, 3, index.get('d').end), partial: true };
  const window = { ...part(2, index.get('f').start, index.get('f').end), partial: true };
  const verify = (item, id) => ({
    ...rpc(id),
    page: item.page,
    block: item.block,
    pin: item.pin,
    quote: item.visible,
    found: true,
    start: item.intervals[0][0],
    end: item.intervals[0][1],
  });
  const observed = {
    query: sha('Q'),
    recall: receipt,
    initial: receipt,
    request: receipt,
    response: receipt,
    status: 'read',
    limited: true,
    selection: sha('selected'),
    overviews: 3,
    first,
    extra: [whole, excerpt, window],
    prompt: rpc(1),
    reopened: [...opened, ...structuredClone(opened)],
    turnOverviews: first.map((p) => p.pin),
    check: verify(excerpt, 2),
    turnChecks: [verify(window, 3)],
  };
  const qa = [{ question: 'Q', category: 1, evidence: ['b', 'd', 'f'] }];
  const run = await evaluateTranscripts(
    [{ conversation, qa }],
    async (_pages, _queries, mode) => {
      assert.equal(mode, 'dialogue_overviews');
      return [observed];
    },
    'dialogue_overviews',
  );
  assert.equal(run.mode, 'dialogue_overviews');
  const missingMode = structuredClone(run);
  delete missingMode.mode;
  assert.throws(() => summarize(missingMode), /explicit dialogue mode/);
  const legacy = { ...run, mode: 'dialogue' };
  assert.throws(() => summarize(legacy), /dialogue_overviews mode/);
  assert.throws(() => compareTranscripts(run, legacy), /dialogue_overviews mode/);
  const [row] = run.groups[0].rows;
  assert.deepEqual(row.linked.bits, [true, true, true]);
  assert.equal(row.turnSources.length, 1);
  assert.equal(row.turnSources[0].page, window.page);
  assert.equal(run.summary.all.withTurnPreviews, 1);
  assert.equal(run.summary.all.excerpt, 1);
  assert.equal(run.summary.all.turnChecks, 1);
  assert.deepEqual(summarize(structuredClone(run)), run.summary);
  for (const change of [
    (o) => delete o.turnOverviews,
    (o) => (o.overviews = 2),
    (o) => o.turnOverviews.pop(),
    (o) => (o.turnPreviews = [o.first[2].pin]),
    (o) => (o.first[2].level = 'l0'),
    (o) => (o.check.id = 3),
    (o) => (o.turnChecks[0].id = 2),
    (o) => (o.check.pin = o.first[2].pin),
    (o) => (o.reopened[3][1] = sha('changed restoration')),
    (o) => (o.reopened[4][1] = sha('changed excerpt')),
    (o) => (o.reopened[4] = o.reopened[5]),
    (o) => (o.reopened[5] = o.reopened[4]),
    (o) => (o.extra[0] = o.extra[2]),
    (o) => o.extra.reverse(),
    (o, r) => r.turnSources.unshift(r.turnSources[0]),
  ]) {
    const copy = structuredClone(run);
    delete copy.summary;
    const [r] = copy.groups[0].rows;
    change(r.observed, r);
    assert.throws(() => summarize(copy));
  }
  const changed = structuredClone(run);
  changed.groups[0].rows[0].observed.turnOverviews.reverse();
  assert.throws(() => compareTranscripts(run, changed));
});
