// Exercise the same local MCP prompt as a client. Only its four returned messages
// supply evidence. Subsequent reopens and quote checks are audit receipts.
import assert from 'node:assert/strict';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { canonicalHash } from '../dist/domain/types.js';
import { createMcpServer } from '../dist/mcp/server.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { planLinks, visibleText } from '../dist/service/auto-read.js';
import { citation } from '../dist/service/evidence.js';
import { direct, checkDecision } from './benchmark-profile.mjs';
import { ParagraphUnavailable } from '../dist/service/native-paragraph.js';
import { linkedPage } from './bench-auto.mjs';
import { scoringCopy } from './bench-groups.mjs';
import {
  auditLinkedExcerpt,
  auditLinkedMatches,
  auditLinkedTurns,
  checkLinkedQuote,
  checkPin,
} from './check-linked-excerpt.mjs';
import { buildStore, sha } from './evidence-utils.mjs';
import { readLimit } from './transcript-report.mjs';

export const settings = Object.freeze({
  pin_sources: 'grouped',
  include_source_time: true,
  reinforce: false,
  detail_level: 'auto_budget',
  max_tokens: 8192,
  limit: 10,
  follow_clues: true,
});
export const maxReadBytes = readLimit('linked');
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'notes', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
// Hash actual replies as received. A selector can also pass through an
// input schema, so compare its fields independent of object key order.
// canonicalHash preserves array order and all filter and version values.
const hash = (value) => sha(JSON.stringify(value));
function receipt(value) {
  const wire = JSON.stringify(value);
  return { sha: sha(wire), bytes: Buffer.byteLength(wire) };
}
function pair({ send, got }) {
  return { id: send.id, request: receipt(send), response: receipt(got) };
}
function parse(result) {
  assert.ok(!result.isError && result.content.length === 1 && result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}

// For previews there is no offset on the wire. Intersect all plausible matches,
// including literal ellipses and overlapping occurrences. A flattened newline
// or tab splits a verbatim span, even when its neighbors align.
export function previewIntervals(source, view, level) {
  assert.ok(['l0', 'l1'].includes(level) && view.trim());
  const flattened = source.replace(level === 'l0' ? /[\r\n\t]/gu : /\t/gu, ' ');
  const candidates = new Map();
  for (const left of view.startsWith('…') ? [0, 1] : [0]) {
    for (const right of view.endsWith('…') ? [0, 1] : [0]) {
      const part = view.slice(left, view.length - right);
      if (!part.trim()) continue;
      for (const text of new Set([source, flattened])) {
        for (
          let i = text.indexOf(part, left);
          i !== -1 && i + part.length + right <= text.length;
          i = text.indexOf(part, i + 1)
        ) {
          const end = i + part.length;
          candidates.set(i + '-' + end, { i, end, part });
        }
      }
    }
  }
  // Offsets above are JavaScript string indexes. Convert only the common
  // span to code points. Source and flattened strings are equal in length.
  const spans = [...candidates.values()];
  const matches = spans.length,
    intervals = [];
  let start = 0,
    end = source.length;
  for (const c of spans) {
    start = Math.max(start, c.i);
    end = Math.min(end, c.end);
  }
  if (!matches || start >= end) return { matches, intervals };
  let a = [...source.slice(0, start)].length,
    b = a;
  for (let i = start; i < end;) {
    const point = source.codePointAt(i);
    if (spans.some((c) => c.part.codePointAt(i - c.i) !== point)) {
      if (a < b) intervals.push([a, b]);
      a = b + 1;
    }
    b++;
    i += point > 0xffff ? 2 : 1;
  }
  if (a < b) intervals.push([a, b]);
  return { matches, intervals };
}

function checkChunk(chunk, id, pos, text) {
  assert.equal(chunk.chunk_id, id);
  assert.equal(chunk.block_id, id.slice(6));
  assert.equal(chunk.page_id, pos.page_id);
  assert.equal(chunk.url, citation(pos.page_id, id.slice(6)));
  assert.equal(chunk.content_trust_tier, 'external_untrusted');
  assert.equal(chunk.trust_tier, chunk.content_trust_tier);
  assert.equal(chunk.next_text_offset, null);
  assert.equal(chunk.text, untrustedEnvelope(text, chunk.url).text);
}

function displayed(filters, pos, pin, view, span) {
  const { detail_level: level, trust_tier, excerpt } = view;
  assert.equal(trust_tier, 'external_untrusted');
  const text = visibleText(view);
  assert.ok(text?.trim());
  const id = checkPin(pin, filters).slice(6);
  const body = level === 'l2' ? text : '[text] ' + text + (level === 'l1' ? '\n#' + id : '');
  assert.equal(excerpt, untrustedEnvelope(body, citation(pos.page_id, id)).text);
  if (level === 'l2' && !span) assert.equal(text, pos.text);
  const points = [...text].length;
  const info = span
    ? { matches: 1, intervals: [[span.start, span.end]], partial: true }
    : level === 'l2'
      ? { matches: 1, intervals: [[0, points]] }
      : previewIntervals(pos.text, text, level);
  return {
    page: pos.session,
    block: pos.turn,
    level,
    pin: canonicalHash(pin),
    visible: sha(text),
    points,
    ...info,
  };
}

async function audit({ positions, expansion, exchange, profile }, evidence, links, body) {
  const { filters } = profile;
  const reopened = [],
    first = [],
    extra = [],
    pins = [];
  const copy = scoringCopy(JSON.stringify(evidence), filters);
  assert.ok(copy.hits.length <= settings.limit);
  const shown = new Map();
  const reader = {
    async expand(pin) {
      const result = await expansion.expand(pin);
      reopened.push([canonicalHash(pin), hash(result)]);
      const opened = parse(result);
      assert.equal(opened.source_version, pin.expected_version);
      assert.equal(opened.next_offset, null);
      assert.equal(opened.chunks.length, pin.chunk_ids.length);
      for (const [i, id] of pin.chunk_ids.entries()) {
        const pos = positions.get(id.slice(6));
        checkChunk(opened.chunks[i], id, pos, pos.text);
      }
      return result;
    },
  };
  for (const [index, hit] of copy.hits.entries()) {
    const parts = [hit, ...(hit.supporting_passages ?? [])];
    const groups = hit.grouped_passages ? [parts] : parts.map((p) => [p]);
    for (const group of groups) {
      const parent = group[0].expand;
      const opened = parse(await reader.expand(parent));
      if (filters.decision_context) checkDecision(copy.hits, index, opened);
      const { chunks } = opened;
      for (const [i, part] of group.entries()) {
        const pos = positions.get(part.block_id);
        assert.equal(pos.page_id, hit.page_id);
        assert.equal(pos.page_id, part.page_id);
        assert.ok(!shown.has(part.chunk_id));
        const pin = group.length === 1 ? parent : chunks[i].expand;
        assert.equal(checkPin(pin, filters), part.chunk_id);
        const info = displayed(filters, pos, pin, part);
        shown.set(part.chunk_id, info);
        first.push(info);
        pins.push(pin);
      }
    }
  }
  if (!links) return { first, extra, reopened, check: null };
  assert.deepEqual(links.sources[0], copy.hits[0].expand);
  assert.equal(links.share_page_metadata, true);
  const selected = new Set();
  for (const pin of links.sources) {
    // The input schema can reorder object keys while parsing filters.
    // Require the exact same fields, source order and version.
    const owner = copy.hits.find((h) => h.expand.chunk_ids[0] === pin.chunk_ids[0]);
    assert.deepEqual(pin, owner?.expand);
    for (const id of pin.chunk_ids) {
      assert.ok(shown.has(id) && !selected.has(id));
      selected.add(id);
    }
  }
  for (const id of links.restore_chunk_ids ?? []) assert.ok(selected.has(id));
  const seen = new Set(links.skip_chunk_ids ?? []);
  for (const id of seen) {
    const pos = positions.get(id.slice(6));
    assert.ok(!selected.has(id) && shown.get(id)?.visible === sha(pos.text));
  }
  if (body) {
    assert.equal(body.selection, canonicalHash(links));
    assert.equal(typeof body.limited, 'boolean');
    for (const [i, item] of body.passages.entries()) {
      const page = linkedPage(body.passages, i, links.share_page_metadata);
      const id = checkPin(item.expand, filters);
      assert.ok(!seen.has(id) && (!selected.has(id) || links.restore_chunk_ids?.includes(id)));
      seen.add(id);
      const [chunk] = parse(await reader.expand(item.expand)).chunks;
      for (const key of [
        'page_id',
        'trust_tier',
        'epistemic_status',
        'valid_from',
        'valid_until',
        'page_last_edited_time',
        'source_occurred_at',
      ])
        assert.equal(page[key], chunk[key]);
      assert.equal(item.text, chunk.text);
      extra.push(
        displayed(filters, positions.get(id.slice(6)), item.expand, {
          detail_level: 'l2',
          trust_tier: page.trust_tier,
          excerpt: item.text,
        }),
      );
    }
  }
  const args = [reader, positions, links, body, copy, pins];
  const span = await auditLinkedExcerpt(...args);
  const { previews, overviews, turns } = await auditLinkedTurns(...args);
  const { matches, searchPages } = await auditLinkedMatches(
    reader,
    positions,
    links,
    body,
    pins,
    filters,
  );
  async function verify(item, range, expand) {
    const { page, block, start, end, text } = range;
    const id = checkPin(expand, filters);
    assert.ok(!seen.has(id));
    seen.add(id);
    const pos = positions.get(id.slice(6));
    extra.push(
      displayed(
        filters,
        pos,
        expand,
        {
          detail_level: 'l2',
          trust_tier: 'external_untrusted',
          excerpt: item.text,
        },
        range,
      ),
    );
    const args = { ...expand, text_offset: start, verify_quote: text };
    const wire = await exchange('tools/call', 'memory_expand', args);
    checkLinkedQuote(parse(wire.got.result), pos, expand, range);
    return {
      ...pair(wire),
      page,
      block,
      start,
      end,
      found: true,
      quote: sha(text),
      pin: canonicalHash(expand),
    };
  }
  const check = span ? await verify(body.excerpt, span, body.excerpt.expand) : null;
  const turnChecks = [];
  for (const [i, turn] of turns.entries())
    turnChecks.push(await verify(body.turns[i], turn, turn.expand));
  const matchChecks = [];
  for (const [i, match] of matches.entries())
    matchChecks.push(await verify(body.dialogue_matches[i], match, match.expand));
  return {
    first,
    extra,
    reopened,
    check,
    ...(previews.length && { turnPreviews: previews.map(canonicalHash) }),
    ...(overviews.length && { turnOverviews: overviews.map(canonicalHash) }),
    ...(turnChecks.length && { turnChecks }),
    searchPages,
    ...(matchChecks.length && { matchChecks }),
  };
}

async function capture(state, query) {
  const { calls, exchange, mode, profile } = state;
  const scope = profile === direct ? {} : { scope: '' };
  const search = mode === 'dialogue_search';
  const extended = mode === 'dialogue_extended' || search;
  const overviews = extended || mode === 'dialogue_overviews';
  calls.length = 0;
  const wire = await exchange('prompts/get', 'answer-from-memory', {
    question: query,
    ...scope,
    follow_clues: overviews ? 'dialogue' : mode,
    ...(overviews && { dialogue_overviews: 'true' }),
    ...(extended && { dialogue_bytes: String(readLimit(mode)) }),
    ...(search && { search_dialogues: 'true' }),
  });
  const { messages } = wire.got.result;
  assert.equal(messages.length, 4);
  assert.deepEqual(JSON.parse(messages[1].content.text), { question: query, ...scope });
  const { evidence } = JSON.parse(messages[2].content.text);
  const { supplement } = JSON.parse(messages[3].content.text);
  const { recall, first } = calls[0];
  assert.deepEqual(recall, { query, ...settings, ...profile.filters });
  assert.equal(hash(first), hash(evidence));
  const initial = receipt(first);
  assert.equal(initial.bytes, first.tokens_used);
  assert.ok(first.tokens_used <= settings.max_tokens);
  const request = calls[1]?.request ?? null;
  const extra = calls[1]?.extra ?? null;
  const initialView = structuredClone(evidence);
  const planned = search
    ? planLinks(query, initialView, true, true, readLimit(mode), true)
    : overviews
      ? planLinks(query, initialView, true, true, readLimit(mode))
      : mode === 'dialogue'
        ? planLinks(query, initialView, true)
        : planLinks(query, initialView);
  assert.deepEqual(request, planned ?? null);
  assert.equal(calls.length, request ? 2 : 1);
  const links = request?.read_links;
  if (links) {
    assert.equal(links.question, query);
    const active = extended && !!(links.turn_previews || links.dialogue_overviews);
    assert.equal(Object.hasOwn(links, 'extend_dialogue'), active);
    if (active) assert.equal(links.extend_dialogue, true);
    const searching = search && active && links.sources.length === initialView.hits.length;
    assert.equal(Object.hasOwn(links, 'search_dialogues'), searching);
    if (searching) assert.equal(links.search_dialogues, true);
    assert.equal(links.max_bytes, active ? readLimit(mode) : maxReadBytes);
  }
  const response = extra ? receipt(extra) : null;
  if (!request) assert.deepEqual(supplement, { status: 'skipped', reason: 'no_eligible_lead' });
  else if (!extra) {
    assert.equal(calls[1].unavailable, true);
    assert.deepEqual(supplement, { status: 'skipped', reason: 'ineligible_paragraph' });
  } else {
    assert.ok(response.bytes <= links.max_bytes);
    assert.deepEqual(supplement, { status: 'read', evidence: parse(extra) });
  }
  const views = await audit(state, evidence, links, supplement.evidence);
  assert.equal(
    calls.length,
    1 +
      Number(!!request) +
      Number(!!views.check) +
      (views.turnChecks?.length ?? 0) +
      (views.matchChecks?.length ?? 0),
  );
  return {
    query: sha(query),
    recall: receipt(recall),
    initial,
    request: request ? receipt(request) : null,
    response,
    status: supplement.reason ?? supplement.status,
    selection: supplement.evidence?.selection ?? null,
    limited: supplement.evidence?.limited ?? null,
    overviews: request?.read_links.overviews?.length ?? 0,
    first: views.first,
    extra: views.extra,
    prompt: pair(wire),
    reopened: views.reopened,
    check: views.check,
    ...(views.turnPreviews && { turnPreviews: views.turnPreviews }),
    ...(views.turnOverviews && { turnOverviews: views.turnOverviews }),
    ...(views.turnChecks && { turnChecks: views.turnChecks }),
    ...(search && links?.extend_dialogue && { searchPages: views.searchPages ?? [] }),
    ...(views.matchChecks && { matchChecks: views.matchChecks }),
  };
}

export async function observeTranscripts(pages, queries, mode = 'linked', profile = direct) {
  readLimit(mode);
  const { engine, positions, close } = buildStore(pages);
  const expansion = profile.reader(engine);
  const calls = [];
  const server = createMcpServer(
    {},
    false,
    {
      async recall(input) {
        const call = { recall: structuredClone(input) };
        calls.push(call);
        const reply = await engine.recall(input);
        call.first = structuredClone(reply);
        return reply;
      },
      async expand(input) {
        const call = { request: structuredClone(input) };
        calls.push(call);
        try {
          const reply = await expansion.expand(input);
          call.extra = structuredClone(reply);
          return reply;
        } catch (error) {
          if (error instanceof ParagraphUnavailable) call.unavailable = true;
          throw error;
        }
      },
    },
    // Keep the published 2.x packet and byte budgets reproducible.
    {
      toolset: 'minimal',
      ...(profile.filters.decision_context ? {} : { projects: { mode: 'legacy' } }),
    },
  );
  const [client, transport] = InMemoryTransport.createLinkedPair();
  let seq = 0;
  async function exchange(method, name, args) {
    const send = {
      jsonrpc: '2.0',
      id: ++seq,
      method,
      params: { name, arguments: args, _meta: meta },
    };
    const pending = Promise.withResolvers();
    client.onmessage = (m) => {
      if (m.id === send.id) pending.resolve(m);
    };
    const timer = setTimeout(() => pending.reject(new Error('Local MCP timeout')), 20000);
    try {
      await client.send(send);
      const got = await pending.promise;
      assert.equal(got.error, undefined);
      assert.ok(got.result && !got.result.isError);
      if (method === 'tools/call') {
        assert.deepEqual(calls.at(-1).request, args);
        assert.deepEqual(parse(got.result), parse(calls.at(-1).extra));
      }
      return { send, got };
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await server.connect(transport);
    await client.start();
    const rows = [];
    for (const query of queries)
      rows.push(await capture({ positions, expansion, calls, exchange, mode, profile }, query));
    return rows;
  } finally {
    try {
      await server.close();
    } finally {
      close();
    }
  }
}
