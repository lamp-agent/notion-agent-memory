import assert from 'node:assert/strict';
import test from 'node:test';
import { mentionScore, mentionTopics } from '../dist/search/mention-rank.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore } from '../scripts/evidence-utils.mjs';

function searches(t, pages) {
  const { engine, positions, close } = buildStore(pages);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const read = async (input) => JSON.parse((await reader.expand(input)).content[0].text);
  const chunk_ids = ['block:' + positions.keys().next().value];
  return async (find, context_query) => {
    const expand = { chunk_ids, expected_version: (await read({ chunk_ids })).source_version };
    const out = await read({ find_mentions: { expand, find, context_query } });
    return out.chunks.map((c) => positions.get(c.expand.chunk_ids[0].slice(6)).session);
  };
}

test('a split Han compound distinguishes namesakes on separate pages', async (t) => {
  const search = searches(t, [
    ['白鹭线有多条路线，补给安排已经更新。'],
    ['白鹭公园的寄存柜在北门。'],
    ['白鹭线长程组的水站放在粮仓外墙。'],
    ['白鹭线亲子短程组最后选了风车草坪做补水点。'],
    ['白鹭线为双桨艇备好了晾晒架。'],
  ]);
  const query = '白鹭线这次改线后，亲子短程组的路线图上唯一的补水点写哪里？';
  assert.equal((await search('白鹭', query))[0], 3);
  assert.equal((await search('白鹭', '白鹭线双桨艇的晾晒架在哪里？'))[0], 4);
});

test('a Han or English question can rank the same Latin code without admitting a longer code', async (t) => {
  const search = searches(t, [
    ['Q9 plans'],
    ['Q9 lighthouse renovation starts in May.'],
    ['Ｑ９的冷萃壶换了盖子。'],
    ['Q90 lighthouse renovations and 冷萃壶'],
  ]);
  assert.deepEqual(await search('Q9', 'Q9的冷萃壶在哪？'), [2, 1]);
  assert.deepEqual(await search('Q9', 'When are Q9 lighthouse renovations?'), [1, 2]);
});

test('a recovered compound needs the same characters in native and rendered text', () => {
  const score = mentionScore(mentionTopics('白鹭的补水点？', '白鹭'));
  assert.ok(score('白鹭补水点', '**白鹭补水点**') > 0);
  assert.equal(score('白鹭', '[白鹭](https://example.org/补水点)'), 0);
  assert.equal(score('白鹭补水点', '白鹭'), 0);
  assert.equal(score('白鹭补，水，点', '白鹭补，水，点'), 0);
});

test('punctuation, stop words, spaces and the compulsory name break runs of single Han characters', () => {
  assert.deepEqual(mentionTopics('补、水 补 水 补的水 补白鹭水 什么 今天 已经', '白鹭'), []);
  assert.deepEqual(mentionTopics('冷萃壶，冷萃壶', '冷萃壶'), []);
  assert.deepEqual(mentionTopics('补X水、补9水', '白鹭'), []);
  assert.deepEqual(mentionTopics(undefined, '白鹭'), []);
});

test('unsegmented terms are bounded, deduplicated and do not crowd out established topics', () => {
  const query = '冷萃壶 冷萃壶 青岚堰 晾晒架 双桨艇 亲子短程组';
  const parts = mentionTopics(query, '白鹭');
  assert.ok(parts.length > 0 && parts.length <= 16);
  assert.equal(new Set(parts).size, parts.length);
  assert.ok(parts.every((s) => [...s].length >= 2));
  const codes = Array.from({ length: 16 }, (_, i) => 'p' + i);
  assert.deepEqual(mentionTopics('补水点 ' + codes.join(' '), '白鹭'), codes);
  assert.deepEqual(
    mentionTopics('Which lighthouse renovations or renovation for Kestrel?', 'Kestrel'),
    ['lighthouse', 'renovations'],
  );
});

test('removing a Han name with a Latin suffix preserves the boundary of a longer code', () => {
  const topics = mentionTopics('白鹭Q9 和白鹭Q90 哪个先到？', '白鹭Q9');
  assert.ok(topics.includes('q90'));
  assert.ok(!topics.includes('q9'));
});
