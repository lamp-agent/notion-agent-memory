import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { recallQuery } from '../dist/storage/recall-query.js';
import { matchExpression } from '../dist/storage/segmenter.js';
import { evaluate } from '../scripts/bench-recall.mjs';
import { rich, workspace } from './sync-notion-fixture.mjs';

function ranker(store) {
  return new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
  );
}

test('questions retrieve the subject instead of matching only question words', async (t) => {
  const w = workspace(t);
  const db = w.page('Database 数据库');
  w.page('我的计划是什么？');
  w.page('What is my name?');
  const { store, service } = w.start();
  await service.sync();
  const engine = ranker(store);
  for (const query of ['我的数据库是什么？', 'What is my preferred database?']) {
    const { hits } = await engine.recall({ query, reinforce: false });
    assert.deepEqual(
      hits.map((h) => h.page_id),
      [db.id],
    );
  }
  assert.deepEqual(
    (await engine.recall({ query: 'What is my zeppelin?', reinforce: false })).hits,
    [],
  );
  for (const query of ['DB-42', 'is-it', 'the', 'rollback', 'what is', '???'])
    assert.equal(recallQuery(query).expression, matchExpression(query));
});

test('one long page cannot consume all recall slots inside the candidate pool', async (t) => {
  const w = workspace(t);
  const log = w.page('Log');
  for (let i = 0; i < 115; i++)
    w.block(log, 'paragraph', { rich_text: rich('orbit schedule ' + i) });
  const note = w.page('Other project');
  w.block(note, 'paragraph', { rich_text: rich('orbit launch archive') });
  const { store, service } = w.start();
  await service.sync();
  const query = 'orbit schedule';
  const { hits } = await ranker(store).recall({ query, limit: 2, reinforce: false });
  assert.deepEqual(
    hits.map((h) => h.page_id),
    [log.id, note.id],
  );
  assert.ok(hits[0].additional_citations.length > 0);
  const chunks = await new HybridSearch(store, { embeddingModel: null, rerankModel: null }).search({
    query,
    limit: 2,
  });
  assert.deepEqual(
    chunks.map((h) => h.page_id),
    [log.id, log.id],
  );
});

test('session evaluation keeps gold fields outside the request and scores all evidence', async () => {
  const row = {
    question_id: 'gold-id',
    question: 'Which items?',
    question_type: 'gold-type',
    answer: 'gold-answer',
    haystack_session_ids: ['answer_x', 'd', 'answer_y'],
    answer_session_ids: ['answer_x', 'answer_y'],
    haystack_sessions: [
      [
        { role: 'user', content: 'first', has_answer: true },
        { role: 'assistant', content: 'second' },
      ],
      [{ content: 'noise' }],
      [{ content: 'third' }],
    ],
  };
  const partial = await evaluate(row, async (input) => {
    assert.deepEqual(JSON.parse(JSON.stringify(input)), {
      query: row.question,
      sessions: ['first\nsecond', 'noise', 'third'],
    });
    return { retrieved: [0, 1], ms: 1 };
  });
  assert.equal(partial.hit1, true);
  assert.equal(partial.all5, false);
  assert.equal(partial.all10, false);
  const full = await evaluate(row, async () => ({ retrieved: [1, 0, 2], ms: 1 }));
  assert.equal(full.hit1, false);
  assert.equal(full.all5, true);
  await assert.rejects(evaluate(row, async () => ({ retrieved: [1, 1], ms: 1 })));
  await assert.rejects(
    evaluate(row, async () => {
      throw new Error('failure');
    }),
    /failure/,
  );
  await assert.rejects(evaluate({ ...row, answer_session_ids: ['unknown'] }), /Missing/);
});

test('session evaluation uses real recall and resets the store for each question', async () => {
  const row = {
    question_id: 'a',
    question: 'zeppelins',
    question_type: 'synthetic',
    haystack_session_ids: ['a', 'b'],
    answer_session_ids: ['a'],
    haystack_sessions: [[{ content: 'zeppelins' }], [{ content: 'no match' }]],
  };
  assert.deepEqual((await evaluate(row)).retrieved, [0]);
  const next = await evaluate({
    ...row,
    haystack_sessions: [[{ content: 'other' }], [{ content: 'still no match' }]],
  });
  assert.deepEqual(next.retrieved, []);
  assert.equal(next.all10, false);
});

test('two-word questions ignore filler and ordinary noun inflections match', async (t) => {
  const w = workspace(t);
  const target = w.page('library');
  w.page('My calendar');
  w.page('我的项目');
  const { store, service } = w.start();
  await service.sync();
  const rank = ranker(store);
  const read = async (query) =>
    (await rank.recall({ query, reinforce: false })).hits.map((h) => h.page_id);
  assert.deepEqual(await read('My zeppelin?'), []);
  assert.deepEqual(await read('我的量子?'), []);
  assert.deepEqual(await read('Which libraries?'), [target.id]);
});
