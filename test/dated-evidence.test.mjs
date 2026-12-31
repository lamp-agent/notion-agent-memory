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

// The event, validity interval, edit and question are deliberately different.
// Converting the event to UTC would even change its calendar day.
const event = '2020-03-01T00:05:00.000+08:00';
const day = '2020-02-29';
const from = '2020-04-01T00:00:00.000Z';
const until = '2020-05-01T00:00:00.000Z';
const edited = '2020-06-01T00:00:00.000Z';
const quote = '海岸馆 🐚 shelf B9';
const date = (id, start) => ({
  id,
  type: 'date',
  date: start === null ? null : { start, end: null, time_zone: null },
});
const occurrence = (start) => ({ 'Occurred At': date('event', start) });

async function fixture(t, columns = { 'Occurred At': { id: 'event', type: 'date', date: {} } }) {
  const w = workspace(t);
  w.controls.schema = {
    'Valid From': { id: 'from', type: 'date', date: {} },
    'Valid Until': { id: 'until', type: 'date', date: {} },
    ...columns,
  };
  function page(title, properties, ...texts) {
    const p = w.page(title, w.ids[0], edited);
    p.created_time = '2020-03-19T15:22:00.000Z';
    Object.assign(p.properties, { 'Valid From': date('from', from), ...properties });
    const blocks = texts.map((text) => w.block(p, 'paragraph', { rich_text: rich(text) }));
    return { p, blocks };
  }
  const { service, store } = w.start();
  const now = () => Date.parse('2024-01-01T00:00:00.000Z');
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now),
    { now },
  );
  const expansion = new MemoryExpansion(store, new LocalFsVault(dirname(w.file)), 1024 * 1024);
  const server = createMcpServer(
    service,
    false,
    {
      recall: (input) => rank.recall(input),
      expand: (input) => expansion.expand(input),
    },
    { toolset: 'minimal', projects: { mode: 'legacy' } },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let sequence = 0;
  async function rpc(method, name, args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
    };
    await client.send({
      id,
      jsonrpc: '2.0',
      method,
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'dated-evidence', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    return result;
  }
  async function recall(options = {}) {
    const args = { query: 'Tern', pin_sources: 'compact', reinforce: false, ...options };
    const { content } = await rpc('tools/call', 'memory_recall', args);
    const value = JSON.parse(content[0].text);
    assert.equal(value.tokens_used, Buffer.byteLength(content[0].text));
    assert.ok(
      value.tokens_used <=
        (args.max_tokens ?? (args.detail_level === 'auto_budget' ? 2000 : Infinity)),
    );
    return value;
  }
  async function expand(args) {
    const { content } = await rpc('tools/call', 'memory_expand', args);
    return JSON.parse(content[0].text);
  }
  const ask = (args) => rpc('prompts/get', 'answer-from-memory', args);
  const sync = (p) => (p ? service.sync({ page_id: p.id }) : service.sync());
  return { page, recall, expand, ask, sync };
}

async function ledger(t) {
  const env = await fixture(t);
  const entry = env.page('Almanac', occurrence(event), 'Where is the Tern ledger?', quote);
  const other = env.page('Notebook', occurrence(day), 'The Kestrel ledger is on the desk.');
  await env.sync();
  return { ...env, entry, other };
}

function undated(item) {
  assert.ok(!Object.hasOwn(item, 'source_occurred_at'));
}

test('source time is opt-in on every primary, with no copy on supporting passages', async (t) => {
  const { recall, entry, other } = await ledger(t);
  const plain = await recall();
  undated(plain.hits[0]);
  assert.deepEqual(await recall({ include_source_time: false }), plain);
  await assert.rejects(recall({ include_source_time: 'true' }));
  const dates = new Map([
    [entry.p.id, event],
    [other.p.id, day],
  ]);
  for (const pin_sources of [false, true, 'compact']) {
    for (const detail_level of ['l0', 'l1', 'l2', 'auto_budget']) {
      for (const budget of [{}, { max_tokens: 4096 }]) {
        const options = { query: 'ledger', detail_level, pin_sources, ...budget };
        const legacy = await recall(options);
        const dated = await recall({ ...options, include_source_time: true });
        assert.equal(dated.hits.length, 2);
        for (const hit of legacy.hits) undated(hit);
        for (const hit of dated.hits) {
          assert.ok(dates.has(hit.page_id));
          assert.equal(hit.source_occurred_at, dates.get(hit.page_id));
          for (const support of hit.supporting_passages ?? []) undated(support);
        }
      }
    }
  }
  const [hit] = (await recall({ include_source_time: true })).hits;
  assert.equal(hit.source_occurred_at, event);
  const [support] = hit.supporting_passages;
  assert.ok(support.excerpt.includes(quote));
  undated(support);
  assert.deepEqual(hit.expand, plain.hits[0].expand);
});

test('page and block expansion always expose their own native dates outside quote text', async (t) => {
  const { recall, expand, entry, other } = await ledger(t);
  const [title] = (await recall({ query: 'Almanac' })).hits;
  const [primary] = (await recall()).hits;
  const [reply] = primary.supporting_passages;
  const page = await expand(title.expand);
  assert.equal(page.page_id, entry.p.id);
  assert.equal(page.source_occurred_at, event);
  assert.equal(page.page_last_edited_time, edited);
  assert.equal(page.valid_from, from);
  assert.ok(page.chunks.length >= 2);
  for (const chunk of page.chunks) assert.equal(chunk.source_occurred_at, event);
  for (const pin of [title.expand, primary.expand, reply.expand]) {
    const checked = await expand({ ...pin, verify_quote: event });
    assert.equal(checked.source_version, pin.expected_version);
    assert.equal(checked.quote_check.status, 'not_found_in_window');
    for (const chunk of checked.chunks) assert.equal(chunk.source_occurred_at, event);
  }
  const body = await expand({ ...reply.expand, verify_quote: quote });
  assert.equal(body.quote_check.status, 'found');
  assert.equal(body.quote_check.start, 0);
  const mixed = await expand({
    chunk_ids: [other.blocks[0], entry.blocks[1]].map((b) => 'block:' + b.id),
  });
  assert.deepEqual(
    new Map(mixed.chunks.map((c) => [c.block_id, c.source_occurred_at])),
    new Map([
      [other.blocks[0].id, day],
      [entry.blocks[1].id, event],
    ]),
  );
  assert.equal((await expand({ page_id: other.p.id })).source_occurred_at, day);
});

test('batch checks retain each source date and reject the whole request after a date edit', async (t) => {
  const { recall, expand, entry, other, sync } = await ledger(t);
  const { hits } = await recall({
    query: 'ledger',
    scope: '',
    as_of_iso: from,
    pin_sources: 'grouped',
    detail_level: 'auto_budget',
    max_tokens: 4096,
  });
  const notebook = hits.find((h) => h.page_id === other.p.id).expand;
  const almanac = hits.find((h) => h.page_id === entry.p.id).expand;
  const chunk_id = 'block:' + entry.blocks[1].id;
  const first = { expand: notebook, quotes: [{ chunk_id: notebook.chunk_ids[0], quote: 'desk' }] };
  const second = {
    expand: almanac,
    quotes: [
      { chunk_id, quote: event },
      { chunk_id, quote: 'shelf B9', text_offset: 6 },
    ],
  };
  const request = { verify_quotes: [first, second] };
  const { quote_checks } = await expand(request);
  assert.deepEqual(
    quote_checks.map(({ chunk, quote_check, text_offset }) => [
      chunk.source_occurred_at,
      quote_check.status,
      text_offset,
    ]),
    [
      [day, 'found', 0],
      [event, 'not_found_in_window', 0],
      [event, 'found', 6],
    ],
  );
  const last = quote_checks[2];
  assert.equal(last.quote_check.start, 6);
  assert.equal(last.chunk.text, 'shelf B9');
  assert.equal(last.chunk.edited_after_as_of, true);
  assert.equal(last.chunk.expand.as_of_iso, from);
  assert.equal(last.chunk.expand.scope, '');
  assert.deepEqual(last.chunk.expand.chunk_ids, [chunk_id]);
  assert.notEqual(last.chunk.expand.expected_version, almanac.expected_version);

  for (const override of [{ scope: 'elsewhere' }, { chunk_ids: almanac.chunk_ids.toReversed() }]) {
    const altered = { ...second, expand: { ...almanac, ...override } };
    await assert.rejects(expand({ verify_quotes: [first, altered] }), /unavailable|changed/i);
  }
  Object.assign(entry.p.properties, occurrence(day));
  entry.p.last_edited_time = '2020-07-01T00:00:00.000Z';
  await sync(entry.p);
  await assert.rejects(expand(request), /unavailable|changed/i);
  assert.deepEqual((await expand({ verify_quotes: [first] })).quote_checks, [quote_checks[0]]);
});

test('MCP requires exclusive, pinned chunk requests and caps quotes across groups', async (t) => {
  const { recall, expand } = await ledger(t);
  const [title] = (await recall({ query: 'Almanac' })).hits;
  const [main] = (await recall()).hits;
  const [reply] = main.supporting_passages;
  const item = { chunk_id: reply.expand.chunk_ids[0], quote };
  const group = { expand: reply.expand, quotes: [item] };
  for (const bad of [
    { ...group, expand: title.expand },
    { ...group, expand: { chunk_ids: reply.expand.chunk_ids } },
    { ...group, expand: main.expand },
    { ...group, quotes: [] },
    { ...group, quotes: [{ ...item, text_offset: -1 }] },
    { ...group, quotes: [{ ...item, quote: '  ' }] },
  ])
    await assert.rejects(expand({ verify_quotes: [bad] }));
  for (const extra of [{ verify_quote: quote }, { offset: 0 }, reply.expand]) {
    await assert.rejects(expand({ verify_quotes: [group], ...extra }));
  }
  const first = {
    expand: main.expand,
    quotes: [{ chunk_id: main.expand.chunk_ids[0], quote: 'Tern' }],
  };
  const many = (n) => ({ ...group, quotes: Array(n).fill(item) });
  assert.equal((await expand({ verify_quotes: [first, many(15)] })).quote_checks.length, 16);
  await assert.rejects(expand({ verify_quotes: [first, many(16)] }));
});

test('missing, cleared or invalid event properties never borrow a creation, edit or validity date', async (t) => {
  const { page, sync, recall, expand } = await fixture(t);
  const cases = [
    {},
    occurrence(null),
    occurrence('2021-02-29'),
    occurrence('2020-02-29T23:00:00'),
    occurrence('2020-02-29T10:30:00+26:00'),
  ];
  const rows = cases.map((properties, i) =>
    page('Journal ' + i, properties, 'Undated specimen ' + i),
  );
  await sync();
  const { hits } = await recall({ query: 'Undated', include_source_time: true });
  assert.deepEqual(new Set(hits.map((h) => h.page_id)), new Set(rows.map((r) => r.p.id)));
  for (const hit of hits) {
    undated(hit);
    const full = await expand({ page_id: hit.page_id });
    undated(full);
    assert.ok(full.chunks.length);
    full.chunks.forEach(undated);
    (await expand(hit.expand)).chunks.forEach(undated);
  }
});

test('ambiguous Occurred At columns do not attest a date', async (t) => {
  const { page, sync, recall, expand } = await fixture(t, {
    'Occurred At': { id: 'event', type: 'date', date: {} },
    'OCCURRED AT': { id: 'second', type: 'date', date: {} },
  });
  const { p } = page(
    'Almanac',
    { ...occurrence(event), 'OCCURRED AT': date('second', day) },
    'Tern census',
  );
  await sync();
  const [hit] = (await recall({ include_source_time: true })).hits;
  undated(hit);
  const full = await expand({ page_id: p.id });
  undated(full);
  full.chunks.forEach(undated);
});

test('a text column named Occurred At and a different native date do not supply an event', async (t) => {
  const { page, sync, recall, expand } = await fixture(t, {
    'Occurred At': { id: 'event', type: 'rich_text', rich_text: {} },
    Deadline: { id: 'deadline', type: 'date', date: {} },
  });
  const { p } = page(
    'Almanac',
    {
      'Occurred At': { id: 'event', type: 'rich_text', rich_text: rich(event) },
      Deadline: date('deadline', day),
    },
    'Tern census',
  );
  await sync();
  const [hit] = (await recall({ include_source_time: true })).hits;
  undated(hit);
  const full = await expand({ page_id: p.id });
  undated(full);
  full.chunks.forEach(undated);
});

test('native date edits and clearing invalidate old page and block pins without a text change', async (t) => {
  const {
    entry: { p },
    recall,
    expand,
    sync,
  } = await ledger(t);
  const read = async () => {
    const [title] = (await recall({ query: 'Almanac', include_source_time: true })).hits;
    const [block] = (await recall({ include_source_time: true })).hits;
    return [title, block];
  };
  let previous = await read();
  // A new edit can retain the date, use a different offset for the same
  // instant, or remove the event entirely.
  for (const [start, revision] of [
    [event, '2020-06-20T00:00:00.000Z'],
    [new Date(event).toISOString(), '2020-07-01T00:00:00.000Z'],
    [null, '2020-08-01T00:00:00.000Z'],
  ]) {
    Object.assign(p.properties, occurrence(start));
    p.last_edited_time = revision;
    await sync(p);
    for (const hit of previous) await assert.rejects(expand(hit.expand), /changed|unavailable/i);
    const current = await read();
    for (const hit of current) {
      const full = await expand(hit.expand);
      assert.equal(full.source_version, hit.expand.expected_version);
      for (const item of [hit, ...full.chunks, ...(full.page_id ? [full] : [])]) {
        if (start === null) undated(item);
        else assert.equal(item.source_occurred_at, start);
      }
    }
    previous = current;
  }
});

test('the timestamp is charged before admitting a primary or its supporting block', async (t) => {
  const { recall, expand } = await ledger(t);
  const args = { detail_level: 'l1', include_source_time: true };
  const pair = await recall({ ...args, max_tokens: 4096 });
  assert.equal(pair.hits[0].supporting_passages.length, 1);
  assert.deepEqual(await recall({ ...args, max_tokens: pair.tokens_used }), pair);
  const tight = await recall({ ...args, max_tokens: pair.tokens_used - 1 });
  assert.equal(tight.hits.length, 1);
  assert.ok(!tight.hits[0].supporting_passages?.length);
  assert.equal(tight.hits[0].source_occurred_at, event);
  const budget = tight.tokens_used - 1;
  const omitted = await recall({ ...args, max_tokens: budget });
  assert.equal(omitted.omitted_hits, 1);
  assert.deepEqual(omitted.hits, []);
  const [without] = (await recall({ detail_level: 'l1', max_tokens: budget })).hits;
  assert.equal(without.page_id, pair.hits[0].page_id);
  assert.equal((await expand(without.expand)).chunks[0].source_occurred_at, event);
});

test('an L2 fallback keeps the original local date through the continuation', async (t) => {
  const { page, sync, recall, expand } = await fixture(t);
  page('Almanac', occurrence(day), 'Reading notes. '.repeat(130) + quote);
  await sync();
  const [hit] = (
    await recall({
      query: 'Almanac',
      detail_level: 'l2',
      include_source_time: true,
      max_tokens: 980,
    })
  ).hits;
  assert.equal(hit.has_more, true);
  assert.equal(hit.source_occurred_at, day);
  assert.ok(!hit.excerpt.includes(quote));
  const full = await expand(hit.expand);
  assert.equal(full.source_version, hit.expand.expected_version);
  assert.equal(full.source_occurred_at, day);
  assert.ok(full.body_markdown.includes(quote));
});

test('asked_at anchors the question independently of as_of_iso and source validity', async (t) => {
  const { page, sync, recall, expand, ask } = await fixture(t);
  const { p } = page(
    'Seasonal ledger',
    { ...occurrence(event), 'Valid Until': date('until', until) },
    'Tern census by the pier.',
  );
  await sync();
  const query = { question: 'Tern', scope: '' };
  const asked_at = '2020-04-12T23:30:00-07:00';
  const historic = { ...query, asked_at: '2022-12-28T13:00:00+08:00', as_of_iso: asked_at };
  const result = async (args) => {
    const { messages } = await ask(args);
    assert.deepEqual(JSON.parse(messages[1].content.text), args);
    return JSON.parse(messages[2].content.text).evidence.hits;
  };
  assert.deepEqual(await result({ ...query, asked_at }), []);
  const [hit] = await result(historic);
  assert.equal(hit.page_id, p.id);
  assert.equal(hit.source_occurred_at, event);
  assert.equal(Date.parse(hit.expand.as_of_iso), Date.parse(historic.as_of_iso));
  assert.ok(!Object.hasOwn(hit.expand, 'asked_at'));
  const [noAnchor] = await result({ ...query, as_of_iso: asked_at });
  assert.deepEqual(noAnchor, hit);
  const [chunk] = (await expand(hit.expand)).chunks;
  assert.equal(chunk.source_occurred_at, event);
  assert.equal(chunk.valid_from, from);
  assert.equal(chunk.valid_until, until);
  assert.equal(chunk.edited_after_as_of, true);
  const filtered = (options) => recall({ include_source_time: true, ...options });
  assert.deepEqual((await filtered({ as_of_iso: event, include_history: true })).hits, []);
  assert.equal((await filtered({ as_of_iso: from })).hits[0].source_occurred_at, event);
  assert.deepEqual((await filtered({ as_of_iso: until })).hits, []);
  assert.equal(
    (await filtered({ as_of_iso: until, include_history: true })).hits[0].source_occurred_at,
    event,
  );
  for (const value of ['yesterday', '2020-04-12', '2020-04-12T23:30:00']) {
    await assert.rejects(ask({ ...query, asked_at: value }));
  }
});

test('only a dated compact auto preview replaces an exact short overview with its pinned text', async (t) => {
  const { page, sync, recall, expand } = await fixture(t);
  const entries = [
    'Tern census moved to the east hide.',
    'Tern volunteers should bring a blue notebook.',
  ];
  const { blocks } = page('Field journal', occurrence(event), ...entries);
  page('Undated journal', {}, 'Wren census is at noon.', 'Wren volunteers meet at the bridge.');
  await sync();
  const options = { detail_level: 'auto_budget', include_source_time: true, max_tokens: 4096 };
  const preview = await recall(options);
  const [main] = preview.hits;
  const [extra] = main.supporting_passages;
  const i = blocks.findIndex((b) => 'block:' + b.id === extra.expand.chunk_ids[0]);
  assert.ok(i >= 0);
  assert.equal(main.source_occurred_at, event);
  undated(extra);
  assert.equal(extra.detail_level, 'l2');
  assert.equal(extra.excerpt, entries[i]);
  const full = await expand(extra.expand);
  assert.equal(full.source_version, extra.expand.expected_version);
  assert.equal(full.chunks[0].block_id, blocks[i].id);
  assert.equal(full.chunks[0].source_occurred_at, event);
  assert.equal(full.chunks[0].text, extra.excerpt);
  assert.deepEqual(await recall({ ...options, max_tokens: preview.tokens_used }), preview);
  for (const override of [
    { detail_level: 'l1' },
    { include_source_time: false },
    { pin_sources: true },
    { pin_sources: false },
  ]) {
    const [hit] = (await recall({ ...options, ...override })).hits;
    const [support] = hit.supporting_passages;
    assert.equal(support.detail_level, 'l1');
    assert.equal(support.excerpt, '[text] ' + entries[i] + '\n#' + blocks[i].id);
    if (override.pin_sources !== false) assert.deepEqual(support.expand, extra.expand);
  }
  const [undatedHit] = (await recall({ ...options, query: 'Wren' })).hits;
  undated(undatedHit);
  assert.equal(undatedHit.supporting_passages[0].detail_level, 'l1');
});

test('a tight dated auto preview keeps the match inside shortened English and Chinese fragments', async (t) => {
  const { page, sync, recall, expand } = await fixture(t);
  const samples = [
    ['Sandpiper', 'Morning field observations. '.repeat(33), ' met at the willow hide. ', 32],
    ['银杏湾', '今天整理观鸟笔记。'.repeat(51), '的栈桥改到东边了。', 12],
  ];
  for (const [query, prefix, suffix] of samples)
    page('Log', occurrence(day), prefix + query + suffix.repeat(50));
  await sync();
  for (const [query, prefix, suffix, width] of samples) {
    const options = { query, include_source_time: true };
    const original = await recall({ ...options, detail_level: 'l0' });
    const [base] = original.hits;
    assert.ok(base.excerpt.includes(query));
    assert.ok(!base.excerpt.includes(prefix));
    // One byte below the price of the ordinary L0 header. A full paragraph
    // and its L1 overview are both too large to fit this budget.
    const [hit] = (
      await recall({
        ...options,
        detail_level: 'auto_budget',
        max_tokens: original.tokens_used - 1,
      })
    ).hits;
    assert.equal(hit.detail_level, 'l0');
    assert.equal(hit.source_occurred_at, day);
    assert.deepEqual(hit.expand, base.expand);
    assert.ok(hit.excerpt.length < base.excerpt.length);
    const fragment = hit.excerpt.replace(/^\[text\] /u, '').replace(/^…+|…+$/gu, '');
    assert.ok(fragment.includes(query));
    assert.ok(fragment.length <= width + 1 && fragment.length >= width - 2);
    const text = prefix + query + suffix.repeat(50);
    assert.ok(text.includes(fragment));
    const full = await expand({ ...hit.expand, verify_quote: query + suffix.trimEnd() });
    assert.equal(full.quote_check.status, 'found');
    assert.equal(full.chunks[0].text, text);
  }
});

test('complete short paragraphs survive a dated auto budget even when some stay at L0', async (t) => {
  const { page, sync, recall, expand } = await fixture(t);
  const originals = new Map();
  for (const text of [
    'Ibis volunteers meet behind the library on Tuesday.',
    'Ibis counts go in the narrow green notebook.',
    'Ibis 的观察记录交给周老师存档。',
    'Ibis 后山的观察点周五暂停开放。',
    'Ibis 借来的望远镜放在木柜第二层。',
  ]) {
    const { p } = page('Day book', occurrence(day), text);
    originals.set(p.id, text);
  }
  await sync();
  const args = { query: 'Ibis', include_source_time: true };
  const baseline = await recall({ ...args, detail_level: 'l0' });
  const { hits } = await recall({
    ...args,
    detail_level: 'auto_budget',
    max_tokens: baseline.tokens_used,
  });
  assert.equal(hits.length, originals.size);
  assert.ok(hits.some((hit) => hit.detail_level === 'l0'));
  for (const hit of hits) {
    const source = originals.get(hit.page_id);
    assert.ok(source && hit.excerpt.includes(source));
    assert.equal(hit.source_occurred_at, day);
    const checked = await expand({ ...hit.expand, verify_quote: source });
    assert.equal(checked.quote_check.status, 'found');
  }
});

test('the optional grouped answer prompt preserves source dates and distinguishes batch from narrow pins', async (t) => {
  const { ask, expand } = await ledger(t);
  const args = {
    question: 'Where is the Tern ledger?',
    scope: '',
    asked_at: '2025-07-08T12:30:00Z',
  };
  const plain = (await ask(args)).messages;
  const grouped = (await ask({ ...args, pin_sources: 'grouped' })).messages;
  assert.equal(grouped[1].content.text, plain[1].content.text);
  for (const messages of [plain, grouped]) {
    assert.match(messages[0].content.text, /\bverify_quotes\b/);
    assert.match(messages[0].content.text, /clipping ellipses/);
    assert.match(messages[0].content.text, /\bverify_quote\b/);
  }
  assert.match(grouped[0].content.text, /grouped_passages\[i\]/);
  assert.match(grouped[0].content.text, /chunks\[i\+1\]/);
  assert.deepEqual((await ask({ ...args, pin_sources: 'compact' })).messages, plain);
  const { evidence } = JSON.parse(grouped[2].content.text);
  const hit = evidence.hits.find((h) => h.grouped_passages?.length);
  assert.equal(hit.source_occurred_at, event);
  assert.equal(hit.expand.scope, '');
  const { chunks } = await expand(hit.expand);
  assert.equal(chunks.length, hit.grouped_passages.length + 1);
  const answer = chunks.find((c) => c.text.includes(quote));
  assert.equal(answer.source_occurred_at, event);
  assert.equal(
    (await expand({ ...answer.expand, verify_quote: quote })).quote_check.status,
    'found',
  );
  await assert.rejects(ask({ ...args, pin_sources: 'yes' }));
});
