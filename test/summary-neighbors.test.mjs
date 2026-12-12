import test from 'node:test';
import assert from 'node:assert/strict';
import { planRead } from '../dist/service/auto-read.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { buildStore } from '../scripts/evidence-utils.mjs';

const id = (n) => 'block:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const pin = (...numbers) => ({ chunk_ids: numbers.map(id), expected_version: 'a'.repeat(43) });
function hit(n, text, level = 'l1') {
  return {
    page_id: 'page' + n,
    trust_tier: 'human_authored',
    detail_level: level,
    excerpt: level === 'l1' ? '[text] ' + text + '\n#' + id(n).slice(6) : text,
    expand: pin(n),
  };
}
function combined(n, text, m, body, level = 'l1') {
  const member = hit(m, body, level);
  return {
    ...hit(n, text, 'l2'),
    expand: pin(n, m),
    grouped_passages: [{ detail_level: level, excerpt: member.excerpt }],
  };
}
const question = 'Which print goes on the front of the fundraiser invitation?';
const lead = hit(1, 'Put the print on the front.', 'l2');
const summary = hit(2, 'I asked which design they chose for the fundraiser.');
const plan = (...rest) => planRead(question, { hits: [lead, ...rest] }).read_around;

test('a source-bound overview can locate a reply without contributing a name or a skipped ID', () => {
  const q = hit(2, 'The fundraiser was renamed to Cedar Run.');
  const p = plan(q);
  assert.deepEqual(p.secondary, q.expand);
  assert.equal(p.skip_chunk_ids, undefined);
  assert.equal(p.trace, undefined);
  assert.deepEqual(p.expand, lead.expand);
});
test('a fully displayed group remains first, with mixed levels eligible as a fallback', () => {
  const mixed = combined(3, 'Printing details.', 4, 'For the fundraiser invitation.');
  const whole = combined(5, 'Other page.', 6, 'Other reply.', 'l2');
  assert.deepEqual(plan(summary, mixed, whole).secondary, whole.expand);
  const p = plan(mixed);
  assert.deepEqual(p.secondary, mixed.expand);
  assert.deepEqual(p.skip_chunk_ids, [id(3)]);
  assert.equal(p.anchor_chunk_id, id(1));
  assert.equal(p.max_bytes, 3072);
});
test('a distinct subject in a later overview outranks repeated boilerplate', () => {
  const common = hit(3, 'Front print for the invitation.');
  const repeat = hit(4, 'An invitation design.');
  const unique = hit(5, 'Which design for the fundraiser?');
  assert.deepEqual(plan(common, repeat, unique).secondary, unique.expand);
  assert.equal(plan(hit(3, 'What should I print on the front?')).secondary, undefined);
  const mandarin = hit(6, '花市的收摊时间问清了吗？');
  const r = planRead('花市当天怎么取回雨棚？', { hits: [lead, mandarin] });
  assert.deepEqual(r.read_around.secondary, mandarin.expand);
});
test('summaries with an unbound locator, incomplete text or incompatible filters are ineligible', () => {
  for (const change of [
    { excerpt: '[text] fundraiser' },
    { excerpt: summary.excerpt.replace(id(2).slice(6), id(3).slice(6)) },
    { detail_level: 'l0' },
    { has_more: true },
    { warnings: ['review'] },
    { excerpt: summary.excerpt.replace('I asked', '…I asked') },
    { excerpt: summary.excerpt.replace('I asked', 'Heading\nI asked') },
    { expand: { ...summary.expand, scope: 'other' } },
    { trust_tier: 'external_untrusted' },
    { expand: { ...summary.expand, include_history: true } },
    { expand: { ...summary.expand, as_of_iso: '2025-02-01T00:00:00Z' } },
  ])
    assert.equal(plan({ ...summary, ...change }).secondary, undefined, JSON.stringify(change));
  assert.equal(plan(hit(7, 'The chairs are on the left.')).secondary, undefined);
  assert.equal(plan(hit(7, 'The fundraisers sent invitations.')).secondary, undefined);
  assert.equal(plan(hit(7, 'Fundraiser: the chairs are on the left.')).secondary, undefined);
});

test('the second window reads the original reply and keeps its own version', async (t) => {
  const { engine, positions, close } = buildStore([
    ['Put the print on the front.'],
    ['Which design for the fundraiser?', 'Use the heron in black ink.'],
  ]);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const hits = [];
  for (const [key, p] of positions) {
    if (p.turn !== 0) continue;
    const chunk_ids = ['block:' + key];
    const decoded = JSON.parse((await reader.expand({ chunk_ids })).content[0].text);
    const part = decoded.chunks[0];
    const overview = part.text.replace(p.text, '[text] ' + p.text + '\n#' + key);
    hits.push({
      page_id: p.page_id,
      detail_level: p.session ? 'l1' : 'l2',
      trust_tier: part.trust_tier,
      excerpt: p.session ? overview : part.text,
      expand: { chunk_ids, expected_version: decoded.source_version },
    });
  }
  const req = planRead(question, { hits });
  assert.deepEqual(req.read_around.secondary, hits[1].expand);
  const { secondary } = JSON.parse((await reader.expand(req)).content[0].text);
  assert.equal(secondary.page_id, hits[1].page_id);
  assert.equal(secondary.source_version, hits[1].expand.expected_version);
  assert.match(secondary.chunks[0].text, /heron in black ink/);
  const proof = JSON.parse(
    (await reader.expand({ ...secondary.chunks[0].expand, verify_quote: 'heron in black ink' }))
      .content[0].text,
  );
  assert.equal(proof.chunks[0].text, secondary.chunks[0].text);
});
