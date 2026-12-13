import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTranscripts } from '../scripts/bench-transcripts.mjs';
import { sha } from '../scripts/evidence-utils.mjs';
import { observeTranscripts } from '../scripts/transcript-observer.mjs';
import { compareTranscripts, summarize } from '../scripts/transcript-report.mjs';

const turn = (dia_id, speaker, text) => ({ dia_id, speaker, text });
const worlds = (conversation, evidence) => [
  { conversation, qa: [{ category: 1, question: 'Where are the festival banners?', evidence }] },
];
const run = (data, mode) => evaluateTranscripts(data, observeTranscripts, mode);
const observation = (r) => r.groups[0].rows[0].observed;

test('the extended prompt changes only the read budget and keeps the actual quote audits', async () => {
  const conversation = {
    session_1: [
      turn('a', 'Ana', 'Who has the festival banners?'),
      turn('b', 'Bea', 'I sent the list of festival banners.'),
      turn('c', 'Ana', 'Thanks!'),
    ],
  };
  const targets = [];
  for (let i = 0; i < 9; i++) {
    targets.push('answer' + i);
    conversation['session_' + (i + 2)] = [
      turn('left' + i, 'Bea', 'b'.repeat(1260)),
      turn(
        'answer' + i,
        'Ana',
        'The festival banners are at booth ' + i + ' 🎏 & ' + 'a'.repeat(160),
      ),
      turn('right' + i, 'Bea', 'c'.repeat(1480)),
    ];
  }
  const data = worlds(conversation, targets);
  const original = await run(data, 'dialogue_overviews');
  const extended = await run(data, 'dialogue_extended');
  const a = observation(original),
    b = observation(extended);
  assert.equal(original.maxReadBytes, 3072);
  assert.equal(extended.maxReadBytes, 8192);
  assert.deepEqual(b.initial, a.initial);
  assert.deepEqual(b.first, a.first);
  assert.deepEqual(b.turnPreviews, a.turnPreviews);
  assert.deepEqual(b.turnOverviews, a.turnOverviews);
  assert.equal(
    b.prompt.request.bytes - a.prompt.request.bytes,
    Buffer.byteLength(',"dialogue_bytes":"8192"'),
  );
  assert.notDeepEqual(b.request, a.request);
  const relabeled = { ...original, mode: 'dialogue_extended', maxReadBytes: 8192 };
  assert.throws(() => compareTranscripts(original, relabeled));
  assert.ok(a.response.bytes <= 3072 && b.response.bytes > 3072 && b.response.bytes <= 8192);
  assert.ok(b.turnChecks.length && b.turnChecks.every((q) => q.found));
  const paired = compareTranscripts(original, extended);
  assert.deepEqual(paired.modes, { before: 'dialogue_overviews', after: 'dialogue_extended' });
  assert.equal(paired.initialChanged, 0);
  assert.deepEqual(summarize(JSON.parse(JSON.stringify(extended))), extended.summary);
  assert.doesNotMatch(JSON.stringify(extended), /festival|booth/u);
  for (const [source, change] of [
    [extended, (r) => delete r.maxReadBytes],
    [extended, (r) => (r.maxReadBytes = 3072)],
    [original, (r) => (r.maxReadBytes = 8192)],
    [extended, (r) => (r.mode = 'dialogue_overviews')],
    [extended, (r) => (observation(r).response.bytes = 8193)],
    [extended, (r) => (observation(r).turnChecks[0].found = false)],
    [extended, (r) => (observation(r).turnChecks[0].quote = sha('wrong'))],
  ]) {
    const changed = structuredClone(source);
    delete changed.summary;
    change(changed);
    assert.throws(() => summarize(changed));
    assert.throws(() => compareTranscripts(source, changed));
  }
});

test('no dialogue previews keep the original 3072-byte read even in extended mode', async () => {
  const data = worlds({ session_1: [turn('a', 'Ana', 'The festival banners are at the pier.')] }, [
    'a',
  ]);
  const ordinary = await run(data, 'dialogue_overviews');
  const extended = await run(data, 'dialogue_extended');
  const row = observation(extended);
  assert.ok(row.request && row.response);
  assert.ok(!row.turnPreviews && !row.turnOverviews);
  assert.deepEqual(row.request, observation(ordinary).request);
  assert.deepEqual(compareTranscripts(ordinary, extended).changedRows, []);
  // Earlier in-memory observations have neither a file protocol nor a declared ceiling.
  delete ordinary.maxReadBytes;
  assert.deepEqual(summarize(ordinary), ordinary.summary);
  for (const arm of [ordinary, extended]) {
    delete arm.summary;
    observation(arm).response.bytes = 3073;
    assert.throws(() => summarize(arm));
  }
});

test('only extended reads can mix a whole passage and L0 turns without an L1 pin', async () => {
  const data = worlds(
    {
      session_1: [turn('a', 'Ana', 'Hello'), turn('b', 'Bea', 'Pier 🎏')],
      session_2: [turn('c', 'Ana', 'Desk')],
    },
    ['b', 'c'],
  );
  const receipt = { sha: sha('wire'), bytes: 100 };
  const rpc = (id) => ({ id, request: receipt, response: receipt });
  const extended = await evaluateTranscripts(
    data,
    async ([[text], [other]], [query]) => {
      const part = (page, level, raw, start = 0) => {
        const points = [...raw].length;
        return {
          page,
          block: 0,
          level,
          pin: sha('pin' + page),
          visible: sha(raw),
          points,
          matches: 1,
          intervals: [[start, start + points]],
        };
      };
      const [a, b] = text.split('\n');
      const initial = part(0, 'l0', a),
        whole = part(1, 'l2', other);
      const start = [...a].length + 1;
      const window = { ...part(0, 'l2', b, start), partial: true };
      const opened = (p) => [p.pin, sha('opened' + p.page)];
      return [
        {
          query: sha(query),
          recall: receipt,
          initial: receipt,
          request: receipt,
          response: receipt,
          status: 'read',
          limited: true,
          selection: sha('selection'),
          overviews: 0,
          first: [initial],
          extra: [whole, window],
          prompt: rpc(1),
          check: null,
          reopened: [opened(initial), opened(whole), opened(window)],
          turnPreviews: [initial.pin],
          turnChecks: [
            {
              ...rpc(2),
              page: 0,
              block: 0,
              pin: window.pin,
              quote: window.visible,
              found: true,
              start,
              end: start + window.points,
            },
          ],
        },
      ];
    },
    'dialogue_extended',
  );
  assert.equal(extended.summary.all.linked.allTurnsFull, 1);
  for (const mode of ['dialogue_overviews', 'dialogue'])
    assert.throws(() => summarize({ ...extended, mode, maxReadBytes: 3072 }), /Mixed turns/);
  const altered = structuredClone(extended);
  observation(altered).turnPreviews[0] = sha('unknown pin');
  assert.throws(() => summarize(altered));
});
