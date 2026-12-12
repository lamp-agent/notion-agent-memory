import assert from 'node:assert/strict';
import test from 'node:test';
import { compareField, run } from '../scripts/bench-answers.mjs';

test('answer fields require every value from its own verified source, or explicit abstention', () => {
  const a = { value: 'blue', page: 'deck', block: 0 },
    b = { value: 'teal', page: 'swatch', block: 2 };
  assert.ok(compareField([], []));
  assert.equal(compareField([], null), false);
  assert.ok(compareField([a, b], [b, a]));
  for (const wrong of [
    [a],
    [b, b],
    [a, b, b],
    [a, { ...b, block: 0 }],
    [a, { ...b, error: 'not verified' }],
  ]) {
    assert.equal(compareField([a, b], wrong), false);
  }
});

test('reader packets omit reference labels and reject stale answers or fabricated evidence', async () => {
  const full = await run('expanded');
  const preview = await run('preview');
  assert.notEqual(full.packetSha256, preview.packetSha256);
  for (const p of [full, preview]) {
    assert.equal(p.view.questions.length, 15);
    assert.equal(p.view.questions.flatMap((q) => q.fields).length, 28);
    for (const q of p.view.questions) {
      assert.deepEqual(Object.keys(q).sort(), [
        'as_of_iso',
        'fields',
        'id',
        'question',
        'scope',
        'sources',
      ]);
      assert.ok(q.fields.every((f) => typeof f === 'string'));
      for (const src of q.sources)
        assert.deepEqual(Object.keys(src).sort(), ['ref', 'text', 'trust']);
    }
  }
  const { id, fields, sources } = full.view.questions[0];
  const field = fields.map(() => []);
  const actual = sources.find((s) => s.text.includes('杉木厅'));
  field[0] = [{ ref: actual.ref, value: '杉木厅', quote: '春潮读诗会的朗读席设在杉木厅。' }];
  field[1] = [{ ref: actual.ref, value: '13:25', quote: '13:25' }]; // right value, wrong block
  const input = { packetSha256: full.packetSha256, answers: { [id]: field } };
  await assert.rejects(run('preview', input), /different packet/);
  const { cases, counts } = await run('expanded', input);
  assert.equal(counts.complete, 0);
  assert.equal(counts.correctUnknown, 0);
  assert.equal(counts.correct, 1);
  assert.equal(counts.verified, 1);
  assert.equal(cases[0].checks[0].results[0].check.status, 'found');
  assert.ok(cases[0].checks[1].results[0].error);
});
