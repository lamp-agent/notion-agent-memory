import assert from 'node:assert/strict';
import test from 'node:test';
import { evidenceFormat, evidenceDigest } from '../scripts/compact-observer.mjs';
import { evaluateLocomo } from '../scripts/bench-locomo.mjs';
import { evaluateMobileMem } from '../scripts/bench-mobilemem.mjs';
import { options, sha } from '../scripts/evidence-utils.mjs';

const query = 'How many cobalt bowls passed inspection, and how many linen aprons sold at market?';
const notes = ['18 cobalt bowls passed inspection.', 'We sold 7 linen aprons at market.'];
const sessions = notes.map((text) => ['Keeper: ' + text]);

test('compact public benchmarks hash the actual request and untouched preview', async (t) => {
  const adapter = evidenceFormat(['--compact']);
  const handle = adapter.buildStore(sessions);
  t.after(handle.close);
  const request = { query, ...options, pin_sources: 'compact' };
  const wire = JSON.stringify(await handle.engine.recall(request));
  const sources = notes.map((content, i) => ({
    id: 'source' + i,
    name: 'Keeper',
    content,
    role: 'user',
    timestamp: '2025-01-01 12:0' + i + ':00',
  }));
  const qa = {
    question: query,
    source_evidences: sources,
    effective_timestamp: sources[1].timestamp,
  };
  const mobile = await evaluateMobileMem(
    [
      {
        sessions: sources.map((m) => ({ messages: [m] })),
        question_type_toolbook: { question_types: [{ qa_pairs: [qa] }] },
      },
    ],
    adapter,
  );
  const locomo = await evaluateLocomo(
    [
      {
        conversation: Object.fromEntries(
          notes.map((text, i) => [
            'session_' + (i + 1),
            [{ speaker: 'Keeper', text, dia_id: sources[i].id }],
          ]),
        ),
        qa: [{ category: 1, question: query, evidence: sources.map((s) => s.id) }],
      },
    ],
    adapter,
  );
  for (const track of [mobile.temporal, mobile.retrospective, locomo]) {
    assert.equal(track.results.length, 1);
    const [row] = track.results;
    assert.equal(row.requestSha256, sha(JSON.stringify(request)));
    assert.equal(row.responseSha256, sha(wire));
    assert.equal(row.bytes, Buffer.byteLength(wire));
    assert.equal(row.fullTurns, 2);
    assert.ok(row.fullAll);
  }
});

test('benchmark options preserve the default and reject unknown or repeated flags', () => {
  assert.equal(evidenceFormat([]).options, options);
  assert.throws(() => evidenceFormat(['--compcat']), /--compact/);
  assert.throws(() => evidenceFormat(['--compact', '--compact']), /--compact/);
  assert.match(evidenceDigest(import.meta.url), /^[a-f0-9]{64}$/);
});
