import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { planLinks, planRead } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { checkSources, compareAuto, linkedPage } from '../scripts/bench-auto.mjs';
import { options, sha } from '../scripts/evidence-utils.mjs';

const question = 'Cobalt paper';
const page = ['Cobalt paper is here.', 'Delivery day.', 'Tomorrow.', 'Fifth', 'Sixth'];
const second = page.map((text) => text + ' Fine!');
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const hash = (value) => sha(JSON.stringify(value));

function fixture(pages = [page, second]) {
  const conversation = {};
  const evidence = [];
  for (const [s, texts] of pages.entries()) {
    conversation['session_' + (s + 1)] = texts.map((text, turn) => {
      const dia_id = 'private-' + s + '-' + turn;
      evidence.push(dia_id);
      return { dia_id, text, speaker: 'Keeper' };
    });
  }
  return { conversation, qa: [{ question, category: 1, evidence, answer: 'private answer' }] };
}

test('one real grouped recall feeds both reads, with the full UTF-8 service costs and audited pins', async (t) => {
  const recall = t.mock.method(MemoryRanking.prototype, 'recall');
  const expand = t.mock.method(MemoryExpansion.prototype, 'expand');
  const world = fixture();
  world.conversation.session_2[3].text += '🛶';
  const report = await compareAuto('locomo', [world]);
  const {
    results: [row],
    summary,
  } = report.locomo;
  assert.doesNotMatch(JSON.stringify(report), /Cobalt|Keeper|private|Delivery|Fine!|🛶/u);
  assert.equal(recall.mock.callCount(), 1);
  const [initial] = recall.mock.calls;
  const request = { query: question, ...options, pin_sources: 'grouped', follow_clues: true };
  assert.deepEqual(initial.arguments, [request]);
  const reply = await initial.result;
  const plan = planRead(question, JSON.parse(JSON.stringify(reply)));
  const { secondary, ...lead } = plan.read_around;
  assert.ok(secondary);
  const [primary, auto, ...audits] = expand.mock.calls;
  assert.deepEqual(primary.arguments, [{ read_around: lead }]);
  assert.deepEqual(auto.arguments, [plan]);
  for (const [call, measure, budget] of [
    [initial, row.first, 8192],
    [primary, row.primary, 3072],
    [auto, row.auto, 3072],
  ]) {
    assert.equal(measure.requestBytes, bytes(call.arguments[0]));
    assert.equal(measure.responseBytes, bytes(await call.result));
    assert.equal(measure.requestSha256, hash(call.arguments[0]));
    assert.equal(measure.responseSha256, hash(await call.result));
    assert.ok(measure.responseBytes <= budget);
  }
  const body = JSON.parse((await auto.result).content[0].text);
  assert.deepEqual(
    audits.map((call) => call.arguments[0]),
    [...reply.hits, ...body.chunks, ...body.secondary.chunks].map((item) => item.expand),
  );
  assert.deepEqual([row.first.fullTurns, row.primary.fullTurns, row.auto.fullTurns], [4, 8, 10]);
  assert.deepEqual(row.positions.secondary, [
    [1, 3],
    [1, 4],
  ]);
  assert.deepEqual(summary.delta.secondary, { fullTurns: 2, fullAll: 1, allTurnsFull: 1 });
  assert.deepEqual(summary.secondary, {
    requested: 1,
    returned: 1,
    chunks: 2,
    limited: 0,
    newlyLimited: 0,
  });
});

test('changing answer labels changes only scoring, and a secondary request may have no space left', async () => {
  const world = fixture();
  world.conversation.session_2[3].text += '岸'.repeat(800);
  world.qa.push({ question, category: 2, evidence: ['private-0-4'], answer: 'other' });
  const {
    locomo: {
      results: [a, b],
      summary,
      groups,
    },
  } = await compareAuto('locomo', [world]);
  for (const arm of ['first', 'primary', 'auto']) {
    assert.equal(a[arm].requestSha256, b[arm].requestSha256);
    assert.equal(a[arm].responseSha256, b[arm].responseSha256);
  }
  assert.equal(a.auto.fullAll, false);
  assert.equal(b.auto.fullAll, true);
  assert.equal(a.primary.limited, false);
  assert.equal(a.auto.limited, true);
  assert.deepEqual(summary.secondary, {
    requested: 2,
    returned: 0,
    chunks: 0,
    limited: 2,
    newlyLimited: 2,
  });
  assert.deepEqual(groups[0].delta, summary.delta);
  assert.equal(summary.delta.primary.fullAll, 1);
  assert.equal(summary.delta.secondary.fullTurns, 0);
});

