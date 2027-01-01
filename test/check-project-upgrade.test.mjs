import assert from 'node:assert/strict';
import test from 'node:test';
import {
  verifyDecision,
  verifyDispute,
  withUpgradeFixtures,
} from '../scripts/check-project-upgrade.mjs';

const scope = 'catalog';
const at = '2028-01-01T00:00:00.000Z';
const moved = '2027-03-01T00:00:00.000Z';
const initial = '2030-03-01T00:00:00.000Z';
const page = 'selected-page';
const version = 'A'.repeat(43);
const text = 'The production database uses PostgreSQL.';

function example() {
  const dates = { valid_from: moved, valid_until: null };
  const decision = { ...dates, scope, as_of_iso: at };
  const expand = {
    as_of_iso: at,
    scope,
    page_id: page,
    expected_version: version,
    decision_context: true,
  };
  const hit = {
    scope,
    page_id: page,
    chunk_id: 'block:chosen',
    excerpt: text,
    memory: { ...dates },
    decision,
    expand,
  };
  const chunk = { ...dates, page_id: page, chunk_id: hit.chunk_id, text, source_scope: scope };
  return {
    reply: { hits: [hit] },
    opened: {
      ...dates,
      page_id: page,
      source_scope: scope,
      source_version: version,
      body_markdown: text,
      decisions: [{ ...decision, page_id: page }],
      chunks: [chunk],
    },
  };
}

test('a page ID or a matching word alone cannot verify a decision after upgrade', () => {
  const expected = { scope, at, page, start: moved, end: null, engine: 'PostgreSQL' };
  const check = ({ reply, opened }) => verifyDecision(reply, opened, expected);
  check(example());
  const block = example();
  delete block.reply.hits[0].expand.page_id;
  block.reply.hits[0].expand.chunk_ids = ['block:chosen'];
  for (const k of ['body_markdown', 'page_id', 'source_scope', 'valid_from', 'valid_until'])
    delete block.opened[k];
  check(block);
  block.opened.chunks[0].chunk_id = 'block:other';
  assert.throws(() => check(block), assert.AssertionError);
  for (const change of [
    (h) => (h.excerpt = 'The production database uses MySQL.'),
    (h) => (h.decision.valid_from = initial),
    (h) => (h.memory.valid_until = moved),
    (h) => (h.expand.scope = 'billing'),
    (h) => delete h.expand.expected_version,
    (h) => (h.expand.page_id = 'billing-page'),
    (h) => (h.expand.as_of_iso = initial),
    (h, r) => (r.decision_checks = [{ action: 'confirm_before_use' }]),
    (h, r, o) => (o.decision_checks = [{ action: 'confirm_before_use' }]),
    (h, r, o) => (o.page_id = 'billing-page'),
    (h, r, o) => (o.decisions[0].scope = 'billing'),
    (h, r, o) => (o.chunks[0].page_id = 'billing-page'),
    (h, r, o) => (o.source_version = 'B'.repeat(43)),
    (h, r, o) => (o.chunks[0].text = 'PostgreSQL'),
    (h, r, o) => (o.body_markdown = 'PostgreSQL'),
  ]) {
    const sample = example();
    change(sample.reply.hits[0], sample.reply, sample.opened);
    assert.throws(() => check(sample), assert.AssertionError);
  }
});

test('only a scheduled preview pin gains the prior-window marker on upgrade', () => {
  const expected = { scope, at, page, start: moved, end: initial, engine: 'PostgreSQL' };
  function scheduled() {
    const { reply, opened } = example();
    const hit = reply.hits[0];
    for (const item of [hit.memory, hit.decision, opened, opened.decisions[0], opened.chunks[0]])
      item.valid_until = initial;
    opened.decisions[0].within_prior_window = true;
    return { reply, opened };
  }
  const check = ({ reply, opened }) =>
    verifyDecision(reply, opened, { ...expected, previewPin: true });
  check(scheduled());
  const { reply, opened } = scheduled();
  assert.throws(() => verifyDecision(reply, opened, expected), assert.AssertionError);
  reply.hits[0].decision.within_prior_window = true;
  verifyDecision(reply, opened, expected);
  assert.throws(() => check({ reply, opened }), assert.AssertionError);
  for (const change of [
    (d) => delete d.within_prior_window,
    (d) => (d.within_prior_window = false),
    (d) => (d.scope = 'other'),
    (d) => (d.as_of_iso = initial),
    (d) => (d.valid_until = null),
    (d) => (d.historical_only = true),
    (d) => (d.page_id = 'other'),
    (d, o) => (o.source_version = 'B'.repeat(43)),
  ]) {
    const sample = scheduled();
    change(sample.opened.decisions[0], sample.opened);
    assert.throws(() => check(sample), assert.AssertionError);
  }
});

