// Both runners score synthetic native paragraphs. Reopening the same single-block
// pin is an integrity check. Never pass its full text to the scoring routine.
import assert from 'node:assert/strict';
import { canonicalHash } from '../dist/domain/types.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { planLinks, visibleText } from '../dist/service/auto-read.js';
import { citation } from '../dist/service/evidence.js';

// Plain linked reads support max_bytes on both the historical and current
// engines. Use the same planner and widen only the explicitly chosen read.
export function planNoteLinks(query, result, limit) {
  assert.ok(limit === 3072 || limit === 8192, 'Invalid linked budget');
  const request = planLinks(query, result);
  if (request) {
    assert.equal(request.read_links.max_bytes, 3072);
    request.read_links.max_bytes = limit;
  }
  return request;
}

export function checkPin(pin, filters = {}) {
  const { chunk_ids, expected_version } = pin;
  assert.deepEqual(pin, { chunk_ids, expected_version, ...filters });
  assert.ok(Array.isArray(chunk_ids) && chunk_ids.length === 1);
  assert.match(chunk_ids[0], /^block:[a-f0-9-]{36}$/u);
  assert.match(expected_version, /^[\w-]{43}$/u);
  return chunk_ids[0];
}

function requestedPreviews(links, copy, level) {
  const requested = new Map();
  const items = level === 'l1' ? links.overviews : links.turn_previews;
  if (items === undefined) return requested;
  assert.ok(Array.isArray(items) && items.length && items.length <= 10);
  for (const item of items) {
    const { chunk_id, digest } = item;
    assert.deepEqual(item, { chunk_id, digest });
    assert.ok(!requested.has(chunk_id), 'Repeated preview');
    const source = links.sources.find((s) => s.chunk_ids.includes(chunk_id));
    assert.ok(source, 'Preview outside selection');
    const hit = copy.hits.find((h) => h.expand.chunk_ids[0] === source.chunk_ids[0]);
    assert.deepEqual(source, hit?.expand, 'Preview selector changed');
    if (level === 'l0') assert.deepEqual(source.chunk_ids, [chunk_id]);
    const part = [hit, ...(hit.grouped_passages ?? [])][source.chunk_ids.indexOf(chunk_id)];
    assert.equal(part.chunk_id, chunk_id);
    assert.equal(part.detail_level, level);
    const preview = visibleText(part);
    assert.ok(preview?.trim());
    assert.equal(canonicalHash(preview), digest, 'Preview digest mismatch');
    requested.set(chunk_id, source);
  }
  return requested;
}

function checkSource(opened, pos, expand, offset) {
  const [id] = expand.chunk_ids;
  assert.equal(opened.source_version, expand.expected_version);
  assert.equal(opened.next_offset, null);
  assert.equal(opened.text_offset, offset);
  assert.equal(opened.chunks.length, 1);
  const [chunk] = opened.chunks;
  assert.equal(chunk.chunk_id, id);
  assert.equal(chunk.block_id, id.slice(6));
  assert.equal(chunk.page_id, pos.page_id);
  assert.equal(chunk.content_trust_tier, 'external_untrusted');
  assert.equal(chunk.trust_tier, chunk.content_trust_tier);
  assert.equal(chunk.next_text_offset, null);
  const url = citation(pos.page_id, chunk.block_id);
  assert.equal(chunk.url, url);
  const original = untrustedEnvelope(offset ? [...pos.text].slice(offset).join('') : pos.text, url);
  if (!offset) assert.deepEqual(original.warnings, []);
  assert.equal(chunk.text, original.text, 'Excerpt source changed');
  return chunk;
}

export function checkLinkedQuote(opened, pos, expand, { start, end }) {
  const { url } = checkSource(opened, pos, expand, start);
  assert.deepEqual(opened.quote_check, { status: 'found', url, start, end });
}

async function auditSpan(reader, pos, expand, item, kind) {
  const turn = kind === 'turn';
  const { start, end } = item;
  const points = [...pos.text];
  assert.ok(
    Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= points.length &&
      points.length <= 8192 &&
      (kind === 'match' || end - start < points.length),
    'Invalid excerpt bounds',
  );
  if (kind !== 'excerpt') {
    assert.ok(!start || points[start - 1] === '\n', 'Incomplete first turn line');
    assert.ok(end === points.length || points[end] === '\n', 'Incomplete last turn line');
  }
  const result = await reader.expand(expand);
  assert.ok(!result.isError && result.content.length === 1 && result.content[0].type === 'text');
  const chunk = checkSource(JSON.parse(result.content[0].text), pos, expand, 0);
  const trust_tier = turn ? chunk.content_trust_tier : item.trust_tier;
  const text = visibleText({ excerpt: item.text, detail_level: 'l2', trust_tier });
  assert.ok(text?.trim());
  if (kind === 'match') assert.ok(text.length <= 3072, 'Dialogue match exceeds UTF-16 limit');
  assert.equal(text, points.slice(start, end).join(''), 'Excerpt text or offsets changed');
  const envelope = untrustedEnvelope(text, chunk.url);
  assert.deepEqual(envelope.warnings, []);
  const metadata = turn
    ? { chunk_id: chunk.chunk_id }
    : {
        page_id: pos.page_id,
        trust_tier: chunk.content_trust_tier,
        epistemic_status: chunk.epistemic_status,
        valid_from: chunk.valid_from,
        valid_until: chunk.valid_until,
        page_last_edited_time: chunk.page_last_edited_time,
        ...(chunk.source_occurred_at !== undefined && {
          source_occurred_at: chunk.source_occurred_at,
        }),
        expand,
      };
  assert.deepEqual(
    item,
    { ...metadata, text: envelope.text, start, end },
    'Excerpt metadata or envelope changed',
  );
  return { page: pos.session, block: pos.turn, start, end, text };
}

