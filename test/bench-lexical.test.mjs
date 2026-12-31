import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { compareLexical, lexicalRanks } from '../scripts/bench-lexical.mjs';

const example = {
  question_id: 'case-1',
  question_type: 'example',
  question: 'Where did we put the flugelhorn?',
  haystack_session_ids: ['one', 'two'],
  haystack_sessions: [
    [
      { role: 'user', content: 'We went out.' },
      { role: 'assistant', content: 'We stored the flugelhorn in the attic.' },
    ],
    [{ role: 'user', content: 'The trombone went in a cupboard.' }],
  ],
  answer_session_ids: ['one'],
};

test('the two FTS5 controls use the same literal tokens and keep their own stemming rules', () => {
  const sessions = ['running quickly', 'cats run', 'a frog'];
  assert.deepEqual(lexicalRanks({ sessions, query: 'RUN run “run”' }), {
    unicode61: [1],
    porter: [0, 1],
  });
  assert.deepEqual(lexicalRanks({ sessions, query: '“”*():' }), { unicode61: [], porter: [] });
  const operators = lexicalRanks({
    sessions: ['and', 'or', 'near', 'not'],
    query: '"NEAR"* (OR : NOT) AND',
  });
  for (const ids of Object.values(operators)) assert.deepEqual(ids, [0, 1, 2, 3]);
});

test('BM25 ranks sessions by relevance then input position, keeping at most ten distinct pages', () => {
  const sessions = [...Array(12).fill('Café begins tomorrow'), 'CAFÉ café café', 'other'];
  for (const ranked of Object.values(lexicalRanks({ sessions, query: 'cafe' })))
    assert.deepEqual(ranked, [12, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('the controls and project see every turn but never the labels, IDs, role or time inside metadata', async (t) => {
  const requests = [];
  const recall = MemoryRanking.prototype.recall;
  t.mock.method(MemoryRanking.prototype, 'recall', function (request) {
    requests.push(request);
    return recall.call(this, request);
  });
  const alternative = {
    ...example,
    question_id: 'case-2',
    answer_session_ids: ['secret-flugelhorn-label'],
    haystack_session_ids: ['changed', 'secret-flugelhorn-label'],
    haystack_sessions: example.haystack_sessions.map((turns) =>
      turns.map((t) => ({
        ...t,
        role: 'flugelhorn',
        has_answer: true,
        date: '1951-03-14',
      })),
    ),
    answer: 'secret-flugelhorn-answer',
  };
  const r = await compareLexical([example, alternative, { question_id: 'no_abs' }]);
  assert.deepEqual([r.n, r.excluded], [2, 1]);
  assert.equal(requests.length, 2);
  for (const q of requests)
    assert.deepEqual(q, {
      query: example.question,
      limit: 10,
      reinforce: false,
      detail_level: 'l1',
      scope: '',
      decision_context: true,
    });
  const [a, b] = r.results;
  assert.equal(a.inputSha256, b.inputSha256);
  for (const name of ['project', 'unicode61', 'porter']) {
    assert.deepEqual(a[name].retrieved, b[name].retrieved);
    assert.equal(a[name].hit1, true);
    assert.equal(b[name].hit1, false);
  }
  assert.doesNotMatch(JSON.stringify(r), /secret-flugelhorn|1951-03-14|attic|cupboard|Where did/u);
});

test('compute wins and losses on paired questions and keep missing evidence in the denominator', async (t) => {
  let run = 0;
  t.mock.method(MemoryRanking.prototype, 'recall', async () => ({
    hits: run++ ? [] : [{ page_id: '00000000-0000-4000-8000-000000000003' }],
  }));
  const rows = [
    { ...example, answer_session_ids: ['two'] },
    { ...example, question_id: 'case-2' },
    { ...example, question_id: 'case-3', answer_session_ids: ['one', 'two'] },
  ];
  const r = await compareLexical(rows.map((row) => ({ ...row, question: 'flugelhorn' })));
  for (const name of ['unicode61', 'porter']) {
    // The third question needs both sessions. The first one counts at Hit@1 only.
    assert.deepEqual(r.summary.hit1[name], { correct: 2, wins: 1, ties: 0, losses: 2 });
    assert.deepEqual(r.summary.all5[name], { correct: 1, wins: 1, ties: 1, losses: 1 });
    assert.deepEqual(r.summary.all10[name], r.summary.all5[name]);
  }
  assert.equal(r.summary.hit1.project, 1);
});

test('refuse duplicate question IDs, even for excluded questions, and ambiguous source IDs', async () => {
  await assert.rejects(
    compareLexical([{ question_id: 'bad_abs' }, { question_id: 'bad_abs' }]),
    /duplicate question ID/,
  );
  await assert.rejects(
    compareLexical([{ ...example, haystack_session_ids: ['one', 'one'] }]),
    /ambiguous evidence/,
  );
});