test('a rebuilt decision must carry the exact source and time on every displayed passage', () => {
  const expected = {
    scope,
    at,
    page,
    start: moved,
    end: null,
    engine: 'PostgreSQL',
    external: true,
  };
  const encode = (value, suffix = '') =>
    `<untrusted_external_memory source="https://www.notion.so/selectedpage${suffix}">${value}</untrusted_external_memory>`;
  const wrapped = () => {
    const { reply, opened } = example();
    const hit = reply.hits[0];
    const [chunk] = opened.chunks;
    hit.trust_tier = opened.content_trust_tier = 'external_untrusted';
    hit.excerpt = opened.body_markdown = encode(text);
    hit.scope =
      hit.decision.scope =
      opened.decisions[0].scope =
      opened.source_scope =
        encode(scope);
    chunk.source_scope = encode(scope, '#chosen');
    chunk.text = encode(text, '#chosen');
    return { reply, opened };
  };
  const check = ({ reply, opened }) => verifyDecision(reply, opened, expected);
  check(wrapped());
  assert.throws(() => check(example()), assert.AssertionError);
  for (const change of [
    (h, o) => (h.memory.valid_from = o.valid_from = o.chunks[0].valid_from = initial),
    (h, o) => (h.decision.valid_until = o.decisions[0].valid_until = initial),
    (h, o) => (o.chunks[0].source_scope = encode('billing', '#chosen')),
    (h, o) => (o.chunks[0].text = encode(text, '#other')),
    (h, o) => (o.source_scope = scope),
    (h, o) => (o.body_markdown = text),
    (h, o) => (o.body_markdown = encode('Other') + '\n' + encode(text)),
    (h) => (h.excerpt = encode('Other') + text + encode('Duplicate')),
    (h, o) => {
      delete h.expand.expected_version;
      delete o.source_version;
    },
  ]) {
    const sample = wrapped();
    change(sample.reply.hits[0], sample.opened);
    assert.throws(() => check(sample), assert.AssertionError);
  }
});

test('the dispute must describe the original project, date and two conflicting boundaries', () => {
  const check = {
    action: 'confirm_before_use',
    reason: 'dates_disagree',
    scope,
    prior_page_id: page,
    as_of_iso: at,
    prior_until: moved,
    successor_from: initial,
    indexed_boundary: initial,
    affected: { from: moved, until: initial },
  };
  const validate = (fields) =>
    verifyDispute(
      { hits: [], decision_checks: [{ ...check, ...fields }] },
      { scope, at, page, initial, moved },
    );
  validate({});
  for (const bad of [
    { scope: 'billing' },
    { as_of_iso: moved },
    { prior_page_id: 'other' },
    { successor_from: moved },
    { indexed_boundary: moved },
    { prior_until: initial },
  ])
    assert.throws(() => validate(bad), assert.AssertionError);
});

test('a failing fixture cleanup neither hides the original error nor strands earlier servers', async () => {
  const order = [];
  const original = new Error('original'),
    cleanup = new Error('cleanup');
  await assert.rejects(
    withUpgradeFixtures(async (t) => {
      t.after(() => order.push('first'));
      t.after(async () => {
        order.push('last');
        throw cleanup;
      });
      throw original;
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [original, cleanup]);
      return true;
    },
  );
  assert.deepEqual(order, ['last', 'first']);
});
