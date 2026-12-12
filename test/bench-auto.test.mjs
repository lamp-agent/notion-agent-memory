import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { planRead } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { compareAuto } from '../scripts/bench-auto.mjs';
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
  const { temporal, retrospective } = await compareAuto('mobilemem', [world]);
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
