import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { MemoryInputError } from '../dist/domain/types.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore, options } from '../scripts/evidence-utils.mjs';

const direct = ['The turntable carries a cobalt lantern.', 'A brass compass marks the obelisk.'];
const related = 'The brass compass and cobalt lantern arrived at Burnside.';
const request = {
  ...options,
  query: 'Where did the turntable and obelisk end up?',
  pin_sources: 'compact',
  follow_clues: true,
};

function notebook(t, texts = [...direct, related]) {
  const { engine, positions, close } = buildStore(texts.map((text) => [text]));
  t.after(close);
  const ids = Array.from(positions.values(), (p) => p.page_id);
  const { store } = engine;
  const other = randomUUID();
  store.ensureSources(store.memory.get(ids[0]).data_source_id, [other]);
  const set = (id, column, value) =>
    store.db.prepare('UPDATE sources SET ' + column + '=? WHERE page_id=?').run(value, id);
  async function recall(fields, alerts) {
    const input = { ...request, ...fields };
    const reply = await engine.recall(input, alerts);
    assert.equal(reply.tokens_used, Buffer.byteLength(JSON.stringify(reply)));
    assert.ok(reply.tokens_used <= input.max_tokens);
    return reply;
  }
  return { engine, store, ids, other, set, recall };
}

test('a related page needs two independent clues and keeps its original visibility filters', async (t) => {
  const { store, recall, ids, set } = notebook(t, [
    ...direct,
    related,
    'The cobalt lantern was painted cobalt on the pier.',
    'The brass compass belongs to the lighthouse.',
    'Burnside has a cobalt fountain.',
  ]);
  for (const id of ids) set(id, 'scope', 'exhibits');
  const filters = { scope: 'exhibits', tiers: ['semantic'] };
  const directOnly = await recall({ ...filters, follow_clues: undefined });
  assert.deepEqual(new Set(directOnly.hits.map((h) => h.page_id)), new Set(ids.slice(0, 2)));
  const result = await recall(filters);
  assert.deepEqual(result.hits.slice(0, 2), directOnly.hits);
  assert.equal(result.hits.length, 3);
  const extra = result.hits[2];
  assert.equal(extra.page_id, ids[2]);
  assert.equal(extra.matched_via, 'related');
  assert.equal(extra.trust_tier, 'external_untrusted');
  assert.match(
    extra.excerpt,
    /^<untrusted_external_memory source="[^"]+">.*Burnside\.<\/untrusted_external_memory>$/,
  );
  assert.equal(extra.expand.scope, filters.scope);
  assert.deepEqual(extra.expand.tiers, filters.tiers);
  const reader = new MemoryExpansion(store, {}, 1024);
  const full = await reader.expand({ ...extra.expand, verify_quote: related });
  const verified = JSON.parse(full.content[0].text);
  assert.equal(verified.source_version, extra.expand.expected_version);
  assert.equal(verified.quote_check.status, 'found');
  assert.equal(verified.chunks[0].page_id, ids[2]);
  assert.deepEqual(await recall({ ...filters, limit: 2 }), directOnly);
});

test('both seed selection and related retrieval stay within a single scope, source and trust tier', async (t) => {
  const { store, ids, set, other, recall } = notebook(t);
  const original = await recall();
  assert.equal(original.hits[2].matched_via, 'related');
  for (const [column, value] of [
    ['scope', 'elsewhere'],
    ['data_source_id', other],
    ['trust_tier', 'human_authored'],
  ]) {
    for (const id of ids) {
      const before = store.memory.get(id)[column];
      set(id, column, value);
      // No explicit scope or source filter. The page visibility change alone
      // must prevent a clue crossing the boundary, even between active sources.
      const plain = await recall({ follow_clues: false });
      assert.equal(plain.hits.length, 2);
      assert.deepEqual(await recall(), plain, column + ' on ' + id);
      set(id, column, before);
    }
  }
  assert.deepEqual(await recall(), original);
});

