import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { comparePagePins } from '../scripts/bench-linked-pins.mjs';
import { compareAuto } from '../scripts/bench-auto.mjs';
import { benchmarkProfile } from '../scripts/benchmark-profile.mjs';

function world(n) {
  const session_1 = Array.from({ length: n }, (_, i) => ({
    dia_id: 'p' + i,
    speaker: 'One',
    text: 'Cobalt paper ' + String(i).padStart(2, '0') + ' in the studio.',
  }));
  return {
    conversation: { session_1 },
    qa: [{ question: 'Cobalt paper', category: 1, evidence: session_1.map((t) => t.dia_id) }],
  };
}

test('each paired allowance starts from the same first response and reuses the ordinary linked requests', async (t) => {
  const { mock } = t.mock.method(MemoryExpansion.prototype, 'expand');
  const worlds = [world(14), world(17)];
  const paired = await comparePagePins('locomo', worlds);
  const { summary, results } = paired.locomo;
  const first = summary[3072];
  assert.deepEqual([first.n, first.before, first.after, first.wins, first.losses], [2, 0, 1, 1, 0]);
  assert.ok(first.checked > first.original);
  assert.ok(first.selectors < first.checked);
  const wide = summary[8192];
  assert.deepEqual([wide.before, wide.after, wide.wins, wide.losses], [2, 2, 0, 0]);
  assert.ok(wide.groupedBytes < wide.plainBytes);
  const requests = mock.calls.map((c) => c.arguments[0].read_links).filter(Boolean);
  assert.equal(requests.length, 8);
  for (let i = 0; i < requests.length; i += 2) {
    assert.deepEqual(requests[i + 1], { ...requests[i], group_page_pins: true });
    assert.equal(requests[i].max_bytes, i % 4 ? 8192 : 3072);
  }
  for (const limit of [3072, 8192]) {
    const profile = await benchmarkProfile('--personal');
    const plain = await compareAuto('locomo', worlds, true, profile, limit);
    for (const [i, row] of results.entries()) {
      const original = plain.locomo.results[i];
      const trial = row.reads[limit];
      for (const key of ['requestSha256', 'responseSha256']) {
        assert.equal(row[key], original.first[key]);
        assert.equal(trial.plain[key], original.linked[key]);
      }
      assert.equal(trial.before, original.linked.allTurnsFull);
      assert.equal(trial.original, original.positions.linked.length);
      assert.ok(trial.grouped.responseBytes <= limit);
    }
  }
  const json = JSON.stringify(paired);
  assert.ok(!json.includes('Cobalt') && !json.includes('block:'));
});

test('a paired study rejects missing or misattributed text even when the attached selector reopens', async (t) => {
  const expand = MemoryExpansion.prototype.expand;
  let change;
  t.mock.method(MemoryExpansion.prototype, 'expand', async function (request) {
    const result = await expand.call(this, request);
    if (!request.read_links?.group_page_pins) return result;
    const body = JSON.parse(result.content[0].text);
    change(body);
    result.content[0].text = JSON.stringify(body);
    return result;
  });
  for (change of [
    (body) => body.passages.pop(),
    (body) => {
      body.passages[1].chunk_index = 2;
    },
    (body) => {
      body.passages[1].text = body.passages[0].text;
    },
    (body) => {
      body.passages[0].valid_from = 'unknown';
    },
    (body) => {
      body.passages[0].expand.scope = 'a';
    },
    (body) => {
      body.selection = 'changed';
    },
    (body) => {
      body.excerpt = {};
    },
  ])
    await assert.rejects(comparePagePins('locomo', [world(15)]), assert.AssertionError);
});
