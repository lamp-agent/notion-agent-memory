import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTranscripts } from '../scripts/bench-transcripts.mjs';
import { compareTranscriptPages } from '../scripts/compare-transcript-pages.mjs';
import { sha } from '../scripts/evidence-utils.mjs';

const turn = (dia_id) => ({ dia_id, speaker: 'Mira', text: 'sample ' + dia_id });
const conversation = {
  session_1: [turn('a'), turn('b')],
  session_2: [turn('c')],
  session_3: [turn('unrelated')],
};
const ask = (question, ...evidence) => ({ category: 1, question, evidence });
const worlds = [
  {
    conversation,
    qa: [
      { category: 5 },
      ask('swap', 'a', 'b'),
      ask('complete', 'a', 'c'),
      ask('incomplete', 'b', 'c'),
    ],
  },
  { conversation, qa: [ask('lost', 'a'), ask('moved', 'a', 'c')] },
];

// Each observation specifies [first page, optional preview turn, optional extra page].
const plans = {
  swap: [
    [0, 0],
    [0, 1],
  ],
  complete: [
    [0, 0],
    [0, 0, 1],
  ],
  incomplete: [
    [0, 0],
    [0, 0, 1],
  ],
  lost: [[0], [2]],
  moved: [[1], [0, 0]],
};
const receipt = (value) => ({ bytes: 100, sha: sha(JSON.stringify(value)) });

function run(side) {
  return evaluateTranscripts(worlds, async (pages, queries) =>
    queries.map((q, i) => {
      function view(page, preview) {
        const source = pages[page][0];
        const text = preview === undefined ? source : source.split('\n')[preview];
        const start = source.indexOf(text);
        return {
          page,
          block: 0,
          level: preview === undefined ? 'l2' : 'l0',
          pin: sha('pin' + page),
          visible: sha(text),
          points: text.length,
          matches: 1,
          intervals: [[start, start + text.length]],
        };
      }
      const [page, preview, extraPage] = plans[q][side];
      const first = [view(page, preview)];
      const extra = extraPage === undefined ? [] : [view(extraPage)];
      return {
        query: sha(q),
        recall: receipt(q),
        initial: receipt(first),
        status: 'read',
        limited: false,
        selection: sha('selected'),
        request: receipt('request'),
        response: receipt(extra),
        first,
        extra,
        check: null,
        overviews: 0,
        reopened: [...first, ...extra].map((p) => [p.pin, sha(pages[p.page][0])]),
        prompt: { id: i + 1, request: receipt(q), response: receipt([first, extra]) },
      };
    }),
  );
}

const delta = (before, after, gains, losses) => ({
  before,
  after,
  gains,
  losses,
  net: after - before,
});

test('page presence, complete turns and complete questions use distinct paired denominators', async () => {
  const before = await run(0),
    after = await run(1);
  const report = compareTranscriptPages(before, after);
  assert.deepEqual(report.all, {
    n: 5,
    marked: 9,
    markedPages: 8,
    deliveredPages: delta(5, 6, 3, 2),
    allPages: delta(2, 3, 2, 1),
    fullTurns: delta(4, 5, 4, 3),
    allTurnsFull: delta(1, 1, 1, 1),
    pagesButIncomplete: delta(1, 2, 1, 0),
  });
  assert.equal(report.singlePage.n, 2);
  assert.deepEqual(report.singlePage.fullTurns, delta(2, 1, 1, 2));
  assert.equal(report.multiPage.n, 3);
  assert.deepEqual(report.multiPage.fullTurns, delta(2, 4, 3, 1));
  assert.deepEqual(report.groups[0].multiPage.allPages, delta(0, 2, 2, 0));
  assert.deepEqual(report.groups[1].all.deliveredPages, delta(2, 1, 1, 2));
  assert.deepEqual(report.groups[1].singlePage.allTurnsFull, delta(1, 0, 0, 1));
  assert.deepEqual(report.keys.allPages, {
    gains: [
      [0, 2],
      [0, 3],
    ],
    losses: [[1, 0]],
  });
  assert.deepEqual(report.keys.pagesButIncomplete.gains, [[0, 3]]);
  assert.deepEqual(report.keys.deliveredPages.losses, [
    [1, 0, 0],
    [1, 1, 1],
  ]);
  assert.deepEqual(report.keys.fullTurns.gains, [
    [0, 1, 0, 1],
    [0, 2, 1, 0],
    [0, 3, 1, 0],
    [1, 1, 0, 0],
  ]);
  assert.deepEqual(report.keys.fullTurns.losses, [
    [0, 1, 0, 0],
    [1, 0, 0, 0],
    [1, 1, 1, 0],
  ]);
  assert.doesNotMatch(JSON.stringify(report), /sample|Mira|unrelated/);
});

test('unchanged runs yield no movement, even with missed turns and omitted questions', async () => {
  const before = await run(0);
  const result = compareTranscriptPages(before, structuredClone(before));
  for (const [name, keys] of Object.entries(result.keys)) {
    assert.deepEqual(keys, { gains: [], losses: [] });
    const n = result.all[name].before;
    assert.deepEqual(result.all[name], delta(n, n, 0, 0));
  }
});

test('replay rejects stale scores, unbound observations and mismatched controls before counting pages', async () => {
  const before = await run(0),
    after = await run(1);
  for (const alter of [
    (r) => r.summary.all.linked.fullTurns++,
    (r) => {
      r.groups[0].rows[0].linked.bits[1] = false;
    },
    (r) => {
      r.groups[0].rows[0].observed.query = sha('another question');
    },
    (r) => {
      r.runner = sha('another script');
    },
    (r) => {
      r.groups[0].rows[1].observed.response = receipt([]);
    },
  ]) {
    const changed = structuredClone(after);
    alter(changed);
    assert.throws(() => compareTranscriptPages(before, changed));
  }
});
