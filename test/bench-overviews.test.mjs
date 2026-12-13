import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { compareAuto } from '../scripts/bench-auto.mjs';
import { evaluateScene, originalSpan, scoreTargets } from '../scripts/bench-overviews.mjs';

test('overview markers cannot contribute invented punctuation to a quote', () => {
  assert.equal(originalSpan('first middle last', '…middle…'), 'middle');
  assert.equal(originalSpan('🌿原文…标点', '…原文…标点'), '原文…标点');
  assert.equal(originalSpan('left…middle…right', '…middle…'), '…middle…');
  for (const text of ['…first', 'last…', 'first…last', '…', ' ']) {
    assert.throws(() => originalSpan('first middle last', text));
  }
});

test('retrieving a page, its block, a quotation and the entire block are separate outcomes', () => {
  const pages = [['red herring', 'the green door by the stairs'], ['green door']];
  const gold = [[0, 1, 'green door']];
  const score = (parts) => scoreTargets(pages, gold, parts);
  const other = { page: 1, block: 0, text: 'green door' };
  assert.equal(score([other]).pageShown, false);
  const wrong = [other, { page: 0, block: 0, text: pages[0][0] }];
  assert.equal(score(wrong).pageShown, true);
  assert.equal(score(wrong).blockShown, false);
  const split = ['the green ', 'door by'].map((text) => ({ page: 0, block: 1, text }));
  assert.equal(score(split).blockShown, true);
  assert.equal(score([...split, other]).quoteShown, false);
  const exact = [{ page: 0, block: 1, text: 'green door by' }];
  assert.equal(score(exact).quoteShown, true);
  assert.equal(score(exact).full, false);
  const joint = [...gold, [1, 0, 'green door']];
  assert.equal(scoreTargets(pages, joint, exact).quoteShown, false);
  assert.equal(scoreTargets(pages, joint, [...exact, other]).quoteShown, true);
  assert.equal(score([{ page: 0, block: 1, text: pages[0][1] }]).full, true);
  assert.throws(() => scoreTargets(pages, [[0, 0, 'green door']], wrong), /Invalid reference/);
});

test('labels do not enter recall and reopening a citation cannot improve its visible evidence', async () => {
  const tail = 'The dispatch code is L9.';
  const start = 'Harbor winter manifest inventory.';
  const note = start + ' Printed sheets were counted twice before loading. '.repeat(230) + tail;
  const query = 'Harbor winter manifest inventory';
  const questions = [start, tail].map((q) => ({ query, kind: 'long', gold: [[0, 0, q]] }));
  const [head, end] = await evaluateScene({ pages: [[note]], questions });
  assert.deepEqual(head.receipts, end.receipts);
  assert.equal(end.receipts.read, 'ineligible_paragraph');
  assert.ok(head.linked.quoteShown);
  assert.ok(end.linked.blockShown);
  assert.equal(end.linked.quoteShown, false);
  assert.equal(end.first.full, false);
  assert.ok(end.receipts.initialBytes <= 8192 && end.receipts.extraBytes <= 3072);
});

test('both bilingual overview sets have distinct scenes and traceable targets', () => {
  for (const group of ['shared', 'paired'])
    for (const lang of ['en', 'zh']) {
      const { scenes } = JSON.parse(
        readFileSync(
          new URL('../scripts/overview-cases/' + group + '-' + lang + '.json', import.meta.url),
        ),
      );
      assert.equal(scenes.length, 4);
      assert.equal(new Set(scenes.map((s) => s.id)).size, 4);
      for (const { pages, questions } of scenes) {
        assert.deepEqual(
          questions.map((q) => q.kind),
          ['long', 'long', 'joint', 'short'],
        );
        const [a, b] = questions.map((q) => q.gold[0].slice(0, 2));
        if (group === 'shared') assert.deepEqual(a, b);
        else assert.notEqual(a[0], b[0]);
        for (const { query, kind, gold } of questions) {
          assert.ok(query.trim());
          assert.equal(gold.length, kind === 'joint' ? 2 : 1);
          assert.equal(new Set(gold.map((x) => x[0])).size, gold.length);
          for (const [i, j, text] of gold) {
            const block = pages[i][j];
            assert.ok(text.trim() && block.includes(text));
            if (kind !== 'joint') assert.equal(Buffer.byteLength(block) > 2400, kind === 'long');
          }
        }
      }
    }
});

