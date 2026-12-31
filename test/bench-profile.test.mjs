import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { benchmarkProfile, checkDecision, direct } from '../scripts/benchmark-profile.mjs';
import { buildStore, options, sha } from '../scripts/evidence-utils.mjs';
import { scoringCopy, verifyPins } from '../scripts/bench-groups.mjs';
import { compareAuto } from '../scripts/bench-auto.mjs';
import { pinnedQuestions } from '../scripts/bench-recall.mjs';

test('stream only verified questions, retaining separators and text across buffer boundaries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.json');
  const rows = [
    { id: 1, content: '🙂'.repeat(75642) + '\u2028braces \n    }\u2029' },
    { id: 2, body: [{ text: '第二条' }, { text: 'third' }] },
  ];
  const text = JSON.stringify(rows, null, 4);
  writeFileSync(path, text);
  await assert.rejects(pinnedQuestions(path, sha('different')).next(), /pinned/);
  assert.deepEqual(await Array.fromAsync(pinnedQuestions(path, sha(text))), rows);
});

test('the benchmark audits each distinct personal selector and its own decision against expansion', async (t) => {
  const { engine, close } = buildStore([
    ['Orchid delivery.'],
    ['Orchid approval.'],
    ['Orchid reminder.'],
  ]);
  t.after(close);
  const profile = await benchmarkProfile('--personal');
  const legacy = await benchmarkProfile('--personal-legacy');
  assert.deepEqual(legacy.filters, { scope: '' });
  assert.deepEqual(profile.filters, { scope: '', decision_context: true });
  const reply = await engine.recall({
    ...options,
    query: 'Orchid',
    pin_sources: 'grouped',
    follow_clues: true,
    ...profile.filters,
  });
  const wire = JSON.stringify(reply);
  const copy = scoringCopy(wire, profile.filters);
  for (const other of [direct, legacy]) assert.throws(() => scoringCopy(wire, other.filters));
  assert.equal(copy.hits.length, 3);
  assert.equal((await verifyPins(engine, copy, profile)).length, 3);
  const { hits } = copy;
  assert.equal(hits[1].same_decision_as, 0);
  const opened = JSON.parse((await profile.reader(engine).expand(hits[1].expand)).content[0].text);
  checkDecision(hits, 1, opened);
  for (const ref of [1, 2, -1, 0.1, '0', null, undefined]) {
    const changed = structuredClone(hits);
    changed[1].same_decision_as = ref;
    assert.throws(() => checkDecision(changed, 1, opened));
  }
  const wrongTime = structuredClone(opened);
  wrongTime.decisions[0].as_of_iso = '2031-02-03T00:00:00.000Z';
  assert.throws(() => checkDecision(hits, 1, wrongTime));
  const changed = structuredClone(hits);
  changed[0].decision.valid_from = '2035-03-04T00:00:00Z';
  assert.throws(() => checkDecision(changed, 1, opened));
  assert.throws(() => checkDecision(hits, 2, opened));
  const noScope = { ...hits[1].expand };
  delete noScope.scope;
  assert.throws(() => profile.reader(engine).expand(noScope), /selection/);
  assert.equal(JSON.stringify(copy), wire);
});

test('measure the same grouped and linked read under both personal profiles', async () => {
  const fixture = {
    conversation: {},
    qa: [{ question: 'Orchid garden', category: 1, evidence: ['a', 'b'] }],
  };
  for (const [index, id] of ['a', 'b'].entries()) {
    fixture.conversation['session_' + (index + 1)] = [
      { dia_id: id, speaker: 'Reviewer', text: 'Orchid garden quote ' + index },
      { dia_id: id + '-2', speaker: 'Gardener', text: 'Next Wednesday.' },
    ];
  }
  for (const flag of ['--personal-legacy', '--personal']) {
    const profile = await benchmarkProfile(flag);
    const report = await compareAuto('locomo', [fixture], true, profile);
    assert.equal(report.options.scope, '');
    assert.equal(report.options.decision_context, profile.filters.decision_context);
    const { results, summary } = report.locomo;
    assert.equal(summary.scored, 1);
    assert.equal(summary.linked.fullAll, 1);
    assert.ok(results[0].first.responseBytes <= 8192);
    assert.ok(results[0].linked.responseBytes <= 3072);
    assert.doesNotMatch(JSON.stringify(report), /Orchid|garden|Wednesday/u);
  }
});

test('both personal transcript profiles traverse the MCP prompt, keeping window and pin audits', async () => {
  const { observeTranscripts } = await import('../scripts/transcript-observer.mjs');
  const pages = [
    ['A: The orchid garden is above the station.\nB: The white greenhouse.'],
    ['C: Orchid garden is open on Thursday.'],
  ];
  const queries = ['When did the Orchid garden open?'];
  for (const flag of ['--personal-legacy', '--personal']) {
    const profile = await benchmarkProfile(flag);
    for (const mode of ['linked', 'dialogue_search']) {
      const [result] = await observeTranscripts(pages, queries, mode, profile);
      assert.ok(result.initial.bytes > 0 && result.initial.bytes <= 8192);
      assert.equal(result.first.length, 2);
      assert.doesNotMatch(JSON.stringify(result), /Orchid|greenhouse|Thursday/);
    }
  }
});