test('restoration, no plan and refused reads have separate evidence and accounting', async () => {
  const worlds = [
    fixture([[question, question + ' long'.repeat(150)]]),
    fixture([['No overlap.']]),
    fixture([[question + ' long'.repeat(2000)]]),
  ];
  const {
    locomo: {
      results: [restored, empty, refused],
      summary,
    },
  } = await compareAuto('locomo', worlds);
  assert.deepEqual(restored.positions.partial, [[0, 1]]);
  assert.deepEqual(restored.positions.restored, [[0, 1]]);
  assert.equal(restored.delta.primary.fullTurns, 1);
  assert.equal(empty.auto.requestBytes, 0);
  assert.equal(empty.auto.unavailable, false);
  assert.ok(refused.auto.requestBytes > 0);
  assert.equal(refused.auto.responseBytes, 0);
  assert.equal(refused.auto.unavailable, true);
  assert.equal(refused.auto.fullTurns, 0);
  assert.deepEqual(summary.primary, summary.auto);
  assert.equal(summary.auto.requested, 2);
  assert.equal(summary.auto.returned, 1);
  assert.equal(summary.auto.unavailable, 1);
});

test('a traced mention can revisit a full preview without scoring it twice', async () => {
  const world = fixture([page, ...Array.from({ length: 12 }, (_, i) => ['Cobalt topic ' + i])]);
  const {
    locomo: {
      results: [row],
    },
  } = await compareAuto('locomo', [world]);
  const { full, chunks, mentions } = row.positions;
  assert.ok(mentions.length);
  assert.equal(row.auto.fullTurns, new Set([...full, ...chunks, ...mentions].map(String)).size);
  assert.ok(row.auto.fullTurns < full.length + chunks.length + mentions.length);
});

test('MobileMem preserves cutoffs, earlier sessions and both definitions of complete evidence', async () => {
  const message = (n, content) => ({
    id: 'private' + n,
    name: 'Keeper',
    role: 'user',
    content,
    timestamp: '2025-01-01 12:00:0' + n,
  });
  const a = message(1, 'Cobalt paper arrived.'),
    b = message(2, 'Tomorrow.'),
    c = message(3, 'Cobalt paper elsewhere.'),
    d = message(4, 'Later.');
  const item = { question, effective_timestamp: c.timestamp, source_evidences: [a, b, c] };
  const world = {
    sessions: [{ messages: [a, b] }, { messages: [c, d] }],
    question_type_toolbook: { question_types: [{ qa_pairs: [item] }] },
  };
  const { temporal, retrospective } = await compareAuto('mobilemem', [world], true);
  assert.equal(
    temporal.summary.linked.earlier.fullTurns,
    temporal.results[0].linked.earlier.fullTurns,
  );
  assert.equal(
    temporal.summary.delta.linkedVsAuto.earlier.fullTurns,
    temporal.summary.linked.earlier.fullTurns - temporal.summary.auto.earlier.fullTurns,
  );
  assert.equal(retrospective.summary.linked.earlier, undefined);
  const [prefix] = temporal.results;
  const [history] = retrospective.results;
  assert.equal(prefix.turns, 3);
  assert.equal(history.turns, 4);
  assert.notEqual(prefix.sourceSha256, history.sourceSha256);
  assert.deepEqual(prefix.earlier, [
    [0, 0],
    [0, 1],
  ]);
  assert.equal(prefix.first.fullAll, true);
  assert.equal(prefix.first.allTurnsFull, false);
  assert.equal(temporal.summary.first.earlier.fullTurns, 1);
  assert.equal(history.earlier, undefined);
});

test('invalid primary preservation, altered evidence, stale pins and oversize results fail closed', async (t) => {
  const expand = MemoryExpansion.prototype.expand;
  let change;
  t.mock.method(MemoryExpansion.prototype, 'expand', async function (request) {
    const result = await expand.call(this, request);
    if (request.read_around?.secondary) {
      const body = JSON.parse(result.content[0].text);
      change(body);
      result.content[0].text = JSON.stringify(body);
    }
    return result;
  });
  const run = () => compareAuto('locomo', [fixture()]);
  change = (body) => body.chunks.pop();
  await assert.rejects(run, /Primary response changed/);
  change = (body) => {
    body.secondary.chunks[0].text += 'x';
  };
  await assert.rejects(run, /Supplement text changed/);
  change = (body) => {
    body.secondary.chunks[0].expand.expected_version = 'x'.repeat(43);
  };
  await assert.rejects(run, /changed since citation/);
  change = (body) => {
    body.secondary.chunks[0].text += '岸'.repeat(100);
  };
  await assert.rejects(run, /Read exceeds budget/);
});

