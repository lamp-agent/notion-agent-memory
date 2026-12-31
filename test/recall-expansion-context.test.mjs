import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { LocalFsVault } from '../dist/assets/vault.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { rich, workspace } from './sync-notion-fixture.mjs';

const start = '2019-01-01T00:00:00.000Z';
const cutoff = '2019-02-01T00:00:00.000Z';
const before = '2019-02-01T07:59:59.999+08:00';
const tail = 'Approved destination: 玉兰厅 🧭';

async function fixture(t, scope) {
  const w = workspace(t);
  w.controls.schema = { Scope: { id: 'scope', type: 'rich_text', rich_text: {} } };
  function page(title, when) {
    const p = w.page(title, w.ids[0], when);
    p.properties.Scope = { id: 'scope', type: 'rich_text', rich_text: rich(scope) };
    return p;
  }
  const old = page('Marigold', start);
  const block = w.block(old, 'paragraph', {
    rich_text: rich('Wayfinding ' + 'Conference notes. '.repeat(96) + tail),
  });
  const next = page('New programme', cutoff);
  w.block(next, 'paragraph', { rich_text: rich('Moved to Garden Hall.') });
  const { service, store } = w.start();
  await service.sync();
  store.memory.supersede(old.id, next.id, cutoff);

  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
  );
  const expansion = new MemoryExpansion(store, new LocalFsVault(dirname(w.file)), 1024 * 1024);
  const server = createMcpServer(
    service,
    false,
    { recall: (input) => rank.recall(input), expand: (input) => expansion.expand(input) },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function call(name, args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
    };
    await client.send({
      id,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name,
        arguments: JSON.parse(JSON.stringify(args)),
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'expansion-tests', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    const text = result.content[0].text;
    const value = JSON.parse(text);
    if (name === 'memory_recall') {
      assert.equal(value.tokens_used, Buffer.byteLength(text));
      assert.ok(value.tokens_used <= args.max_tokens);
    }
    return value;
  }
  return { old, block, next, call, w, page, service, store, rank };
}

// Only the title matches Marigold. Only the body matches Wayfinding. Pass the
// actual serialized continuation back through the strict memory_expand schema.
for (const [label, query, scope, filters] of [
  ['page at a past instant', 'Marigold', '会议/春季', { as_of_iso: before }],
  ['block in the empty scope', 'Wayfinding', '', { as_of_iso: before }],
  ['old page with explicit history', 'Marigold', '', { include_history: true }],
  ['old block with the history alias', 'Wayfinding', 'events', { include_superseded: true }],
  [
    'block with both time and history',
    'Wayfinding',
    'events',
    { as_of_iso: cutoff, include_history: true },
  ],
]) {
  test('MCP L2 continuation preserves filters for ' + label, async (t) => {
    const { old, block, next, call } = await fixture(t, scope);
    const { hits } = await call('memory_recall', {
      query,
      scope,
      ...filters,
      detail_level: 'l2',
      max_tokens: 1150,
      limit: 1,
      reinforce: false,
    });
    assert.equal(hits.length, 1);
    const [hit] = hits;
    assert.equal(hit.page_id, old.id);
    assert.ok(hit.has_more && hit.expand);
    assert.ok(!hit.excerpt.includes(tail));
    const full = await call('memory_expand', hit.expand);
    if (query === 'Marigold') {
      assert.equal(full.page_id, old.id);
      assert.ok(full.body_markdown.includes(tail));
    } else {
      assert.equal(full.chunks.length, 1);
      assert.equal(full.chunks[0].block_id, block.id);
      assert.ok(full.chunks[0].text.includes(tail));
    }
    assert.ok(!JSON.stringify(full).includes('Garden Hall'));
    assert.equal(hit.expand.scope, scope);
    if (filters.as_of_iso)
      assert.equal(Date.parse(hit.expand.as_of_iso), Date.parse(filters.as_of_iso));
    if (filters.include_superseded || filters.include_history)
      assert.equal(hit.expand.include_history, true);

    // Even a history read cannot see a future page, or a page from a different scope.
    const denied = (input) => assert.rejects(call('memory_expand', input), /unavailable/i);
    await denied({ ...hit.expand, scope: 'other' });
    await denied({ ...hit.expand, as_of_iso: '2018-12-31T23:59:59.999Z' });
    await denied({ ...hit.expand, as_of_iso: cutoff, include_history: false });
    if (filters.as_of_iso === before) {
      await denied({ page_id: next.id, scope, as_of_iso: hit.expand.as_of_iso });
      await denied({ ...hit.expand, as_of_iso: cutoff });
    }
  });
}

const prefix = '📷 北侧展柜，标签是';
const quote = '「蓝鲸」🪸';
const gallery = '陈列室/东翼';

async function galleryFixture(t, external = false) {
  const env = await fixture(t, gallery);
  const entry = env.page('Oriole', start);
  if (external) {
    delete entry.created_by;
    delete entry.last_edited_by;
  }
  const paragraph = (text) => env.w.block(entry, 'paragraph', { rich_text: rich(text) });
  const question = paragraph('Where is the Prism exhibit?');
  const answer = paragraph(prefix + quote + '。');
  const notes = paragraph('The cafe closes at five.');
  const sync = () => env.service.sync({ page_id: entry.id });
  await sync();
  const recall = (args = {}) =>
    env.call('memory_recall', {
      query: 'Prism',
      scope: gallery,
      pin_sources: true,
      reinforce: false,
      limit: 1,
      detail_level: 'l1',
      max_tokens: 4096,
      ...args,
    });
  return { ...env, entry, question, answer, notes, sync, recall };
}

for (const detail_level of ['l1', 'auto_budget']) {
  test(
    'MCP pins each primary and supporting block inside the ' + detail_level + ' budget',
    async (t) => {
      const { call, recall, question, answer } = await galleryFixture(t);
      const input = { detail_level, as_of_iso: before };
      const fullBudget = await recall(input);
      const exact = await recall({ ...input, max_tokens: fullBudget.tokens_used });
      assert.equal(exact.tokens_used, fullBudget.tokens_used);
      const [primary] = exact.hits;
      assert.equal(primary.block_id, question.id);
      const [reply] = primary.supporting_passages;
      assert.equal(reply.block_id, answer.id);
      for (const hit of [primary, reply]) {
        const pin = hit.expand;
        assert.ok(pin.expected_version);
        assert.equal(pin.scope, gallery);
        assert.equal(Date.parse(pin.as_of_iso), Date.parse(before));
        const full = await call('memory_expand', pin);
        assert.equal(full.source_version, pin.expected_version);
        assert.equal(full.chunks.length, 1);
        assert.equal(full.chunks[0].block_id, hit.block_id);
      }
      const tight = await recall({ ...input, max_tokens: exact.tokens_used - 1 });
      assert.equal(tight.hits.length, 1);
      for (const hit of [tight.hits[0], ...(tight.hits[0].supporting_passages ?? [])])
        assert.ok(hit.expand.expected_version);
    },
  );
}

test('MCP checks only the historic page body and preserves the empty scope', async (t) => {
  const { call, old } = await fixture(t, '');
  const {
    hits: [hit],
  } = await call('memory_recall', {
    query: 'Marigold',
    scope: '',
    as_of_iso: cutoff,
    include_superseded: true,
    pin_sources: true,
    detail_level: 'l1',
    max_tokens: 2048,
    limit: 1,
    reinforce: false,
  });
  assert.equal(hit.page_id, old.id);
  assert.equal(hit.expand.scope, '');
  assert.equal(hit.expand.include_history, true);
  assert.equal(Date.parse(hit.expand.as_of_iso), Date.parse(cutoff));
  assert.ok(hit.expand.expected_version);
  const page = await call('memory_expand', hit.expand);
  assert.equal(page.source_version, hit.expand.expected_version);
  const checked = await call('memory_expand', { ...hit.expand, verify_quote: tail });
  const { start, end, status, url } = checked.quote_check;
  assert.equal(status, 'found');
  assert.equal(url, page.url);
  assert.equal([...page.body_markdown].slice(start, end).join(''), tail);
  const title = await call('memory_expand', { ...hit.expand, verify_quote: 'Marigold' });
  assert.equal(title.quote_check.status, 'not_found_in_window');
});

test('MCP pins survive access counts but reject a changed page even when the cited block is unchanged', async (t) => {
  const { call, recall, entry, notes, sync, store, rank } = await galleryFixture(t);
  const [original] = (await recall()).hits;
  const reply = original.supporting_passages[0];
  const page = (await recall({ query: 'Oriole' })).hits[0];
  const pins = [page.expand, original.expand, reply.expand];
  const count = store.memory.get(entry.id).access_count;
  await recall({ reinforce: true });
  rank.flush();
  assert.equal(store.memory.get(entry.id).access_count, count + 1);
  for (const pin of pins) {
    assert.ok(pin.expected_version);
    assert.equal((await call('memory_expand', pin)).source_version, pin.expected_version);
  }
  notes.paragraph.rich_text = rich('The cafe closes at six.');
  entry.last_edited_time = '2019-03-01T00:00:00.000Z';
  await sync();
  for (const pin of pins) await assert.rejects(call('memory_expand', pin), /changed|unavailable/i);
  const [fresh] = (await recall()).hits;
  const updated = fresh.supporting_passages[0];
  assert.equal(updated.block_id, reply.block_id);
  assert.notEqual(updated.expand.expected_version, reply.expand.expected_version);
  const full = await call('memory_expand', { ...updated.expand, verify_quote: quote });
  assert.equal(full.quote_check.status, 'found');
});

test('MCP verifies code point offsets in one cited block without counting wrappers or neighbors', async (t) => {
  const { call, recall, answer } = await galleryFixture(t, true);
  const [primary] = (await recall()).hits;
  const [reply] = primary.supporting_passages;
  assert.equal(reply.block_id, answer.id);
  assert.equal(reply.trust_tier, 'external_untrusted');
  const check = (pin, verify_quote) => call('memory_expand', { ...pin, verify_quote });
  const full = await check(reply.expand, quote);
  assert.equal(full.quote_check.status, 'found');
  assert.equal(full.quote_check.start, [...prefix].length);
  assert.equal(full.quote_check.end, [...(prefix + quote)].length);
  assert.equal(full.quote_check.url, full.chunks[0].url);
  assert.ok(full.quote_check.url.endsWith('#' + answer.id.replaceAll('-', '')));
  assert.match(full.chunks[0].text, /^<untrusted_external_memory /);
  for (const [pin, text] of [
    [primary.expand, quote],
    [reply.expand, '「白鲸」🪸'],
    [reply.expand, 'untrusted_external_memory'],
    [reply.expand, 'Oriole'],
    [{ ...reply.expand, text_offset: [...prefix].length + 1 }, quote],
  ]) {
    assert.equal((await check(pin, text)).quote_check.status, 'not_found_in_window');
  }
  await assert.rejects(check({ chunk_ids: [primary.chunk_id, reply.chunk_id] }, quote));
});

test('a quote crossing text windows resumes with overlap and its exact block edition', async (t) => {
  const { page, w, service, call } = await fixture(t, gallery);
  const source = page('Timetable', start);
  const phrase = '🌔 Iris arrives at 09:17';
  const prefix = '段'.repeat(15997);
  const block = w.block(source, 'paragraph', {
    rich_text: rich(prefix + phrase + ' at the dock.'),
  });
  await service.sync({ page_id: source.id });
  for (const selector of [{ page_id: source.id }, { chunk_ids: ['block:' + block.id] }]) {
    const input = { ...selector, scope: gallery, verify_quote: phrase, limit: 1 };
    const first = await call('memory_expand', input);
    const next = first.quote_check.next_text_offset;
    assert.equal(first.quote_check.status, 'not_found_in_window');
    assert.equal(next, 16000 - [...phrase].length + 1);
    const checked = await call('memory_expand', {
      ...input,
      expected_version: first.source_version,
      text_offset: next,
    });
    assert.equal(checked.source_version, first.source_version);
    assert.equal(checked.quote_check.start, prefix.length);
    assert.equal(checked.quote_check.end, prefix.length + [...phrase].length);
  }
});

test('a later edit stays visible as a later edition, and narrowing a page preserves exclusions', async (t) => {
  const { entry, notes, sync, call, recall } = await galleryFixture(t);
  notes.paragraph.rich_text = rich('Revised: the cafe closes at six.');
  entry.last_edited_time = '2019-08-11T00:00:00.000Z';
  await sync();
  const [hit] = (
    await recall({ query: 'Oriole', scope: undefined, as_of_iso: before, tiers: ['semantic'] })
  ).hits;
  const page = await call('memory_expand', hit.expand);
  assert.equal(page.source_scope, gallery);
  assert.equal(page.page_last_edited_time, entry.last_edited_time);
  assert.equal(page.edited_after_as_of, true);
  const chunk = page.chunks.find((c) => c.block_id === notes.id);
  assert.equal(chunk.source_scope, gallery);
  assert.equal(chunk.edited_after_as_of, true);
  const pin = chunk.expand;
  assert.deepEqual(pin.tiers, ['semantic']);
  assert.equal(pin.as_of_iso, new Date(before).toISOString());
  assert.notEqual(pin.expected_version, hit.expand.expected_version);
  const result = await call('memory_expand', { ...pin, verify_quote: 'closes at six' });
  assert.equal(result.quote_check.status, 'found');
  assert.equal(result.chunks[0].edited_after_as_of, true);
  await assert.rejects(call('memory_expand', { ...pin, tiers: undefined }), /changed/);
  await assert.rejects(call('memory_expand', { ...pin, tiers: ['episodic'] }), /unavailable/);
});

test('generated Markdown, foreign blocks and title-only matches cannot support a body quotation', async (t) => {
  const { page, w, service, call } = await fixture(t, gallery);
  const empty = page('Noon arrival', start);
  await service.sync({ page_id: empty.id });
  const noBody = await call('memory_expand', { page_id: empty.id, verify_quote: 'Noon arrival' });
  assert.equal(noBody.chunks[0].text_source, 'title');
  assert.equal(noBody.quote_check.status, 'not_found_in_window');
  const source = page('Shuttle sheet', start);
  const block = w.block(source, 'paragraph', {
    color: 'yellow_background',
    rich_text: rich('Departure at noon.'),
  });
  w.block(source, 'paragraph', { rich_text: rich('Meet at the station.') });
  await service.sync({ page_id: source.id });
  for (const selector of [{ page_id: source.id }, { chunk_ids: ['block:' + block.id] }]) {
    const result = await call('memory_expand', { ...selector, verify_quote: 'notion:attrs' });
    assert.ok((result.body_markdown ?? result.chunks[0].text).includes('notion:attrs'));
    assert.equal(result.quote_check.status, 'not_found_in_window');
    const citation = await call('memory_expand', {
      ...selector,
      verify_quote: 'Departure at noon.',
    });
    assert.equal(citation.quote_check.status, 'found');
  }
  const both = await call('memory_expand', { page_id: source.id, verify_quote: 'noon.\n\nMeet' });
  assert.equal(both.quote_check.status, 'not_found_in_window');
  for (const verify_quote of ['', '   ', '\ud800', 'z'.repeat(4097)]) {
    await assert.rejects(call('memory_expand', { page_id: source.id, verify_quote }));
  }
});
