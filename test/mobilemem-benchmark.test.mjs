import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { evaluateMobileMem } from '../scripts/bench-mobilemem.mjs';

const secret = randomUUID();
const at = (minute) => '2025-01-01 12:' + String(minute).padStart(2, '0') + ':00';
const turn = (id, content) => ({
  id: secret + id,
  name: 'Notes',
  role: 'system',
  timestamp: at(id),
  content,
  metadata: secret,
});
const a = turn(1, 'red'),
  b = turn(2, 'green'),
  blank = turn(3, '  '),
  c = turn(4, 'blue'),
  d = turn(6, 'violet');
const ask = (question, cutoff, ...messages) => ({
  question,
  effective_timestamp: at(cutoff),
  golden_answers: [secret],
  source_evidences: messages.map((m) => ({ ...m, name: secret })),
});
const world = (qa, sessions = [[a, b], [blank], [c, d]]) => ({
  sessions: sessions.map((messages) => ({ id: secret, messages, side_note: secret })),
  person: secret,
  graphs: secret,
  revised_qa_pairs: secret,
  old_question_type_toolbook: secret,
  question_type_toolbook: {
    question_types: [{ qa_pairs: qa.slice(0, 1) }, { qa_pairs: qa.slice(1) }],
  },
});

test('MobileMem masks the suffix, separates users and counts only cited gold messages', async () => {
  const requests = [];
  const query = 'Find colors';
  const cross = ask(query, 4, a, b, c);
  const report = await evaluateMobileMem(
    [world([cross, ask(query, 5, b, c), ask(query, 5, c), ask(query, 3, blank)]), world([cross])],
    {
      buildStore(...args) {
        requests.push(args);
        return {
          close() {
            requests.push('closed');
          },
        };
      },
      async observe(_handle, ...args) {
        requests.push(args);
        return {
          bytes: 512,
          hits: [
            { session: 0, turn: 0, full: true, supporting: [{ session: 0, turn: 1, full: false }] },
            { session: 1, turn: 0, full: true, supporting: [] },
          ],
        };
      },
    },
  );
  const prefix = [[['Notes: red', 'Notes: green'], ['Notes: blue']]];
  const entire = [
    [
      ['Notes: red', 'Notes: green'],
      ['Notes: blue', 'Notes: violet'],
    ],
  ];
  assert.deepEqual(requests, [
    prefix,
    [query],
    [query],
    'closed',
    entire,
    [query],
    [query],
    [query],
    'closed',
    prefix,
    [query],
    'closed',
    entire,
    [query],
    'closed',
  ]);
  const json = JSON.stringify(report);
  for (const hidden of [secret, query, 'Notes', 'violet', at(4)]) assert.ok(!json.includes(hidden));
  const { groups, temporal, retrospective } = report;
  assert.deepEqual(groups[0], {
    group: 0,
    sessions: 2,
    turns: 4,
    emptyMessages: 1,
    total: 4,
    emptyEvidence: 1,
    lastTurnMarked: 3,
    lastSessionMarked: 3,
    onlyLastSession: 1,
    onlyLastTurn: 1,
    partialSession: 3,
    futureMessages: 3,
    prefixes: 1,
  });
  assert.equal(temporal.summary.scored, 3);
  assert.equal(temporal.summary.earlier.markedTurns, 5);
  assert.equal(temporal.summary.earlier.fullTurns, 2);
  assert.equal(temporal.summary.earlier.fullAll, 2);
  assert.equal(temporal.summary.earlier.locatedAll, 3);
  assert.equal(temporal.groupMacro.earlier.fullAll, 0.75);
  assert.equal(temporal.summary.fullAll, 2);
  assert.equal(temporal.summary.allTurnsFull, 0);
  assert.equal(temporal.summary.allTurnsLocated, 3);
  assert.equal(retrospective.summary.scored, 4);
  assert.equal(retrospective.summary.fullAll, 3);
  assert.equal(retrospective.summary.allTurnsFull, 1);
  assert.equal(retrospective.summary.markedTurns, 9);
  assert.deepEqual(temporal.results[0].earlier.expected, [
    [0, 0],
    [0, 1],
  ]);
  assert.deepEqual(temporal.results[0].expected, [
    [0, 0],
    [0, 1],
    [1, 0],
  ]);
  assert.equal(temporal.results[0].sourceSha256, temporal.results[1].sourceSha256);
  assert.notEqual(temporal.results[0].cutoffSha256, temporal.results[1].cutoffSha256);
  assert.notEqual(temporal.results[0].sourceSha256, retrospective.results[0].sourceSha256);
  assert.equal(temporal.results[0].requestSha256, retrospective.results[0].requestSha256);
});

test('MobileMem uses the real recall response with different earlier and full-history coverage', async () => {
  const questions = [
    ask('red', 5, a, c),
    ask('green', 5, a, c),
    ask('violet', 5, a, c),
    ask('violet', 6, d),
  ];
  const { temporal, retrospective } = await evaluateMobileMem([world(questions)]);
  assert.deepEqual(
    temporal.results.map((r) => [r.earlier.sessionAll, r.earlier.fullAll, r.fullAll]),
    [
      [true, true, false],
      [true, false, false],
      [false, false, false],
    ],
  );
  assert.equal(temporal.results[2].hits.length, 0);
  assert.equal(retrospective.results[2].hits.length, 1);
  assert.equal(retrospective.results[3].allTurnsFull, true);
  assert.ok(retrospective.results.every((r) => r.bytes <= 8192 && r.responseSha256));
});

test('MobileMem rejects invalid clocks, ambiguous IDs and mismatched labels before indexing', async () => {
  const never = {
    buildStore() {
      throw new Error('unexpected store');
    },
  };
  const cross = ask('red', 5, a, c);
  for (const [input, reason] of [
    [world([cross], [[a], [a]]), /ambiguous/],
    [world([cross], [[a], [{ ...b, timestamp: a.timestamp }]]), /chronological/],
    [world([{ ...cross, effective_timestamp: '2025-02-30 12:00:00' }]), /Invalid time/],
    [world([ask('red', 4, a, d)]), /Future/],
    [world([ask('red', 5, a, a)]), /Duplicate/],
    [world([ask('red', 5, a, { ...c, id: secret })]), /does not match/],
    [world([ask('red', 5, a, { ...c, content: b.content })]), /does not match/],
    [world([ask('red', 5, a, { ...c, role: 'user' })]), /does not match/],
    [world([ask('red', 5, a, { ...c, timestamp: at(5) })]), /does not match/],
  ]) {
    await assert.rejects(evaluateMobileMem([input], never), reason);
  }
  let closed = false;
  await assert.rejects(
    evaluateMobileMem([world([cross])], {
      buildStore: () => ({
        close() {
          closed = true;
        },
      }),
      async observe() {
        throw new Error('reader unavailable');
      },
    }),
    /reader unavailable/,
  );
  assert.ok(closed);
});
