import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateFormats, scoringCopy } from '../scripts/bench-pins.mjs';
import { evaluate, summarize } from '../scripts/bench-evidence.mjs';
import { buildStore, observe, options, sha } from '../scripts/evidence-utils.mjs';

const row = {
  question_id: 'private-id',
  question: 'zircon',
  answer: 'private-label',
  question_type: 'private-type',
  haystack_session_ids: ['answer_secret', 'other'],
  answer_session_ids: ['answer_secret'],
  haystack_sessions: [
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'zircon &amp; <blue> 🧭', has_answer: true },
    ],
    [{ role: 'user', content: 'different' }],
  ],
};

test('the engine only receives text and a bounded request, with fresh per-question state', async () => {
  const ledger = [];
  const first = await evaluate(row, (sessions) => {
    ledger.push(JSON.stringify(sessions));
    const handle = buildStore(sessions);
    const recall = handle.engine.recall.bind(handle.engine);
    handle.engine.recall = async (request) => {
      ledger.push(JSON.stringify(request));
      return recall(request);
    };
    return handle;
  });
  assert.deepEqual(
    ledger.map((s) => JSON.parse(s)),
    [
      [['first', 'zircon &amp; <blue> 🧭'], ['different']],
      {
        query: 'zircon',
        limit: 10,
        max_tokens: 8192,
        detail_level: 'auto_budget',
        reinforce: false,
      },
    ],
  );
  assert.equal(first.fullAll, true);
  assert.equal(first.fullTurns, 1);
  assert.equal(first.hits[0].turn, 1);
  assert.ok(first.bytes <= 8192);
  assert.doesNotMatch(JSON.stringify(first), /private|zircon|secret|blue/);
  const next = await evaluate({
    ...row,
    haystack_sessions: [[{ content: 'no match', has_answer: true }], [{ content: 'different' }]],
  });
  assert.deepEqual(next.hits, []);
  assert.equal(next.sessionAll, false);
  assert.equal(next.fullAll, false);
  assert.notEqual(next.inputSha256, first.inputSha256);
});

test('a missing turn label removes only the affected complete-coverage denominator', async () => {
  const missing = await evaluate({ ...row, answer_session_ids: ['answer_secret', 'other'] });
  assert.equal(missing.locatedAll, null);
  assert.equal(missing.fullAll, null);
  const summary = summarize([missing, await evaluate(row)]);
  assert.deepEqual(
    [summary.scored, summary.aligned, summary.markedTurns, summary.fullTurns, summary.fullAll],
    [2, 1, 2, 2, 1],
  );
  await assert.rejects(
    evaluate({ ...row, haystack_session_ids: ['answer_secret', 'answer_secret'] }),
    /ambiguous/,
  );
  await assert.rejects(evaluate({ ...row, answer_session_ids: ['other'] }), /Unusable/);
  let closed = false;
  await assert.rejects(
    evaluate(row, () => ({
      engine: {
        recall: async () => {
          throw new Error('unavailable');
        },
      },
      close() {
        closed = true;
      },
    })),
    /unavailable/,
  );
  assert.ok(closed);
});

// The response here is synthetic so localization, truncation and invalid
// citations can be varied independently of candidate ranking changes.
function response(hits) {
  const result = { hits, tokens_used: 0 };
  while (result.tokens_used !== Buffer.byteLength(JSON.stringify(result)))
    result.tokens_used = Buffer.byteLength(JSON.stringify(result));
  return result;
}

function fixture(t) {
  const handle = buildStore([['first', 'zircon blue'], ['different']]);
  t.after(handle.close);
  const passages = [...handle.positions].map(([block_id, { page_id, text }]) => {
    const url =
      'https://www.notion.so/' + page_id.replaceAll('-', '') + '#' + block_id.replaceAll('-', '');
    return {
      page_id,
      block_id,
      chunk_id: 'block:' + block_id,
      detail_level: 'l2',
      trust_tier: 'external_untrusted',
      excerpt:
        '<untrusted_external_memory source="' + url + '">' + text + '</untrusted_external_memory>',
    };
  });
  const use = (result) => ({
    positions: handle.positions,
    engine: { recall: async () => result },
    close() {},
  });
  return { passages, use };
}

test('a page, a located support block, and a visible full turn receive different scores', async (t) => {
  const {
    passages: [first, support],
    use,
  } = fixture(t);
  const sample = {
    ...row,
    haystack_sessions: [
      [{ content: 'first' }, { content: 'zircon blue', has_answer: true }],
      [{ content: 'different' }],
    ],
  };
  const recall = async (extra) =>
    evaluate(sample, () => use(response([{ ...first, supporting_passages: extra }])));
  const page = await recall([]);
  assert.ok(page.sessionAll && !page.locatedAll && !page.fullAll);
  const partial = await recall([
    {
      ...support,
      detail_level: 'l1',
      excerpt: support.excerpt.replace('zircon blue', '[text] …blue\n#' + support.block_id),
    },
  ]);
  assert.ok(partial.locatedAll && !partial.fullAll);
  const full = await recall([support]);
  assert.ok(full.fullAll);
  assert.equal(full.hits[0].supporting[0].sha256, sha(support.excerpt));
  const both = await evaluate(
    {
      ...sample,
      haystack_sessions: [
        [{ content: 'first', has_answer: true }, ...sample.haystack_sessions[0].slice(1)],
        sample.haystack_sessions[1],
      ],
    },
    () => use(response([first])),
  );
  assert.ok(both.fullAll && both.fullTurns === 1 && both.markedTurns === 2);
});

test('the observer rejects missing bodies, wrong bindings, duplicates and budget violations', async (t) => {
  const {
    passages: [first, support, other],
    use,
  } = fixture(t);
  const read = (result) => observe(use(result), 'zircon');
  await assert.rejects(
    read(response([{ ...first, excerpt: first.excerpt.replace('first', '') }])),
    /Missing or unrelated/,
  );
  await assert.rejects(
    read(response([{ ...first, excerpt: first.excerpt.replace('first', 'absent') }])),
    /Missing or unrelated/,
  );
  await assert.rejects(
    read(response([{ ...first, supporting_passages: [other] }])),
    /Invalid evidence binding/,
  );
  await assert.rejects(
    read(response([{ ...first, supporting_passages: [support, support] }])),
    /Duplicate evidence/,
  );
  await assert.rejects(read({ ...response([first]), tokens_used: 1 }), /budget/);
  await assert.rejects(
    read(response([{ ...first, padding: '🧭'.repeat(options.max_tokens / 3) }])),
    /budget/,
  );
});

test('source format comparison scores the exact wire and reads only returned selectors', async () => {
  const arms = await evaluateFormats(row);
  const original = await evaluate(row);
  assert.equal(arms.default.responseSha256, original.responseSha256);
  assert.deepEqual(arms.compact.hits, original.hits);
  assert.deepEqual(arms.pin.hits, original.hits);
  assert.ok(arms.pin.bytes > arms.compact.bytes);
  assert.equal(arms.compact.fullAll, true);
  assert.doesNotMatch(JSON.stringify(arms), /private|zircon|secret|blue/);
  const wire = JSON.stringify({
    hits: [{ expand: { chunk_ids: ['block:a'], expected_version: 'v' } }],
  });
  const view = scoringCopy(wire, 'compact');
  assert.equal(view.hits[0].block_id, 'a');
  assert.equal(JSON.stringify(view), wire);
  assert.throws(() => scoringCopy(wire.replace('block:a', 'other:a'), 'compact'));
  assert.throws(() => scoringCopy(wire.replace('"expand"', '"block_id":"b","expand"'), 'compact'));
});
