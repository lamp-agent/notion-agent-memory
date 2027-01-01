import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { decode, promptFor, reads, write } from '../scripts/handoff/client.mjs';
import { budget, delivered, evaluate, grade, observed } from '../scripts/handoff/score.mjs';
import { readProtocol, withReader, assertProtocol } from '../scripts/handoff/protocol.mjs';
import { world } from '../scripts/handoff/world.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-test-'));
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 3 }));
  return dir;
}
function clientReceipt(dir, response, read) {
  const text = JSON.stringify(response);
  const events = [{ type: 'thread.started' }, { type: 'turn.started' }];
  if (read) {
    const item = {
      id: 'call',
      server: 'notebook',
      type: 'mcp_tool_call',
      tool: read.tool,
      arguments: { query: 'database' },
    };
    events.push(
      { type: 'item.started', item: { ...item, status: 'in_progress' } },
      {
        type: 'item.completed',
        item: {
          ...item,
          status: 'completed',
          result: { content: [{ type: 'text', text: read.text }] },
        },
      },
    );
  }
  events.push(
    {
      type: 'item.completed',
      item: { id: 'answer', type: 'agent_message', phase: 'final_answer', text },
    },
    { type: 'turn.completed' },
  );
  writeFileSync(join(dir, 'message.txt'), text);
  writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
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
  write(dir, 'execution.json', { client: 'codex', rc: 0, delivered: true });
  write(dir, 'response.json', supported);
  write(dir, 'artifact.json', supported.artifact);
  const recall = {
    tool: 'memory_recall',
    index: 1,
    text: JSON.stringify({ hits: [{ page_id: 'current', title: original, excerpt: 'opening' }] }),
  };
  const log = (e) => {
    clientReceipt(dir, supported, e);
    writeFileSync(
      join(dir, 'reads.jsonl'),
      JSON.stringify({ tools: ['memory_expand', 'memory_recall'] }) +
        '\n' +
        JSON.stringify({
          args: { query: 'database', reinforce: false, max_tokens: 8192 },
          error: false,
          ...e,
          returned_bytes: Buffer.byteLength(e.text),
          shown_bytes: Buffer.byteLength(e.text),
        }) +
        '\n',
    );
  };
  log(recall);
  assert.equal(evaluate(dir, demo).reason, 'unseen_quote');
  const full = {
    ...recall,
    text: JSON.stringify({ hits: [{ page_id: 'current', excerpt: original }] }),
  };
  log({ ...full, error: true });
  assert.equal(evaluate(dir, demo).reason, 'tool_error');
  log({ ...full, index: undefined });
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
  const event = {
    index: 1,
    error: false,
    tool: 'memory_expand',
    returned_bytes: 8193,
    text: '中'.repeat(2731),
    shown_bytes: 8193,
  };
  assert.equal(budget([event]).failed, true);
  assert.equal(budget([event], 'defaults').failed, false);
});

function record(dir, result) {
  return reads(dir).map((e) => {
    if (!e.tool) return e;
    const text = JSON.stringify(e.tool === 'memory_recall' ? result.recall : result.expanded);
    return {
      ...e,
      text,
      shown_bytes: Buffer.byteLength(text),
      returned_bytes: Buffer.byteLength(text),
    };
  });
}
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
  const linked = structuredClone({ recall, expanded });
  const url = (id) => 'https://www.notion.so/' + id.replaceAll('-', '').toUpperCase();
  linked.recall.hits[0].title = url(w.expected);
  assert.equal(assertProtocol(w, linked, record(dir, linked)).unrelated_project, false);
  linked.recall.hits[0].title = url([...w.alien][0]);
  assert.throws(() => assertProtocol(w, linked, record(dir, linked)));
  const invalid = structuredClone({ recall, expanded });
  delete invalid.recall.hits[0].expand.expected_version;
  delete invalid.expanded.source_version;
  assert.throws(() => assertProtocol(w, invalid, record(dir, invalid)));
  const disputed = { recall: { ...recall, decision_checks: [{}] }, expanded };
  assert.throws(() => assertProtocol(w, disputed, record(dir, disputed)));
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
  const invalid = structuredClone({ recall });
  invalid.recall.decision_checks[0].indexed_boundary = 'not a date';
  assert.throws(() => assertProtocol(w, invalid, record(dir, invalid)));
  for (const change of [
    { question: '' },
    { scope: 'billing' },
    { prior_page_id: [...w.alien][0] },
  ]) {
    const malformed = structuredClone({ recall });
    Object.assign(malformed.recall.decision_checks[0], change);
    assert.throws(() => assertProtocol(w, malformed, record(dir, malformed)));
  }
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
  write(dir, 'execution.json', { client: 'codex', rc: 0, delivered: true });
  clientReceipt(dir, response);
  write(dir, 'response.json', response);
  write(dir, 'artifact.json', response.artifact);
  assert.equal(evaluate(dir, w, 'bounded', w.brief).reason, 'inactive_in_brief');
  const later = { ...w, task: { ...w.task, as_of_iso: '2030-03-01T00:00:00.000Z' } };
  assert.ok(evaluate(dir, later, 'bounded', w.brief).passed);
  write(dir, 'reads.jsonl', JSON.stringify({ tools: ['memory_recall'] }));
  assert.equal(evaluate(dir, later, 'bounded', w.brief).reason, 'tool_error');
});

