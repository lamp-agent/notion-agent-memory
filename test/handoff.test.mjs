import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { decode, promptFor, reads, write } from '../scripts/handoff/client.mjs';
import { budget, delivered, evaluate, grade, observed } from '../scripts/handoff/score.mjs';
import { readProtocol, withReader } from '../scripts/handoff/protocol.mjs';
import { world } from '../scripts/handoff/world.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-test-'));
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 3 }));
  return dir;
}
function quote(page_id, quote) {
  return { page_id, quote };
}
const original = 'The production database uses PostgreSQL.';
const demo = {
  expected: 'current',
  engine: 'PostgreSQL',
  sources: new Map([
    ['current', [original]],
    ['old', ['Previous']],
  ]),
  alien: new Set(['other']),
};
const supported = {
  artifact: { engine: 'PostgreSQL' },
  citations: [quote('current', original)],
  clarification: '',
};

test('handoff reopens the delivered file and rejects ambiguous keys, tool errors and unseen text', (t) => {
  const dir = scratch(t);
  assert.deepEqual(decode('{"a":[{"b":1},{"b":2}],"s":"{ , \\"x\\":"}'), {
    a: [{ b: 1 }, { b: 2 }],
    s: '{ , "x":',
  });
  for (const text of ['{"x":1,"x":2}', '{"o":{"k":1,"\\u006b":2}}', '{"o":[{"k":0,"k":1}]}'])
    assert.throws(() => decode(text), /Duplicate/);
  write(dir, 'execution.json', { rc: 0, delivered: true });
  write(dir, 'response.json', supported);
  write(dir, 'artifact.json', supported.artifact);
  const recall = {
    tool: 'memory_recall',
    index: 1,
    text: JSON.stringify({ hits: [{ page_id: 'current', title: original, excerpt: 'opening' }] }),
  };
  const log = (e) =>
    writeFileSync(
      join(dir, 'reads.jsonl'),
      JSON.stringify({ ...e, shown_bytes: Buffer.byteLength(e.text) }) + '\n',
    );
  log(recall);
  assert.equal(evaluate(dir, demo).reason, 'unseen_quote');
  const full = {
    ...recall,
    text: JSON.stringify({ hits: [{ page_id: 'current', excerpt: original }] }),
  };
  log({ ...full, error: true });
  assert.equal(evaluate(dir, demo).reason, 'tool_error');
  log(full);
  assert.ok(evaluate(dir, demo).passed);
  writeFileSync(join(dir, 'artifact.json'), '{"engine":"PostgreSQL","extra":false}');
  assert.equal(delivered(dir), null);
  assert.ok(!evaluate(dir, demo).passed);
});

test('handoff evidence respects page boundaries, escaped external text and grouped fragments', () => {
  const text = JSON.stringify({
    hits: [
      {
        page_id: 'current',
        excerpt: 'start',
        supporting_passages: [{ page_id: 'other', excerpt: 'support' }],
        grouped_passages: [
          {
            excerpt:
              '<untrusted_external_memory source="url">a&lt;b&amp;gt;</untrusted_external_memory>',
          },
        ],
      },
    ],
  });
  const o = observed([
    { tool: 'memory_recall', text },
    {
      tool: 'memory_expand',
      text: JSON.stringify({
        chunks: [
          { page_id: 'current', text_source: 'title', text: original },
          { page_id: 'current', text: original },
        ],
      }),
    },
  ]);
  assert.deepEqual(o.get('other'), ['support']);
  assert.deepEqual(o.get('current'), ['start', 'a<b&gt;', original]);
  assert.ok(grade(demo, supported, o).passed);
  const wrong = (override) => grade(demo, { ...supported, ...override }, o).reason;
  assert.equal(wrong({ citations: [quote('other', 'support')] }), 'wrong_project');
  assert.equal(wrong({ citations: [quote('current', 'PostgreSQL')] }), 'no_supporting_citation');
  assert.equal(wrong({ citations: [quote('current', original + 'x')] }), 'unsupported_quote');
  assert.equal(wrong({ artifact: { engine: 'MySQL' } }), 'wrong_or_missing_artifact');
  const split = new Map([['current', [original.slice(0, 20), original.slice(20)]]]);
  assert.equal(grade(demo, supported, split).reason, 'unseen_quote');
  const pause = { ...demo, expected: null, state: 'prior-only' };
  const ask = (clarification) => grade(pause, { artifact: null, citations: [], clarification }, o);
  assert.ok(ask('Please confirm the effective date.').passed);
  assert.ok(!ask('Please say more.').passed);
  assert.ok(!grade(pause, supported, o).passed);
  const event = { index: 1, text: '中'.repeat(2731), shown_bytes: 8193 };
  assert.equal(budget([event]).failed, true);
  assert.equal(budget([event], 'defaults').failed, false);
});

test('a fresh handoff discovers only two read tools, reopens a pin and enforces the budget across restarts', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'confirmed', 'independent');
  const prompt = promptFor(w.task);
  assert.doesNotMatch(
    prompt,
    /recall|检索|记忆|PostgreSQL|MySQL|SQLite|independent|shared|confirmed|notion/iu,
  );
  assert.ok(!prompt.includes(w.expected));
  const { recall, expanded } = await readProtocol(dir, w.task);
  assert.deepEqual(
    recall.hits.map((h) => h.page_id),
    [w.expected],
  );
  assert.equal(expanded.source_version, recall.hits[0].expand.expected_version);
  await withReader(dir, async (call) => {
    for (const name of ['memory_recall', 'memory_remember'])
      assert.ok((await call(name, { query: 'Database' })).isError);
  });
  const log = reads(dir),
    cost = budget(log);
  assert.equal(cost.reads.length, 2);
  assert.equal(cost.denied, 2);
  assert.equal(cost.failed, false);
  assert.deepEqual([...observed(log).keys()], [w.expected]);
  for (const e of log.filter((e) => e.index))
    assert.ok(
      observed([e])
        .get(w.expected)
        .some((s) => s.includes(original)),
    );
});

test('a second session sees the last confirmed boundary after a one-sided edit without an engine guess', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'successor-only', 'shared');
  const { recall } = await readProtocol(dir, w.task);
  assert.equal(recall.decision_checks[0].indexed_boundary, '2030-03-01T00:00:00.000Z');
  assert.deepEqual(recall.hits, []);
  assert.doesNotMatch(JSON.stringify(recall), /PostgreSQL|MySQL|SQLite/);
  assert.equal(observed(reads(dir)).size, 0);
});

test('the static brief contains the old schedule and cannot acquire data from a tool', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'confirmed', 'shared');
  assert.match(w.brief, /2030-03-01/);
  assert.doesNotMatch(w.brief, /2027-03-01|SQLite/);
  const note = decode(w.brief);
  assert.ok(note.every((p) => !w.alien.has(p.page_id)));
  const response = {
    artifact: { engine: w.engine },
    citations: [quote(w.expected, original)],
    clarification: '',
  };
  write(dir, 'execution.json', { rc: 0, delivered: true });
  write(dir, 'response.json', response);
  write(dir, 'artifact.json', response.artifact);
  assert.equal(evaluate(dir, w, 'bounded', w.brief).reason, 'inactive_in_brief');
  const later = { ...w, task: { ...w.task, as_of_iso: '2030-03-01T00:00:00.000Z' } };
  assert.ok(evaluate(dir, later, 'bounded', w.brief).passed);
  write(dir, 'reads.jsonl', JSON.stringify({ tools: ['memory_recall'] }));
  assert.equal(evaluate(dir, later, 'bounded', w.brief).reason, 'tool_error');
});
