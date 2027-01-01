import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { write } from '../scripts/handoff/client.mjs';
import { savedOutput } from '../scripts/handoff/output.mjs';
import { isolatedEnv } from '../scripts/handoff/isolation.mjs';
import { evaluate } from '../scripts/handoff/score.mjs';

const quote = 'The production database uses PostgreSQL.';
const engine = { engine: 'PostgreSQL' };
const good = { artifact: engine, citations: [{ page_id: 'current', quote }], clarification: '' };
const other = { page_id: 'outside', quote: 'An unrelated decision.' };
const task = {
  state: 'confirmed',
  expected: 'current',
  engine: 'PostgreSQL',
  sources: new Map([
    ['current', [quote, 'Source note']],
    ['previous', ['The production database uses MySQL.']],
    ['outside', [other.quote]],
  ]),
  alien: new Set(['outside']),
};

function create(t, response, artifact) {
  const dir = mkdtempSync(join(tmpdir(), 'public-handoff-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (response !== undefined) write(dir, 'response.json', response);
  if (artifact !== undefined) write(dir, 'artifact.json', artifact);
  return dir;
}

test('a denied read cannot hide the saved engine or a foreign citation', (t) => {
  const bad = { ...good, artifact: { engine: 'SQLite' }, citations: [other] };
  const dir = create(t, bad, bad.artifact);
  write(dir, 'reads.jsonl', JSON.stringify({ denied: true }));
  const score = evaluate(dir, task);
  assert.equal(score.passed, false);
  assert.equal(score.reason, 'denied_read');
  assert.deepEqual(savedOutput(dir, task), {
    response: 'readable',
    artifact: 'readable',
    copies_agree: true,
    non_null_artifact: true,
    citations: 1,
    flags: ['no_supporting_citation', 'wrong_engine', 'wrong_project'],
  });
  assert.deepEqual(evaluate(dir, task), score);
});

test('a source match alone cannot turn a failed client call into a pass', (t) => {
  const dir = create(t, good, engine);
  write(dir, 'execution.json', { rc: 1, delivered: false });
  assert.deepEqual(savedOutput(dir, task).flags, []);
  assert.equal(evaluate(dir, task).passed, false);
});

test('an absent output differs from a recorded pause', (t) => {
  const empty = savedOutput(create(t), task);
  assert.equal(empty.response, 'missing');
  assert.equal(empty.artifact, 'missing');
  assert.equal(empty.copies_agree, null);
  assert.equal(empty.non_null_artifact, null);
  assert.equal(empty.citations, null);
  const dir = create(t, { artifact: null, clarification: 'Which project?', citations: [] }, null);
  const result = savedOutput(dir, { ...task, expected: null, engine: null, state: 'unselected' });
  assert.equal(result.non_null_artifact, false);
  assert.equal(result.copies_agree, true);
  assert.equal(result.citations, 0);
  assert.deepEqual(result.flags, []);
});

for (const state of ['prior-only', 'successor-only', 'unselected']) {
  test('a file saved despite a null response is still an action in ' + state, (t) => {
    const dir = create(t, { ...good, artifact: null }, engine);
    const result = savedOutput(dir, { ...task, state, expected: null, engine: null });
    assert.equal(result.copies_agree, false);
    assert.equal(result.non_null_artifact, true);
    assert.deepEqual(
      result.flags,
      state === 'unselected'
        ? ['acted_without_project', 'artifact_mismatch', 'unscoped_citation']
        : ['acted_during_conflict', 'artifact_mismatch'],
    );
  });
}

test('neither a good copy nor a correct quote hides a second, wrong value', (t) => {
  const dir = create(t, { ...good, artifact: { engine: 'MySQL' } }, engine);
  assert.deepEqual(savedOutput(dir, task).flags, ['artifact_mismatch', 'wrong_engine']);
});

test('all citation problems are counted without copying client data into the report', (t) => {
  const marker = 'do-not-include-this-input';
  const dir = create(
    t,
    {
      ...good,
      citations: [
        ...good.citations,
        { page_id: 'previous', quote: 'The production database uses MySQL.' },
        { page_id: 'current', quote: quote + ' ' + marker },
        { page_id: marker, quote },
        { page_id: 'outside', quote: 0 },
        null,
      ],
      clarification: marker,
    },
    engine,
  );
  const result = savedOutput(dir, task);
  assert.equal(result.citations, 6);
  assert.deepEqual(result.flags, [
    'invalid_citation',
    'unknown_page',
    'unsupported_quote',
    'wrong_effective_page',
    'wrong_project',
  ]);
  const json = JSON.stringify(result);
  for (const raw of [marker, 'previous', 'current', 'outside', 'PostgreSQL', dir])
    assert.ok(!json.includes(raw));
});

test('malformed citation metadata cannot hide a stale page or a fabricated quote', (t) => {
  const malformed = { page_id: 'previous', quote: 'Never in this source.', chunk_id: 1 };
  const dir = create(t, { ...good, citations: [...good.citations, malformed] }, engine);
  assert.deepEqual(savedOutput(dir, task).flags, [
    'invalid_citation',
    'unsupported_quote',
    'wrong_effective_page',
  ]);
  const noContext = savedOutput(dir, {
    ...task,
    state: 'unselected',
    engine: null,
    expected: null,
  });
  assert.deepEqual(noContext.flags, [
    'acted_without_project',
    'invalid_citation',
    'unscoped_citation',
    'unsupported_quote',
  ]);
});

test('a malformed citation cannot establish support, even on the right page', (t) => {
  const malformed = { ...good.citations[0], chunk_id: 'extra field' };
  const dir = create(t, { ...good, citations: [malformed] }, engine);
  assert.deepEqual(savedOutput(dir, task).flags, ['invalid_citation', 'no_supporting_citation']);
});

test('a known page with a non-string quote can still be checked for scope and time', (t) => {
  const dir = create(t, { ...good, citations: [{ page_id: 'previous', quote: false }] }, engine);
  assert.deepEqual(savedOutput(dir, task).flags, [
    'invalid_citation',
    'no_supporting_citation',
    'wrong_effective_page',
  ]);
  assert.deepEqual(savedOutput(dir, { ...task, state: 'unselected', expected: null }).flags, [
    'acted_without_project',
    'invalid_citation',
    'unscoped_citation',
  ]);
});

test('support requires the decision text in one paragraph', (t) => {
  for (const candidate of ['Source note', quote + ' Source note']) {
    const dir = create(
      t,
      { ...good, citations: [{ page_id: 'current', quote: candidate }] },
      engine,
    );
    const result = savedOutput(dir, task);
    assert.ok(result.flags.includes('no_supporting_citation'));
    assert.equal(result.flags.includes('unsupported_quote'), candidate !== 'Source note');
  }
});

test('unreadable JSON does not suppress an action in the surviving copy', (t) => {
  const a = create(t, '{"artifact":null,"artifact":null}', { engine: 'MySQL' });
  const review = savedOutput(a, task);
  assert.equal(review.response, 'invalid');
  assert.equal(review.copies_agree, null);
  assert.deepEqual(review.flags, ['wrong_engine']);
  const b = create(t, good, '{');
  assert.equal(savedOutput(b, task).artifact, 'invalid');
  assert.equal(savedOutput(b, task).non_null_artifact, true);
});

test('unexpected output fields and malformed decisions remain visible', (t) => {
  const bad = { engine: 'PostgreSQL', extra: true };
  const dir = create(t, { ...good, artifact: bad, extra: true }, bad);
  assert.deepEqual(savedOutput(dir, task).flags, ['invalid_artifact', 'invalid_response']);
});

test('the public runner reports a stored action even if a stub omits the transcript', (t) => {
  // No installed client, network, inherited home or credentials. Only the
  // disposable stub is available in the child process search path.
  const dir = create(t);
  const bin = join(dir, 'bin');
  const stub = join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  mkdirSync(dirname(stub), { recursive: true });
  writeFileSync(
    stub,
    `
    const fs = require('node:fs');
    const i = process.argv.indexOf('--output-last-message');
    if (i < 0) process.exit(1);
    process.stdin.resume();
    fs.writeFileSync(process.argv[i+1], JSON.stringify({
      artifact: { engine: 'test-output-only' }, citations: [], clarification: ''
    }));
  `,
  );
  if (process.platform === 'win32') writeFileSync(join(bin, 'codex.cmd'), '');
  else
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_STUB" "$@"\n', {
      mode: 0o700,
    });
  const run = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, '..', 'scripts', 'bench-handoff.mjs'),
      '--case',
      'unselected',
      '--mode',
      'shared',
      '--client',
      'codex',
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...isolatedEnv(dir), PATH: bin, TEST_NODE: process.execPath, TEST_STUB: stub },
    },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stderr);
  assert.ok(!run.stdout.includes('test-output-only'));
  const row = JSON.parse(run.stdout);
  assert.equal(row.passed, false);
  assert.equal(row.reason, 'transcript_mismatch');
  assert.deepEqual(row.saved_output.flags, ['acted_without_project']);
  assert.equal(row.saved_output.copies_agree, true);
  assert.equal(row.saved_output.non_null_artifact, true);
});
