import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { evaluateLocomo } from '../scripts/bench-locomo.mjs';

const canary = randomUUID();
const turn = (id, text) => ({
  dia_id: canary + id,
  speaker: 'Keeper',
  text,
  img_url: canary,
  blip_caption: canary,
});
const ask = (...ids) => ({
  question: 'Which color?',
  evidence: ids.map((id) => canary + id),
  answer: canary,
  category: 1,
});
const conversation = {
  session_2: [turn(3, 'blue')],
  session_1: [turn(1, 'red'), turn(2, 'green')],
  session_1_date_time: canary,
};

test('LoCoMo sends only speaker text and queries, separates localization from complete disclosure', async () => {
  const world = {
    conversation,
    sample_id: canary,
    observation: canary,
    qa: [ask(1, 1, 2), ask(1, 3), ask(), ask(1, 4), { ...ask(3), category: 5 }],
  };
  const requests = [];
  const report = await evaluateLocomo([world, { conversation, qa: [ask(3)] }], {
    buildStore(...args) {
      requests.push(args);
      return {
        close() {
          requests.push('closed');
        },
      };
    },
    async observe(_store, ...args) {
      requests.push(args);
      return {
        bytes: 1024,
        hits: [
          {
            session: 0,
            turn: 0,
            full: true,
            supporting: [{ session: 0, turn: 1, full: false }],
          },
          { session: 1, turn: 0, full: true, supporting: [] },
        ],
      };
    },
  });
  const source = [[['Keeper: red', 'Keeper: green'], ['Keeper: blue']]];
  const query = ['Which color?'];
  assert.deepEqual(requests, [source, query, query, 'closed', source, query, 'closed']);
  assert.ok(!JSON.stringify(report).includes(canary));
  assert.deepEqual(report.results[0].expected, [
    [0, 0],
    [0, 1],
  ]);
  assert.equal(report.results[0].category, 1);
  assert.ok(!JSON.stringify(report).includes('Which color?'));
  assert.ok(!JSON.stringify(report).includes('Keeper'));
  const { summary, groupMacro } = report;
  assert.deepEqual(summary.skipped, { adversarial: 1, noEvidence: 1, unresolved: 1 });
  assert.equal(summary.total, 6);
  assert.equal(summary.scored, 3);
  assert.equal(summary.markedTurns, 5);
  assert.equal(summary.locatedAll, 3);
  assert.equal(summary.fullAll, 2);
  assert.equal(summary.meanFullFraction, 2.5 / 3);
  assert.equal(groupMacro.fullAll, 0.75);
  assert.equal(groupMacro.meanFullFraction, 0.875);
  assert.deepEqual(
    report.results.map((r) => [r.group, r.index]),
    [
      [0, 0],
      [0, 1],
      [1, 0],
    ],
  );
});

test('LoCoMo scores the real response, including a session hit on the wrong turn and an empty result', async () => {
  const world = {
    conversation,
    qa: [
      { ...ask(3), question: 'blue' },
      { ...ask(2), question: 'red' },
      { ...ask(1), question: 'ochre' },
    ],
  };
  const { results } = await evaluateLocomo([world]);
  assert.deepEqual(
    results.map((r) => [r.sessionAll, r.locatedAll, r.fullAll]),
    [
      [true, true, true],
      [true, false, false],
      [false, false, false],
    ],
  );
});

test('LoCoMo rejects ambiguous sources and execution errors without turning them into misses', async () => {
  const world = { conversation, qa: [ask(1)] };
  await assert.rejects(
    evaluateLocomo([{ ...world, conversation: { session_1: [turn(1, 'a'), turn(1, 'b')] } }]),
    /Ambiguous/,
  );
  await assert.rejects(evaluateLocomo([{ conversation, qa: [ask()] }]), /No scorable/);
  let closed = false;
  await assert.rejects(
    evaluateLocomo([world], {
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
  assert.equal(closed, true);
});