function extendedDialogue(links) {
  if (!Object.hasOwn(links, 'extend_dialogue')) return false;
  assert.equal(links.extend_dialogue, true);
  assert.ok(Number.isInteger(links.max_bytes) && links.max_bytes > 3072 && links.max_bytes <= 8192);
  return true;
}

export async function auditLinkedExcerpt(reader, positions, links, body, copy, pins) {
  const requested = requestedPreviews(links, copy, 'l1');
  if (body?.excerpt === undefined) return;
  if (body.turns !== undefined) {
    if (extendedDialogue(links) && links.dialogue_overviews === undefined) {
      assert.ok(requestedPreviews(links, copy, 'l0').size);
    } else {
      assert.equal(links.dialogue_overviews, true);
      assert.ok([...requested.values()].some((source) => source.chunk_ids.length === 1));
    }
    assert.ok(!body.turns.some((t) => body.excerpt.expand.chunk_ids.includes(t.chunk_id)));
  }
  assert.equal(body.limited, true, 'Partial source must be marked limited');
  const item = body.excerpt;
  const [id] = item.expand.chunk_ids;
  assert.ok(requested.has(id), 'Unrequested excerpt');
  assert.ok(!body.passages.some((p) => p.expand.chunk_ids.includes(id)), 'Duplicate excerpt');
  const single = pins.find((p) => p.chunk_ids[0] === id);
  assert.deepEqual(item.expand, single, 'Excerpt pin changed');
  const pos = positions.get(id.slice(6));
  assert.equal(pos.page_id, item.page_id);
  return auditSpan(reader, pos, single, item, 'excerpt');
}

export async function auditLinkedTurns(reader, positions, links, body, copy, pins) {
  const extended = extendedDialogue(links);
  const requested = requestedPreviews(links, copy, 'l0');
  const previews = [...requested.values()];
  const overviews = [];
  if (links.dialogue_overviews !== undefined) {
    assert.equal(links.dialogue_overviews, true);
    // Only a displayed single-block L1 can supply its own version for a
    // turn. An excerpt can instead reopen one member of a displayed group.
    for (const [id, source] of requestedPreviews(links, copy, 'l1')) {
      if (source.chunk_ids.length !== 1) continue;
      assert.ok(!requested.has(id));
      requested.set(id, source);
      overviews.push(source);
    }
    assert.ok(overviews.length && requested.size <= 10);
  }
  if (extended) assert.ok(requested.size, 'Extended dialogue needs a requested turn preview');
  for (const [id, source] of requested) {
    assert.deepEqual(
      source,
      pins.find((p) => p.chunk_ids[0] === id),
      'Turn pin changed',
    );
    assert.ok(!links.skip_chunk_ids?.includes(id));
  }
  const turns = [];
  if (body?.turns !== undefined) {
    if (body.excerpt !== undefined || body.passages.length)
      assert.ok(
        overviews.length || extended,
        'Mixed turns require dialogue overviews or an extended dialogue read',
      );
    assert.equal(body.limited, true);
    assert.ok(Array.isArray(body.turns) && body.turns.length && body.turns.length <= 8);
    const seen = new Set(body.passages.flatMap((p) => p.expand.chunk_ids));
    if (body.excerpt) seen.add(body.excerpt.expand.chunk_ids[0]);
    for (const item of body.turns) {
      const id = item.chunk_id;
      const expand = requested.get(id);
      assert.ok(expand && !seen.has(id), 'Unrequested or duplicate turn');
      seen.add(id);
      const pos = positions.get(id.slice(6));
      const span = await auditSpan(reader, pos, expand, item, 'turn');
      turns.push({ ...span, expand });
    }
  }
  return { previews, overviews, turns };
}

// A search result supplies its own single-block pin. Reopen it independently
// after all ordinary passages, excerpts and preview-bound turns, in wire order.
export async function auditLinkedMatches(reader, positions, links, body, pins, filters = {}) {
  const matches = [];
  if (!Object.hasOwn(links, 'search_dialogues')) {
    assert.equal(body?.dialogue_matches, undefined);
    return { matches };
  }
  assert.equal(links.search_dialogues, true);
  assert.ok(extendedDialogue(links), 'Search requires an extended read');
  const selected = links.sources.flatMap((s) => s.chunk_ids);
  const pageOf = (id) => positions.get(id.slice(6)).session;
  const pages = new Set(selected.map(pageOf));
  const searchPages = [...pages];
  if (body?.dialogue_matches === undefined) return { searchPages, matches };
  const items = body.dialogue_matches;
  assert.ok(Array.isArray(items) && items.length && items.length <= 3);
  assert.equal(body.limited, true);
  const blocked = new Set([
    ...selected,
    ...pins.map((pin) => checkPin(pin, filters)),
    ...(links.skip_chunk_ids ?? []),
  ]);
  for (const id of [
    ...body.passages.map((p) => checkPin(p.expand, filters)),
    ...(body.excerpt ? [checkPin(body.excerpt.expand, filters)] : []),
    ...(body.turns ?? []).map((t) => t.chunk_id),
  ]) {
    blocked.add(id);
    pages.add(pageOf(id));
  }
  for (const item of items) {
    const id = checkPin(item.expand, filters);
    assert.ok(!blocked.has(id), 'Dialogue match repeats a displayed or excluded block');
    const pos = positions.get(id.slice(6));
    assert.equal(pos.page_id, item.page_id);
    assert.ok(!pages.has(pos.session), 'Dialogue match repeats a selected or returned page');
    pages.add(pos.session);
    const span = await auditSpan(reader, pos, item.expand, item, 'match');
    matches.push({ ...span, expand: item.expand });
  }
  return { searchPages, matches };
}