test('linked runs once on the same recall, preserves the original arms and reopens every returned pin', async (t) => {
  const world = fixture([[question, question + ' long'.repeat(150), 'Delivery 🛶']]);
  const before = await compareAuto('locomo', [world]);
  const recall = t.mock.method(MemoryRanking.prototype, 'recall');
  const expand = t.mock.method(MemoryExpansion.prototype, 'expand');
  const after = await compareAuto('locomo', [world], true);
  assert.equal(recall.mock.callCount(), 1);
  const initial = await recall.mock.calls[0].result;
  const calls = expand.mock.calls.filter((call) => call.arguments[0].read_links);
  assert.equal(calls.length, 1);
  const [call] = calls;
  const plan = planLinks(question, JSON.parse(JSON.stringify(initial)));
  assert.equal(plan.read_links.share_page_metadata, true);
  assert.deepEqual(call.arguments, [plan]);
  const response = await call.result;
  const body = JSON.parse(response.content[0].text);
  assert.equal(body.passages[1].same_page_as, 0);
  const {
    summary,
    results: [row],
  } = after.locomo;
  assert.deepEqual(row.positions.linked, [
    [0, 1],
    [0, 2],
  ]);
  assert.equal(row.linked.fullTurns, 3);
  assert.equal(row.linked.requestBytes, bytes(plan));
  assert.equal(row.linked.responseBytes, bytes(response));
  assert.equal(row.linked.requestSha256, hash(plan));
  assert.equal(row.linked.responseSha256, hash(response));
  assert.equal(summary.linked.limited, Number(body.limited));
  assert.deepEqual(summary.delta.linked, { fullTurns: 2, fullAll: 1, allTurnsFull: 1 });
  assert.deepEqual(
    expand.mock.calls.slice(-body.passages.length).map((c) => c.arguments[0]),
    body.passages.map((p) => p.expand),
  );
  assert.doesNotMatch(JSON.stringify(after), /Cobalt|Keeper|private|long|Delivery|🛶/u);
  // Removing just the optional arm recovers the entire legacy report.
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(after, (k, v) => (['linked', 'linkedVsAuto'].includes(k) ? undefined : v)),
    ),
    before,
  );
});

test('linked page references require opt-in, exact fields and a prior full passage', () => {
  const first = { page_id: 'a', text: 'one', expand: {} };
  const next = { same_page_as: 0, text: 'two', expand: {} };
  const passages = [first, next, { ...next, same_page_as: 1 }];
  assert.equal(linkedPage(passages, 0), first);
  assert.equal(linkedPage(passages, 1, true), first);
  assert.throws(() => linkedPage(passages, 1), /Unrequested/);
  assert.throws(() => linkedPage(passages, 1, false), /Unrequested/);
  assert.throws(() => linkedPage(passages, 2, true), /Chained/);
  for (const same_page_as of [-1, 0.5, 1, 2, null, '0', false]) {
    const items = [first, { ...next, same_page_as }, first];
    assert.throws(() => linkedPage(items, 1, true), /Invalid linked page index/);
  }
  for (const bad of [{ ...next, page_id: 'a' }, { ...next, extra: true }, { same_page_as: 0 }])
    assert.throws(() => linkedPage([first, bad], 1, true), /Invalid shared passage fields/);
});

test('the linked audit checks a shared passage against its own reopened page, metadata and text', async (t) => {
  const { mock } = t.mock.method(MemoryExpansion.prototype, 'expand');
  const run = () => compareAuto('locomo', [fixture([page])], true);
  await run();
  const read = mock.calls.find((call) => call.arguments[0].read_links);
  const repeated = JSON.parse((await read.result).content[0].text).passages.at(-1);
  assert.equal(repeated.same_page_as, 0);
  // The primary audit can open this pin too. Alter only its final, linked reopen.
  const last = mock.callCount() - 1;
  assert.deepEqual(mock.calls[last].arguments, [repeated.expand]);
  const original = await mock.calls[last].result;
  function rejectChange(change, error) {
    const result = structuredClone(original);
    const opened = JSON.parse(result.content[0].text);
    Object.assign(opened.chunks[0], change);
    result.content[0].text = JSON.stringify(opened);
    mock.resetCalls();
    mock.mockImplementationOnce(async () => result, last);
    return assert.rejects(run, error);
  }
  await rejectChange({ page_id: 'another page' }, /Reopened passage page changed/);
  await rejectChange(
    { source_occurred_at: '2023-01-01' },
    /Linked metadata changed: source_occurred_at/,
  );
  await rejectChange({ text: 'altered' }, /Supplement text changed/);
});