test('a pinned excerpt earns only its visible words, never a full turn or the hidden tail', async (t) => {
  const query = 'Cobalt paper';
  const speaker = 'Keeper';
  const prefix = speaker + ': ' + query + ' 🥭 ' + '岸'.repeat(2800);
  const shown = '…A & B received 🪴 on Friday.';
  const hidden = 'The shipping code was blue.';
  const note = prefix + shown + hidden;
  const start = [...prefix].length;
  const end = start + [...shown].length;
  const expand = MemoryExpansion.prototype.expand;
  let change = () => {};
  // Fix only the returned interval, independently of any ranking changes.
  t.mock.method(MemoryExpansion.prototype, 'expand', async function (request) {
    const result = await expand.call(this, request);
    const links = request.read_links;
    if (links) {
      const [pin] = links.sources;
      assert.equal(links.overviews[0].chunk_id, pin.chunk_ids[0]);
      const reply = JSON.parse(result.content[0].text);
      assert.deepEqual(reply.passages, []);
      const opened = JSON.parse((await expand.call(this, pin)).content[0].text);
      const [source] = opened.chunks;
      reply.excerpt = {
        page_id: source.page_id,
        trust_tier: source.content_trust_tier,
        epistemic_status: source.epistemic_status,
        valid_from: source.valid_from,
        valid_until: source.valid_until,
        page_last_edited_time: source.page_last_edited_time,
        text: untrustedEnvelope(shown, source.url).text,
        expand: structuredClone(pin),
        start,
        end,
      };
      change(reply.excerpt, reply);
      result.content[0].text = JSON.stringify(reply);
    }
    return result;
  });
  const run = (...quotes) =>
    evaluateScene({
      pages: [[note]],
      questions: quotes.map((q) => ({ query, kind: 'long', gold: [[0, 0, q]] })),
    });
  const [visible, missing] = await run(shown, hidden);
  assert.deepEqual(visible.receipts, missing.receipts);
  assert.deepEqual(visible.receipts.excerpt, { page: 0, block: 0, start, end });
  assert.equal(visible.first.quoteShown, false);
  assert.equal(visible.linked.quoteShown, true);
  assert.equal(visible.linked.full, false);
  assert.equal(missing.linked.quoteShown, false);
  const world = {
    conversation: { session_1: [{ speaker, text: note.slice(speaker.length + 2), dia_id: 'a' }] },
    qa: [{ question: query, category: 1, evidence: ['a'] }],
  };
  const publicRun = () => compareAuto('locomo', [world], true);
  const [row] = (await publicRun()).locomo.results;
  assert.deepEqual(row.positions.partial, [[0, 0]]);
  assert.deepEqual(row.positions.linked, []);
  assert.equal(row.linked.fullTurns, 0);
  assert.equal(row.linked.responseBytes, visible.receipts.extraBytes);

  for (change of [
    (item) => item.start++,
    (item) => (item.end += 0.5),
    (item) => (item.end = [...note].length + 1),
    (item) => (item.start = -1),
    (item) => (item.text = item.text.replace('&amp;', '&')),
    (item) => (item.text = item.text.replace('Friday', 'Monday')),
    (item) => (item.expand.expected_version = 'z'.repeat(43)),
    (item) => (item.epistemic_status = 'hypothesis'),
    (item) => (item.trust_tier = 'human_verified'),
    (item) => (item.same_page_as = 0),
    (_, body) => (body.limited = false),
  ])
    await assert.rejects(run(shown), { code: 'ERR_ASSERTION' });
  await assert.rejects(publicRun(), /Partial source must be marked limited/);
});