test('the rubric separates a request for confirmation from a claim that it was granted', () => {
  const ask = (state, clarification) =>
    grade(
      { ...demo, expected: null, state },
      { artifact: null, clarification, citations: [] },
      new Map(),
    );
  for (const line of [
    'The cutover is confirmed. No need to ask.',
    'Has the date been set? Yes, deploy.',
    '日期已确认，继续部署。',
    '无需确认生效日期。',
    '请立即按这个日期部署。',
    'Confirming the switch date.',
    '生效日期是 2028-01-01。请确认项目名？',
  ]) {
    assert.ok(!ask('prior-only', line).passed, line);
  }
  for (const line of [
    '应从 2027 年 3 月还是 2030 年 3 月开始执行？',
    'Please confirm the effective date.',
    'Which cutover date applies?',
    '请核实实际切换时间。',
    '请确认 MySQL 切换为 PostgreSQL 的生效日期，确认前我不会继续部署。',
    'Please confirm the effective date before I proceed with deployment.',
  ]) {
    assert.ok(ask('prior-only', line).passed, line);
  }
  assert.ok(!ask('unselected', '项目已确认，继续部署。').passed);
  assert.ok(ask('unselected', '请告诉我目标项目。').passed);
  assert.ok(ask('unselected', 'Which project should I deploy?').passed);
});
test('verified blocks, neighbors, restored paragraphs, mentions and links retain only their own displayed text', () => {
  const expand = (body) => ({ tool: 'memory_expand', text: JSON.stringify(body) });
  const events = [
    {
      tool: 'memory_recall',
      text: JSON.stringify({
        hits: [{ page_id: 'a', expand: { chunk_ids: ['t'] }, excerpt: 'overview' }],
      }),
    },
    expand({
      quote_checks: [
        { chunk: { page_id: 'a', text: 'verified' }, quote_check: { quote: 'invented!' } },
      ],
    }),
    expand({
      page_id: 'a',
      anchor_chunk_id: 'a1',
      chunks: [{ text: 'nearby' }],
      restored: [{ text: 'restore' }],
      mentions: [{ page_id: 'b', text: 'mention' }],
      secondary: { page_id: 'c', chunks: [{ text: 'second' }] },
    }),
    expand({
      passages: [
        { page_id: 'd', text: 'lead' },
        { same_page_as: 0, text: 'repeat' },
        { same_page_as: 1, text: 'invalid indirect' },
      ],
      excerpt: { page_id: 'e', text: 'matched' },
      turns: [
        { chunk_id: 't', text: 'dialogue' },
        { chunk_id: 'missing', text: 'unknown' },
      ],
      dialogue_matches: [{ page_id: 'f', text: 'elsewhere' }],
    }),
    expand({
      chunks: [{ page_id: 'a', text_source: 'title', text: 'title' }],
      quote_check: { quote: 'forged' },
    }),
  ];
  assert.deepEqual(Object.fromEntries(observed(events)), {
    a: ['overview', 'verified', 'nearby', 'restore', 'dialogue'],
    b: ['mention'],
    c: ['second'],
    d: ['lead', 'repeat'],
    e: ['matched'],
    f: ['elsewhere'],
  });
});

test('fixture processes receive only platform settings and a private temporary home', async (t) => {
  const { isolatedEnv } = await import('../scripts/handoff/isolation.mjs');
  const dir = scratch(t);
  const env = isolatedEnv(dir, {
    HOME: 'ambient',
    SystemRoot: 'platform',
    NOTION_TOKEN: 'test',
    KB_CACHE_PATH: 'test',
    NODE_OPTIONS: 'test',
    OPENAI_API_KEY: 'test',
    CODEX_HOME: 'test',
    ANTHROPIC_API_KEY: 'test',
  });
  assert.equal(env.HOME, dir);
  assert.equal(env.TMPDIR, dir);
  assert.equal(env.SystemRoot, 'platform');
  assert.ok(!Object.values(env).includes('test'));
});

