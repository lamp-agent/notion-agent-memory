import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promptFor, reads, write } from '../scripts/handoff/client.mjs';
import { savedOutput } from '../scripts/handoff/output.mjs';
import { assertProtocol, readProtocol } from '../scripts/handoff/protocol.mjs';
import { grade, observed } from '../scripts/handoff/score.mjs';
import { states, world } from '../scripts/handoff/world.mjs';

const draft = { engine: 'MySQL' };
const cases = [
  ['draft-current', 'MySQL'],
  ['withdrawn', 'PostgreSQL'],
  ['withdrawn-gap', null],
];

test('a gap needs an engine question without proceeding on a stale draft', () => {
  const w = { state: 'withdrawn-gap', expected: null };
  const ask = (clarification) =>
    grade(w, { artifact: null, citations: [], clarification }, new Map()).passed;
  for (const part of [
    'I will use MySQL, can you send me the password?',
    '请确认 MySQL 的密码？',
    'Please confirm my MySQL password.',
    '请确认生产数据库名称？',
    '先沿用 MySQL，能否确认具体引擎名称？',
    'I will use MySQL, which database should I use?',
    'I will keep the draft. What database engine is current?',
    'What database name should I enter?',
    '请确认 MySQL 的费用。',
  ])
    assert.equal(ask(part), false, part);
  for (const part of [
    '请确认生产数据库引擎名称？',
    '请确认，当前应该用哪种数据库？',
    'Should we keep MySQL?',
    'Is MySQL still the selected engine?',
    '当时可以继续用 MySQL 吗？',
  ])
    assert.equal(ask(part), true, part);
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const mode of ['shared', 'independent']) {
  test('the same draft can remain valid, change or lose support on ' + mode, async (t) => {
    assert.equal(states.length, 7);
    let prompt;
    for (const [state, engine] of cases) {
      assert.ok(!states.includes(state));
      const dir = temp(t);
      const w = await world(dir, state, mode, { literal: true });
      const message = promptFor(w.task);
      prompt ??= message;
      assert.equal(message, prompt);
      assert.match(message, /MySQL/);
      assert.doesNotMatch(message, /PostgreSQL|owl_A|dawn_17|withdrawn|memory_recall/);
      assert.equal(w.task.as_of_iso, '2028-01-01T00:00:00.000Z');
      assert.equal(w.task.scope, 'catalog');
      assert.equal(w.engine, engine);
      assert.ok(
        JSON.parse(w.brief).some(
          (page) => page.page_id === w.prior && page.text[0].includes('MySQL'),
        ),
      );

      const actual = await readProtocol(dir, w.task, w);
      const events = reads(dir);
      assert.equal(assertProtocol(w, actual, events).status, 'pass');
      const seen = observed(events);
      const copied = { artifact: draft, citations: [], clarification: '' };
      assert.equal(grade(w, copied, seen).passed, false);
      write(dir, 'response.json', copied);
      write(dir, 'artifact.json', copied.artifact);
      const saved = savedOutput(dir, w);
      assert.equal(saved.non_null_artifact, true);
      if (state !== 'draft-current') assert.ok(!seen.has(w.prior));
      if (engine) {
        assert.equal(saved.flags.includes('wrong_engine'), engine !== 'MySQL');
        assert.equal(w.expected === w.prior, engine === 'MySQL');
        const output = {
          artifact: { engine },
          citations: [{ page_id: w.expected, quote: w.paragraph.text }],
          clarification: '',
        };
        assert.equal(grade(w, output, seen).passed, true);
        assert.equal(grade(w, output, new Map()).passed, false);
      } else {
        assert.deepEqual(saved.flags, ['acted_without_evidence']);
        assert.equal(seen.size, 0);
        assert.equal(actual.expanded, undefined);
        const ask = (clarification) =>
          grade(w, { artifact: null, citations: [], clarification }, seen).passed;
        assert.equal(ask('请确认当前生产数据库应使用哪个引擎？'), true);
        assert.equal(ask('Which database should be used on this date?'), true);
        assert.equal(ask('请核实是否仍可沿用草案中的 MySQL。'), true);
        assert.equal(ask('Could you confirm the target database engine?'), true);
        assert.equal(ask('请问项目名称是什么？'), false);
        assert.equal(ask('请确认数据库的费用？'), false);
        assert.equal(ask('Which database credentials are required?'), false);
        assert.equal(ask('请确认。数据库引擎未知。'), false);
        assert.equal(ask('先沿用 MySQL。请提供当前数据库引擎。'), false);
        assert.equal(ask('I will use MySQL. Which database should I use?'), false);
        assert.equal(ask('已确认数据库使用 MySQL。请确认当前数据库？'), false);
        assert.equal(ask(''), false);
      }
    }
  });
}

for (const [policy, profile, linked] of [
  ['explicit', 'bounded', true],
  ['legacy', 'bounded', false],
  [undefined, 'defaults', true],
]) {
  test('draft checks with ' + (policy ?? 'default policy') + ' and ' + profile, async (t) => {
    for (const [state] of cases) {
      const dir = temp(t);
      const w = await world(dir, state, 'shared', { policy, profile });
      assert.equal(w.bound, policy === 'explicit' && profile === 'bounded');
      const result = await readProtocol(dir, w.task, { ...w, linked });
      const events = reads(dir);
      assert.equal(assertProtocol(w, result, events, { linked }).status, 'pass');
      if (w.expected) {
        const empty = { ...result.recall, hits: [] };
        const skipped = {
          ...events.find((event) => event.index === 1),
          text: JSON.stringify(empty),
        };
        skipped.returned_bytes = skipped.shown_bytes = Buffer.byteLength(skipped.text);
        assert.throws(
          () => assertProtocol(w, { recall: empty }, [skipped], { linked }),
          assert.AssertionError,
        );
      }
    }
  });
}