test('linked and auto score separate evidence even when annotation changes cancel in the total', async () => {
  const world = fixture([page, second, page.map((text) => text + ' More!')]);
  // Derive two opposing annotations from actual returned positions. Neither
  // the order of the ranked passages nor a particular answer is hardcoded.
  const {
    locomo: {
      results: [sample],
    },
  } = await compareAuto('locomo', [world], true);
  const p = sample.positions;
  const auto = new Set(
    [...p.full, ...p.chunks, ...p.restored, ...p.mentions, ...p.secondary].map(String),
  );
  const linked = new Set([...p.full, ...p.linked].map(String));
  const added = linked.difference(auto);
  const lost = auto.difference(linked);
  assert.ok(added.size && lost.size);
  assert.equal(sample.linkedVsAuto.addedTurns, added.size);
  assert.equal(sample.linkedVsAuto.lostTurns, lost.size);
  world.qa = [added, lost].map((items) => ({
    question,
    category: 1,
    evidence: ['private-' + items.values().next().value.replace(',', '-')],
  }));
  const {
    locomo: {
      summary,
      groups,
      results: [a, b],
    },
  } = await compareAuto('locomo', [world], true);
  for (const row of [a, b]) {
    for (const arm of ['linked', 'auto']) {
      assert.equal(row[arm].requestSha256, sample[arm].requestSha256);
      assert.equal(row[arm].responseSha256, sample[arm].responseSha256);
    }
  }
  assert.equal(a.linkedVsAuto.wins, true);
  assert.equal(b.linkedVsAuto.losses, true);
  assert.deepEqual(summary.linkedVsAuto, { wins: 1, losses: 1, addedTurns: 1, lostTurns: 1 });
  assert.deepEqual(groups[0].linkedVsAuto, summary.linkedVsAuto);
  assert.deepEqual(summary.delta.linkedVsAuto, { fullTurns: 0, fullAll: 0, allTurnsFull: 0 });
});

test('no linked plan has zero supplement cost and no borrowed positions', async () => {
  const {
    locomo: {
      summary,
      results: [row],
    },
  } = await compareAuto('locomo', [fixture([['No overlap.']])], true);
  assert.equal(summary.linked.requested, 0);
  assert.equal(summary.linked.returned, 0);
  assert.equal(row.linked.requestBytes + row.linked.responseBytes, 0);
  assert.deepEqual(row.positions.linked, []);
  assert.equal(row.linked.unavailable, false);
});

test('linked rejects a mismatched plan, repeated source, altered date, original or oversized envelope', async (t) => {
  const expand = MemoryExpansion.prototype.expand;
  let change;
  t.mock.method(MemoryExpansion.prototype, 'expand', async function (request) {
    const result = await expand.call(this, request);
    if (request.read_links) {
      const body = JSON.parse(result.content[0].text);
      change(body, request.read_links);
      result.content[0].text = JSON.stringify(body);
    }
    return result;
  });
  const run = () =>
    compareAuto('locomo', [fixture([[question, question + ' long'.repeat(150)]])], true);
  change = (body) => {
    body.selection = 'x';
  };
  await assert.rejects(run, /Linked request changed/);
  change = (body, links) => {
    body.limited = true;
    body.excerpt = { ...body.passages[0], expand: links.sources[0], start: 0, end: 3 };
  };
  await assert.rejects(run, /Unrequested excerpt/);
  change = (body, links) => {
    body.passages[0].expand.chunk_ids = [links.sources[0].chunk_ids[0]];
  };
  await assert.rejects(run, /Repeated a selected passage/);
  change = (body) => {
    body.passages[0].valid_from = '2023-01-01';
  };
  await assert.rejects(run, /Linked metadata changed/);
  change = (body) => {
    body.passages[0].text += 'x';
  };
  await assert.rejects(run, /Supplement text changed/);
  change = (body) => {
    body.passages[0].text += '岸'.repeat(1024);
  };
  await assert.rejects(run, /Read exceeds budget/);
});

test('only the preferred page can move to the second slot during linked benchmarking', () => {
  const hits = [['a'], ['b'], ['c'], ['d', 'e']].map((chunk_ids) => ({
    expand: { chunk_ids, expected_version: hash(chunk_ids) },
  }));
  const [a, b, c, d] = hits.map((h) => h.expand);
  const check = (...sources) => checkSources(hits, question, { sources, question }, d);
  check(a, d, b, c);
  check(a, b, c);
  assert.throws(() => check(a, d, c, b));
  assert.throws(() => check(a, b, d, c));
  assert.throws(() => check(a, d, d));
  assert.throws(() => check(a, { ...d, chunk_ids: ['d'] }, b, c));
  assert.throws(() => check(b, d, c));
});