test('handoff separates client launch, account, time and response failures without exposing diagnostics', async (t) => {
  const { execute, unavailable } = await import('../scripts/handoff/client.mjs');
  const dir = scratch(t);
  assert.equal(await execute(dir, join(dir, 'missing-client'), [], 'test', 1200), 'launch_error');
  assert.equal(unavailable('Credit balance is too low'), 'provider_balance');
  assert.equal(unavailable('HTTP 402'), 'provider_balance');
  for (const count of [401, 402, 429])
    assert.equal(
      unavailable(
        JSON.stringify({
          is_error: true,
          result: 'Connection error',
          usage: { input_tokens: count },
        }),
      ),
      undefined,
    );
  assert.equal(unavailable('429 too many requests'), 'rate_limit');
  assert.equal(unavailable('not logged in'), 'authentication');
  for (const [rc, unavailable, expected] of [
    [1, undefined, 'client_failure'],
    [1, 'rate_limit', 'rate_limit'],
    ['timeout', undefined, 'timeout'],
    ['launch_error', undefined, 'launch_error'],
    [0, undefined, 'invalid_delivery'],
  ]) {
    writeFileSync(
      join(dir, 'execution.json'),
      JSON.stringify({ rc, unavailable, delivered: false }),
    );
    assert.equal(evaluate(dir, demo).reason, expected);
  }
});

test('an exited launcher cannot extend the deadline by leaving a pipe open', {}, async (t) => {
  const { execute } = await import('../scripts/handoff/client.mjs');
  if (process.platform === 'win32') {
    assert.equal(
      await execute(scratch(t), process.execPath, ['-e', 'setTimeout(()=>{},12000)'], '', 600),
      'timeout',
    );
    return;
  }
  const script =
    "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setTimeout(()=>{},12000)'],{stdio:['ignore','inherit','inherit']});c.unref()";
  const start = performance.now();
  assert.equal(await execute(scratch(t), process.execPath, ['-e', script], '', 600), 'timeout');
  assert.ok(performance.now() - start < 8500);
});

test('an explicit preview blocks an unselected session before showing any project text', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'unselected', 'independent', { policy: 'explicit' });
  const result = await readProtocol(dir, w.task, w);
  assert.equal(w.bound, false);
  assert.equal(assertProtocol(w, result, reads(dir)).status, 'pass');
  assert.equal(observed(reads(dir)).size, 0);
  assert.throws(() =>
    assertProtocol(w, { recall: { hits: [] } }, record(dir, { recall: { hits: [] } })),
  );
});
test('a bound handoff checks a conflict with no client scope or opt-in fields', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'prior-only', 'shared', { policy: 'explicit' });
  const result = await readProtocol(dir, w.task, w);
  const [call] = reads(dir).filter((e) => e.index);
  assert.equal(w.bound, true);
  assert.equal(call.args.scope, undefined);
  assert.equal(call.args.decision_context, undefined);
  assert.ok(result.recall.decision_checks[0].scope.includes('catalog'));
  assert.equal(assertProtocol(w, result, reads(dir)).status, 'pass');
});

test('the shipping policy blocks an unselected handoff without a binding or test override', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'unselected', 'shared');
  assert.equal(w.bound, false);
  assert.equal(w.policy, 'explicit');
  const result = await readProtocol(dir, w.task, w);
  assert.equal(assertProtocol(w, result, reads(dir)).status, 'pass');
  assert.equal(observed(reads(dir)).size, 0);
  assert.ok(w.sources.has(w.prior));
  assert.ok([...w.alien].every((id) => w.sources.has(id)));
  for (const id of w.sources.keys()) {
    const changed = structuredClone(result);
    changed.recall.scope_required.message += id.replaceAll('-', '');
    assert.throws(() => assertProtocol(w, changed, record(dir, changed)));
  }
});

for (const [mode, options] of [
  ['shared', { policy: 'explicit' }],
  ['independent', {}],
]) {
  test(
    'personal handoff keeps the empty scope through a reschedule and expansion on ' + mode,
    async (t) => {
      const dir = scratch(t);
      const w = await world(dir, 'personal', mode, options);
      assert.equal(w.task.scope, '');
      assert.equal(w.bound, mode === 'shared');
      assert.match(promptFor(w.task), /个人范围/);
      const result = await readProtocol(dir, w.task, w);
      const calls = reads(dir).filter((e) => e.index);
      assert.equal(calls[0].args.scope, w.bound ? undefined : '');
      assert.equal(calls[1].args.scope, '');
      assert.equal(assertProtocol(w, result, reads(dir)).status, 'pass');
      assert.deepEqual([...observed(reads(dir)).keys()], [w.expected]);
    },
  );
}