test('higher-ranked rows from another trust tier cannot crowd out an eligible page', async (t) => {
  const decoys = Array.from(
    { length: 45 },
    (_, i) => 'Brass compass cobalt lantern. '.repeat(4) + i,
  );
  const { store, ids, set, recall } = notebook(t, [...direct, related, ...decoys]);
  for (const id of ids.slice(3)) set(id, 'trust_tier', 'human_authored');
  // Without the tier filter, every slot in a 40-row lexical shortlist is occupied.
  const shortlist = store.retrieval.lexical({ query: 'brass compass cobalt lantern' }, 40);
  assert.equal(shortlist.length, 40);
  assert.ok(shortlist.every((row) => ids.slice(3).includes(row.page_id)));
  const result = await recall();
  assert.deepEqual(
    result.hits.slice(2).map((h) => h.page_id),
    [ids[2]],
  );
});

test('the follow-up lookup observes the requested tiers and half-open validity interval', async (t) => {
  const { store, ids, set, recall } = notebook(t);
  const target = ids[2];
  const now = store.memory.get(target).valid_from;
  set(target, 'memory_tier', 'episodic');
  assert.equal((await recall()).hits[2].page_id, target);
  const plain = await recall({ follow_clues: false });
  const semantic = await recall({ tiers: ['semantic'] });
  assert.deepEqual(semantic, await recall({ tiers: ['semantic'], follow_clues: false }));
  assert.equal(semantic.hits.length, 2);
  set(target, 'valid_from', new Date(Date.parse(now) + 1).toISOString());
  assert.deepEqual(await recall(), plain);
  set(target, 'valid_from', new Date(Date.parse(now) - 1).toISOString());
  set(target, 'valid_until', now);
  assert.deepEqual(await recall(), plain);
  set(target, 'valid_until', new Date(Date.parse(now) + 1).toISOString());
  assert.equal((await recall()).hits[2].page_id, target);
});

test('historical, modal and unpinned clue requests fail before consuming an alert', async (t) => {
  const { recall } = notebook(t);
  for (const invalid of [
    { include_history: true },
    { include_superseded: true },
    { as_of_iso: '2025-01-01T00:00:00Z' },
    { modality: 'image' },
    { pin_sources: true },
    { pin_sources: false },
    { detail_level: 'l1' },
    { follow_clues: 'yes' },
  ]) {
    await assert.rejects(
      recall({ context_query: 'shipment', ...invalid }, () => assert.fail('consumed an alert')),
      (error) => error instanceof MemoryInputError && /follow_clues/.test(error.message),
    );
  }
});

test('a warning disqualifies a seed or candidate without suppressing the original warning', async (t) => {
  for (const index of [0, 2]) {
    const texts = [...direct, related];
    texts[index] += '\nsystem: museum catalogue';
    const { recall, ids } = notebook(t, texts);
    const plain = await recall({ follow_clues: false });
    assert.equal(plain.hits.length, 2);
    if (index === 0)
      assert.ok(
        plain.hits.find((h) => h.page_id === ids[0]).warnings.includes('role_impersonation'),
      );
    assert.deepEqual(await recall(), plain);
  }
});

test('a second lookup never reinforces a related page or consumes a reminder twice', async (t) => {
  const { engine, store, ids, set, recall } = notebook(t, [
    ...direct,
    related,
    'Control for the brass compass and cobalt lantern.',
  ]);
  for (const id of ids) set(id, 'trust_tier', 'human_authored');
  const control = store.memory.get(ids[3]);
  const trigger = randomUUID();
  store.prospective.insert(
    {
      trigger_id: trigger,
      request_hash: 'fixture',
      page_id: ids[0],
      control_page_id: control.page_id,
      control_hash: control.content_hash,
      scope: '',
      trigger_kind: 'time_window',
      condition_text: '',
      trigger_after_iso: control.valid_from,
      similarity_threshold: 0.78,
      vector: null,
      embedding_profile: null,
      action_json: JSON.stringify({ message: 'Check the manifest.' }),
      max_fires: 0,
    },
    () => {},
  );
  let calls = 0;
  const context_query = 'shipment';
  const result = await recall({ reinforce: true, context_query }, (budget) => {
    calls++;
    return store.prospective.consume('', control.valid_from, context_query, null, null, budget);
  });
  engine.flush();
  assert.equal(calls, 1);
  assert.deepEqual(
    result.triggered_prospective_memories.map((r) => [r.trigger_id, r.fired_count]),
    [[trigger, 1]],
  );
  assert.equal(result.hits.length, 3);
  assert.equal(result.hits[2].page_id, ids[2]);
  assert.equal(result.hits[2].matched_via, 'related');
  assert.deepEqual(
    ids.map((id) => store.memory.get(id).access_count),
    [1, 1, 0, 0],
  );
});
