// Both runners score synthetic native paragraphs. Reopening the same single-block
// pin is an integrity check. Never pass its full text to the scoring routine.
import assert from 'node:assert/strict';
import { canonicalHash } from '../dist/domain/types.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { visibleText } from '../dist/service/auto-read.js';
import { citation } from '../dist/service/evidence.js';

export async function auditLinkedExcerpt(reader, positions, links, body, copy, pins) {
  const requested = new Set();
  for (const { chunk_id, digest } of links.overviews ?? []) {
    assert.ok(!requested.has(chunk_id), 'Repeated overview');
    requested.add(chunk_id);
    const source = links.sources.find((s) => s.chunk_ids.includes(chunk_id));
    assert.ok(source, 'Overview outside selection');
    const hit = copy.hits.find((h) => h.expand.chunk_ids[0] === source.chunk_ids[0]);
    assert.deepEqual(source, hit?.expand, 'Overview selector changed');
    const part = [hit, ...(hit.grouped_passages ?? [])][source.chunk_ids.indexOf(chunk_id)];
    assert.equal(part.chunk_id, chunk_id);
    assert.equal(part.detail_level, 'l1');
    const preview = visibleText(part);
    assert.ok(preview?.trim());
    assert.equal(canonicalHash(preview), digest, 'Overview digest mismatch');
  }
  if (body?.excerpt === undefined) return;
  assert.equal(body.limited, true, 'Partial source must be marked limited');
  const item = body.excerpt;
  const { start, end, expand } = item;
  const [id] = expand.chunk_ids;
  assert.ok(requested.has(id), 'Unrequested excerpt');
  assert.ok(!body.passages.some((p) => p.expand.chunk_ids.includes(id)), 'Duplicate excerpt');
  const single = pins.find((p) => p.chunk_ids[0] === id);
  assert.deepEqual(expand, single, 'Excerpt pin changed');
  const pos = positions.get(id.slice(6));
  assert.equal(pos.page_id, item.page_id);
  const points = [...pos.text];
  assert.ok(
    Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= points.length &&
      points.length <= 8192 &&
      end - start < points.length,
    'Invalid excerpt bounds',
  );

  const result = await reader.expand(expand);
  assert.ok(!result.isError && result.content.length === 1 && result.content[0].type === 'text');
  const opened = JSON.parse(result.content[0].text);
  assert.equal(opened.source_version, single.expected_version);
  assert.equal(opened.next_offset, null);
  assert.equal(opened.text_offset, 0);
  assert.equal(opened.chunks.length, 1);
  const [chunk] = opened.chunks;
  assert.equal(chunk.chunk_id, id);
  assert.equal(chunk.block_id, id.slice(6));
  assert.equal(chunk.page_id, pos.page_id);
  assert.equal(chunk.content_trust_tier, 'external_untrusted');
  assert.equal(chunk.next_text_offset, null);
  const url = citation(pos.page_id, chunk.block_id);
  assert.equal(chunk.url, url);
  const original = untrustedEnvelope(pos.text, url);
  assert.deepEqual(original.warnings, []);
  assert.equal(chunk.text, original.text, 'Excerpt source changed');
  const text = visibleText({ excerpt: item.text, detail_level: 'l2', trust_tier: item.trust_tier });
  assert.ok(text?.trim());
  assert.equal(text, points.slice(start, end).join(''), 'Excerpt text or offsets changed');
  const envelope = untrustedEnvelope(text, url);
  assert.deepEqual(envelope.warnings, []);
  assert.deepEqual(
    item,
    {
      page_id: pos.page_id,
      trust_tier: chunk.content_trust_tier,
      epistemic_status: chunk.epistemic_status,
      valid_from: chunk.valid_from,
      valid_until: chunk.valid_until,
      page_last_edited_time: chunk.page_last_edited_time,
      ...(chunk.source_occurred_at !== undefined && {
        source_occurred_at: chunk.source_occurred_at,
      }),
      text: envelope.text,
      expand: single,
      start,
      end,
    },
    'Excerpt metadata or envelope changed',
  );
  return { page: pos.session, block: pos.turn, start, end, text };
}