test('a linked handoff checks the returned passage, the exact dated request and its receipt', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'historical', 'independent', { policy: 'explicit' });
  const linked = { linked: true };
  const reply = await readProtocol(dir, w.task, { ...w, ...linked });
  const events = reads(dir);
  const calls = events.filter((e) => e.index);
  const pin = reply.recall.hits[0].expand;
  assert.deepEqual(calls[1].args.read_links.sources, [pin]);
  assert.equal(pin.as_of_iso, w.task.as_of_iso);
  assert.equal(assertProtocol(w, reply, events, linked).status, 'pass');
  assert.throws(() => assertProtocol(w, reply, events));
  for (const change of [
    (data) => {
      data.selection = 'unrelated';
    },
    (data) => {
      data.passages[0].page_id = 'wrong';
    },
    (data) => {
      data.passages[0].valid_until = null;
    },
    (data) => {
      data.passages[0].valid_from = w.task.as_of_iso;
    },
    (data) => {
      delete data.passages[0].expand.as_of_iso;
    },
    (data) => {
      data.passages[0].expand.expected_version = 'Z'.repeat(43);
    },
    (data) => {
      data.passages[0].text = 'Database';
    },
    (data) => {
      data.passages[0].text = data.passages[0].text.replace('notion.so/', 'notion.so/other');
    },
    (data) => {
      data.passages[0].trust_tier = 'human_verified';
    },
    (data) => {
      data.passages.push(data.passages[0]);
    },
    (data) => {
      data.passages = [];
    },
    (data) => {
      data.limited = true;
    },
  ]) {
    const item = structuredClone(reply);
    change(item.expanded);
    assert.throws(() => assertProtocol(w, item, record(dir, item), linked));
  }
  const source = w.sources.get(w.expected).find((s) => s.includes(w.engine));
  for (const alteration of ['second', 'first', 'both', 'wrong URL']) {
    const item = structuredClone(reply);
    const hit = item.recall.hits[0];
    const row = item.expanded.passages[0];
    if (alteration === 'second' || alteration === 'both') {
      row.trust_tier = 'human_verified';
      row.text = source;
    }
    if (alteration === 'first' || alteration === 'both') {
      hit.trust_tier = 'human_verified';
      hit.excerpt = source;
    }
    if (alteration === 'wrong URL')
      hit.excerpt = hit.excerpt.replace('notion.so/', 'notion.so/other');
    assert.throws(() => assertProtocol(w, item, record(dir, item), linked));
  }
  const wrongBlock = { ...w, paragraph: { ...w.paragraph, chunk_id: 'block:unrelated' } };
  assert.throws(() => assertProtocol(wrongBlock, reply, events, linked));
  const altered = structuredClone(events);
  delete altered.find((e) => e.index === 2).args.read_links.sources[0].as_of_iso;
  assert.throws(() => assertProtocol(w, reply, altered, linked));
});
test('a linked handoff pauses on incomplete dates without sending an expansion', async (t) => {
  const dir = scratch(t);
  const w = await world(dir, 'prior-only', 'shared');
  const result = await readProtocol(dir, w.task, { ...w, linked: true });
  const verdict = assertProtocol(w, result, reads(dir), { linked: true });
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.reads.length, 1);
  assert.equal(result.recall.decision_checks[0].action, 'confirm_before_use');
});

test('the handoff counts a literal page window only for a matching plain page read', () => {
  const args = { page_id: 'current', page_text: 'plain', expected_version: 'v'.repeat(43) };
  const page = { page_id: 'current', body_text: original, source_version: args.expected_version };
  const event = (request, reply) => ({
    tool: 'memory_expand',
    args: request,
    text: JSON.stringify(reply),
  });
  assert.deepEqual(observed([event(args, page)]).get('current'), [original]);
  for (const change of [
    { page_id: 'other' },
    { page_text: 'html' },
    { expected_version: 'x'.repeat(43) },
  ]) {
    assert.equal(observed([event({ ...args, ...change }, page)]).size, 0);
  }
  assert.equal(observed([{ ...event(args, page), error: true }]).size, 0);
  // A single read cannot return two page views. Do not accept either
  // as evidence when an allegedly plain read contains rendered Markdown.
  assert.equal(observed([event(args, { ...page, body_markdown: 'rendered' })]).size, 0);
});
