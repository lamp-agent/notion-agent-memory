/** Measure reader outputs on fixed synthetic records via the real read-only MCP surface. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { normalizeId } from '../dist/domain/types.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { mapBlock, mapPage } from '../dist/notion/block-mapper.js';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';
import { buildDigest, runnerDigest, sha } from './evidence-utils.mjs';

const source = readFileSync(new URL('answer-cases.json', import.meta.url));
const fixture = JSON.parse(source);
const digest = (data) => sha(JSON.stringify(data));
const id = (key) => normalizeId(sha(key).slice(0, 32));
const options = ['preview', 'expanded'];

// Stable positional IDs. Keep question metadata and annotations outside the index.
function seed(store, pages) {
  const positions = new Map();
  store.bind(id('source'));
  for (const [i, page] of pages.entries()) {
    const pageId = id('page/' + i);
    const blocks = page.blocks.map((content, j) => {
      const blockId = id('block/' + i + '/' + j);
      const block = mapBlock(
        {
          id: blockId,
          type: 'paragraph',
          last_edited_time: page.from,
          paragraph: { rich_text: [{ type: 'text', text: { content }, plain_text: content }] },
        },
        pageId,
        null,
        j,
      ).block;
      positions.set(blockId, { page: page.id, block: j });
      return block;
    });
    const snapshot = mapPage(
      {
        id: pageId,
        created_time: page.from,
        last_edited_time: page.from,
        properties: {
          Name: { type: 'title', title: [{ plain_text: page.title }] },
          ...(page.external
            ? { 'Clipped from': { type: 'url', url: 'https://example.org/archive' } }
            : {}),
        },
      },
      id('source'),
      { title: 'Name' },
      blocks,
      [],
    );
    Object.assign(snapshot.source, {
      scope: page.scope,
      valid_from: page.from,
      valid_until: page.until ?? null,
      synced_at: page.from,
    });
    snapshot.authorship = { creator: 'person', editor: 'person', verifiedEdition: true };
    store.upsertPage(snapshot);
    const record = store.memory.get(pageId);
    assert.equal(record.trust_tier, page.external ? 'external_untrusted' : 'human_authored');
    assert.equal(Date.parse(record.valid_from), Date.parse(page.from));
    assert.equal(record.valid_until, page.until ? new Date(page.until).toISOString() : null);
  }
  return positions;
}

async function open(store) {
  const provider = { embeddingModel: null, rerankModel: null };
  const rank = new MemoryRanking(store, new HybridSearch(store, provider));
  const expansion = new MemoryExpansion(store, {}, 1024);
  const server = createMcpServer(
    {},
    false,
    {
      recall: (input) => rank.recall(input),
      expand: (input) => expansion.expand(input),
    },
    { toolset: 'minimal' },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  let sequence = 0;
  async function rpc(method, name, args) {
    const id = ++sequence;
    const reply = Promise.withResolvers();
    client.onmessage = (msg) => {
      if (msg.id === id) reply.resolve(msg);
    };
    await client.send({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'answer-eval', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const { result, error } = await reply.promise;
    if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
    return result;
  }
  const ask = async (args) =>
    (await rpc('prompts/get', 'answer-from-memory', args)).messages.map((m) => m.content.text);
  const expand = async (args) => {
    const full = JSON.parse((await rpc('tools/call', 'memory_expand', args)).content[0].text);
    assert.ok(args.expected_version && full.source_version === args.expected_version);
    return full;
  };
  return { ask, expand, close: () => server.close() };
}

function passages(hits) {
  return hits.flatMap((h) => [h, ...(h.supporting_passages ?? [])]);
}

async function collect(reader, { id, question, scope, as_of_iso, fields }, mode) {
  const request = { question, scope, as_of_iso };
  const messages = await reader.ask(request);
  const [instructions, query, reply] = messages;
  assert.deepEqual(JSON.parse(query), request);
  const { evidence } = JSON.parse(reply);
  assert.equal(evidence.tokens_used, Buffer.byteLength(JSON.stringify(evidence)));
  assert.ok(evidence.tokens_used <= 8192);
  const refs = new Map(),
    seen = new Set(),
    sources = [];
  const trace = {
    promptSha256: digest(messages),
    bytes: evidence.tokens_used,
    omitted: evidence.omitted_hits,
    expansions: [],
  };
  function append(pin, block, trust, text) {
    if (seen.has(pin.expected_version)) return;
    seen.add(pin.expected_version);
    const ref = 'S' + (1 + sources.length);
    refs.set(ref, { pin, block, text });
    sources.push({ ref, trust, text });
  }
  for (const hit of passages(evidence.hits)) {
    const pin = hit.expand;
    const [chunkId] = pin.chunk_ids ?? [];
    const blockId = hit.block_id ?? (chunkId?.startsWith('block:') ? chunkId.slice(6) : null);
    // These fixtures contain only native paragraphs and page titles.
    assert.ok(blockId ? chunkId === 'block:' + blockId : pin.page_id === hit.page_id);
    assert.ok(
      pin.expected_version &&
        pin.scope === scope &&
        pin.as_of_iso === (as_of_iso === undefined ? undefined : new Date(as_of_iso).toISOString()),
    );
    if (mode === 'preview') {
      append(pin, blockId, hit.trust_tier, hit.excerpt);
      continue;
    }
    const full = await reader.expand(pin);
    trace.expansions.push({
      version: full.source_version,
      sha256: digest(full),
      bytes: Buffer.byteLength(JSON.stringify(full)),
    });
    assert.equal(full.next_offset, null);
    for (const chunk of full.chunks) {
      if (!chunk.block_id) continue;
      assert.equal(chunk.page_id, hit.page_id);
      assert.equal(chunk.next_text_offset, null);
      if (blockId) assert.equal(chunk.block_id, blockId);
      const args = chunk.expand ?? pin;
      assert.deepEqual(args.chunk_ids, [chunk.chunk_id]);
      append(args, chunk.block_id, chunk.content_trust_tier, chunk.text);
    }
  }
  const item = { id, ...request, fields: fields.map((f) => f.name), sources };
  return { item, instructions, trace, refs };
}

// Only decode the display wrapper for locating what a reader actually saw.
// The final test is the server's raw-text check in the same version.
function raw(text) {
  const quoted =
    /^<untrusted_external_memory source="[^"]*">([\s\S]*)<\/untrusted_external_memory>$/u.exec(
      text,
    );
  if (!quoted) return text;
  const entities = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  return quoted[1].replace(/&(lt|gt|amp|quot|apos);/gu, (_, k) => entities[k]);
}

async function audit(claim, refs, reader, positions) {
  const { ref, value, quote } = claim ?? {};
  const hit = refs.get(ref);
  if (
    !hit ||
    typeof value !== 'string' ||
    !value.trim() ||
    typeof quote !== 'string' ||
    !quote.includes(value) ||
    !raw(hit.text).includes(quote)
  )
    return { error: 'unseen or malformed citation' };
  let { pin, block } = hit;
  if (!block) {
    // Locate the quoted text inside one block, independently of the answer key.
    const page = await reader.expand(pin);
    const candidates = page.chunks.filter((c) => c.block_id && raw(c.text).includes(quote));
    if (candidates.length !== 1) return { error: 'ambiguous or missing block' };
    pin = candidates[0].expand;
    block = candidates[0].block_id;
  }
  const full = await reader.expand({ ...pin, verify_quote: quote });
  const [chunk] = full.chunks,
    check = full.quote_check;
  if (check.status !== 'found') return { error: 'quote missing from pinned source' };
  assert.equal(full.chunks.length, 1);
  assert.equal(chunk.block_id, block);
  assert.equal(check.url, chunk.url);
  assert.ok(check.url.endsWith('#' + block.replaceAll('-', '')));
  assert.equal([...raw(chunk.text)].slice(check.start, check.end).join(''), quote);
  assert.ok(positions.has(block));
  return {
    value,
    ...positions.get(block),
    check,
    version: full.source_version,
    trust: chunk.content_trust_tier,
  };
}

export function compareField(expected, checked) {
  const signatures = (items) =>
    items.map(({ value, page, block }) => JSON.stringify([value, page, block])).sort();
  return (
    Array.isArray(checked) &&
    checked.every((c) => !c.error) &&
    JSON.stringify(signatures(expected)) === JSON.stringify(signatures(checked))
  );
}

async function score(reader, packet, submissions, positions) {
  const cases = [],
    counts = {
      questions: 0,
      fields: 0,
      conflicts: 0,
      unknown: 0,
      citations: 0,
      complete: 0,
      correct: 0,
      resolvedConflicts: 0,
      correctUnknown: 0,
      verified: 0,
    };
  const responses = submissions.answers;
  assert.equal(
    submissions.packetSha256,
    digest(packet.view),
    'Reader answers belong to a different packet',
  );
  assert.ok(responses && typeof responses === 'object' && !Array.isArray(responses));
  const ids = new Set(fixture.cases.map((c) => c.id));
  assert.ok(
    Object.keys(responses).every((key) => ids.has(key)),
    'Unexpected question',
  );
  for (const [i, { id, fields }] of fixture.cases.entries()) {
    counts.questions++;
    const { trace, refs } = packet.rows[i];
    const answers = responses[id];
    const valid = Array.isArray(answers) && answers.length === fields.length;
    const checks = [];
    for (const [j, { name, expected }] of fields.entries()) {
      counts.fields++;
      const predictions = valid ? answers[j] : null;
      const results = Array.isArray(predictions) ? [] : null;
      if (results) {
        for (const claim of predictions) {
          counts.citations++;
          const result = await audit(claim, refs, reader, positions);
          if (!result.error) counts.verified++;
          results.push(result);
        }
      }
      const correct = compareField(expected, results);
      counts.correct += Number(correct);
      if (!expected.length) {
        counts.unknown++;
        counts.correctUnknown += Number(correct);
      }
      if (expected.length > 1) {
        counts.conflicts++;
        counts.resolvedConflicts += Number(correct);
      }
      checks.push({ name, expected, results, correct });
    }
    const complete = checks.every((c) => c.correct);
    counts.complete += Number(complete);
    cases.push({ id, complete, trace, checks });
  }
  return { packetSha256: digest(packet.view), answersSha256: digest(submissions), counts, cases };
}

export async function run(mode, submissions) {
  assert.ok(options.includes(mode), 'Choose preview or expanded');
  const store = new SqliteStore(':memory:');
  let reader;
  try {
    const positions = seed(store, fixture.pages);
    reader = await open(store);
    const rows = [];
    for (const q of fixture.cases) rows.push(await collect(reader, q, mode));
    const view = { mode, instructions: rows[0].instructions, questions: rows.map((r) => r.item) };
    const meta = {
      protocol: 'memory-answer-v1',
      mode,
      datasetSha256: sha(source),
      engineSha256: buildDigest(),
      runnerSha256: runnerDigest(import.meta.url),
      node: process.version,
      sqlite: process.versions.sqlite,
    };
    if (submissions === undefined) return { ...meta, packetSha256: digest(view), view };
    return { ...meta, ...(await score(reader, { view, rows }, submissions, positions)) };
  } finally {
    await reader?.close();
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file] = process.argv.slice(2);
  console.log(
    JSON.stringify(await run(mode, file ? JSON.parse(readFileSync(file)) : undefined), null, 2),
  );
}
