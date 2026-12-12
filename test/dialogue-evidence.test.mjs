import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore, options } from '../scripts/evidence-utils.mjs';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

const english = {
  query: 'What did Nora pack for the alpine lantern workshop?',
  turns: [
    'Nora: Saturday is fine.',
    'Ravi: Pack for the alpine lantern workshop.',
    'Nora: Tin & jade clips.',
    '',
    'Ravi: Alpine lantern workshop training.',
    'Ravi: Alpine lantern workshop logistics.',
  ],
};
const chinese = {
  query: '小满给山谷灯笼展带了什么？',
  turns: [
    '小满：正好周六见。',
    '林东：山谷灯笼展的东西记得带。',
    '小满：选了青瓷夹子和铜线。',
    '',
    '林东：山谷灯笼展培训。',
    '林东：山谷灯笼展后勤。',
  ],
};

async function compare(t, { query, turns }) {
  const { engine, positions, close } = buildStore([turns]);
  t.after(close);
  const id = (turn) => 'block:' + Array.from(positions.keys())[turn];
  async function read(max_tokens = 8192) {
    const result = await engine.recall({
      ...options,
      query,
      max_tokens,
      pin_sources: 'compact',
      include_source_time: true,
    });
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= max_tokens);
    assert.equal(result.hits.length, 1);
    const { supporting_passages: parts = [], ...main } = result.hits[0];
    assert.ok(parts.length <= 2);
    return { main, parts, size: result.tokens_used };
  }
  const lookup = t.mock.method(engine.store.retrieval, 'paragraphNeighbors', () => new Map());
  const old = await read();
  lookup.mock.restore();
  const current = await read();
  assert.deepEqual(current.main, old.main);
  assert.deepEqual(current.main.expand.chunk_ids, [id(1)]);
  return { old, current, read, id, reader: new MemoryExpansion(engine.store, {}, 1024) };
}

for (const [language, data] of [
  ['English', english],
  ['Chinese', chinese],
]) {
  test(
    language + ' dialogue can show the named response even with two competing matches',
    async (t) => {
      const { old, current, id, reader, read } = await compare(t, data);
      assert.equal(old.parts.length, 2);
      assert.ok(old.parts.every((p) => !p.expand.chunk_ids.includes(id(2))));
      const reply = current.parts.find((p) => p.expand.chunk_ids.includes(id(2)));
      assert.ok(reply);
      assert.equal(reply.detail_level, 'l2');
      assert.ok(reply.excerpt.includes(data.turns[2].replace('&', '&amp;')));
      assert.equal(reply.page_id, current.main.page_id);
      assert.notEqual(reply.expand.expected_version, current.main.expand.expected_version);
      const expanded = JSON.parse(
        (await reader.expand({ ...reply.expand, verify_quote: data.turns[2] })).content[0].text,
      );
      assert.equal(expanded.quote_check.status, 'found');
      assert.equal(expanded.chunks[0].chunk_id, id(2));
      assert.equal(expanded.source_version, reply.expand.expected_version);
      assert.deepEqual(await read(current.size), current);
      const smaller = await read(current.size - 1);
      assert.deepEqual(smaller.main, current.main);
      assert.ok(smaller.parts.length < current.parts.length);
    },
  );
}

test('a direct answer stays in its original form when the other slot changes', async (t) => {
  const turns = [...english.turns];
  turns[1] = 'Ravi: Did you pack for the alpine lantern workshop?';
  const { old, current, id } = await compare(t, { ...english, turns });
  const answer = (p) => p.expand.chunk_ids.includes(id(2));
  assert.ok(old.parts.some(answer));
  assert.deepEqual(current.parts.find(answer), old.parts.find(answer));
  assert.ok(current.parts.some((p) => p.expand.chunk_ids.includes(id(0))));
});

test('a match carrying distinct query terms survives the competing dialogue', async (t) => {
  const turns = [...english.turns];
  turns[4] = 'Ravi: Alpine lantern workshop training for Bergen.';
  const query = 'What did Nora pack for the alpine lantern workshop in Bergen?';
  const { old, current, id } = await compare(t, { query, turns });
  const city = (p) => p.expand.chunk_ids.includes(id(4));
  assert.ok(old.parts.some(city));
  assert.deepEqual(current.parts.find(city), old.parts.find(city));
  assert.notDeepEqual(old.parts, current.parts);
});
