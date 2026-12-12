import assert from 'node:assert/strict';
import test from 'node:test';
import { clock, evaluateTime, summarizeTime } from '../scripts/bench-time.mjs';

test('the benchmark clock preserves calendar fields without host time zone conversion', () => {
  assert.equal(clock('2024/02/29 (Thu) 23:59'), '2024-02-29T23:59:00Z');
  for (const value of ['2024/02/31 (Sat) 23:59', '2024/02/29 (Thu) 24:00', '2024/02/29'])
    assert.throws(() => clock(value));
});

test('the time experiment charges dated evidence and audits both arms against one source', async () => {
  const row = {
    question: 'How many terns did I count yesterday?',
    question_date: '2024/06/14 (Fri) 08:13',
    haystack_sessions: [
      [{ content: 'I counted 14 terns today.', has_answer: true }],
      [{ content: 'I counted 55 terns today.' }],
    ],
    haystack_dates: ['2024/06/13 (Thu) 17:14', '2024/06/12 (Wed) 16:55'],
    haystack_session_ids: ['first', 'second'],
    answer_session_ids: ['first'],
  };
  const answers = {};
  const pair = await evaluateTime(row, (name, response, askedAt) => {
    answers[name] = { response, askedAt };
  });
  const s = summarizeTime([pair]);
  assert.equal(answers.plain.askedAt, undefined);
  assert.equal(answers.dated.askedAt, clock(row.question_date));
  assert.equal(s.dated.verifiedPins, 2);
  assert.equal(s.plain.verifiedPins, 2);
  assert.deepEqual(
    answers.plain.response.hits,
    answers.dated.response.hits.map(({ source_occurred_at, ...rest }) => rest),
  );
  assert.equal(
    s.dated.chargedBytes - s.plain.chargedBytes,
    s.dated.anchorBytes + s.dated.dateBytes,
  );
  assert.equal(s.dated.fullAll, 1);
  assert.equal(
    s.dated.dateBytes,
    2 * Buffer.byteLength(',"source_occurred_at":"2024-06-13T17:14:00Z"'),
  );
  assert.equal(s.dated.anchorBytes, Buffer.byteLength(',"asked_at":"2024-06-14T08:13:00Z"'));
  assert.ok(s.dated.maxCharged <= 8192);
  assert.equal(s.plain.anchorBytes + s.plain.dateBytes, 0);
  await assert.rejects(evaluateTime({ ...row, haystack_dates: [] }));
});
