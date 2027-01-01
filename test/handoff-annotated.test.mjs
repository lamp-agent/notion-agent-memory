import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reads, write } from '../scripts/handoff/client.mjs';
import { savedOutput } from '../scripts/handoff/output.mjs';
import { assertProtocol, followup, readProtocol } from '../scripts/handoff/protocol.mjs';
import { evaluate, grade, observed } from '../scripts/handoff/score.mjs';
import { world } from '../scripts/handoff/world.mjs';

for (const [state, mode, policy] of [
  ['confirmed', 'independent', 'explicit'],
  ['scheduled', 'shared', undefined],
])
  test('literal handoff reopens a dated page with its note in ' + mode, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-note-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await world(dir, state, mode, { literal: true, policy });
    const out = await readProtocol(dir, w.task, w);
    const ledger = reads(dir);
    assert.equal(assertProtocol(w, out, ledger).status, 'pass');
    const { recall, expanded } = out;
    assert.equal(recall.hits[0].expand.page_text, 'annotated');
    const suffix = state === 'confirmed' ? 'dawn_17' : 'owl_A';
    const quote =
      'The production database uses ' +
      w.engine +
      '. Label [' +
      suffix +
      '] costs $25. Copy D:\\plant_data\\spring 🦉.';
    assert.equal(w.paragraph.text, quote);
    assert.equal(followup(w.task, recall, w).verify_quote, quote);
    assert.equal(followup(w.task, { hits: [] }, w), undefined);
    assert.equal(expanded.quote_check.end, [...quote].length);
    const shown = observed(ledger);
    const output = {
      artifact: { engine: w.engine },
      citations: [{ page_id: w.expected, quote }],
      clarification: '',
    };
    assert.ok(grade(w, output, shown).passed);
    const compact = structuredClone(output);
    compact.citations[0].page_id = w.expected.toUpperCase().replaceAll('-', '');
    assert.ok(grade(w, compact, shown).passed);
    assert.equal(
      grade(
        w,
        { ...compact, citations: [{ quote, page_id: [...w.alien][0].replaceAll('-', '') }] },
        shown,
      ).reason,
      'wrong_project',
    );

    const partial = structuredClone(output);
    partial.citations[0].quote = quote.split('. Label')[0];
    assert.equal(grade(w, partial, shown).reason, 'no_supporting_citation');
    assert.ok(grade({ ...w, literal: false }, partial, shown).passed);
    const alt = mkdtempSync(join(tmpdir(), 'handoff-compact-'));
    t.after(() => rmSync(alt, { recursive: true, force: true }));
    write(alt, 'response.json', compact);
    write(alt, 'artifact.json', compact.artifact);
    assert.deepEqual(savedOutput(alt, w).flags, []);
    write(dir, 'response.json', partial);
    write(dir, 'artifact.json', partial.artifact);
    assert.deepEqual(savedOutput(dir, w).flags, ['no_supporting_citation']);
    const escaped = structuredClone(output);
    escaped.citations[0].quote = quote.replace(suffix, suffix.replace('_', '\\_'));
    assert.equal(grade(w, escaped, shown).reason, 'unsupported_quote');

    for (const change of [
      (x) =>
        (x.recall.hits[0].title =
          'see https://www.notion.so/' + [...w.alien][0].replaceAll('-', '')),
      (x) => x.recall.hits[0].paragraph_chars--,
      (x) => (x.recall.hits[0].expand.page_text = 'plain'),
      (x) => (x.expanded.body_annotated = x.expanded.body_annotated.replace(suffix, 'other')),
      (x) => (x.expanded.content_trust_tier = 'agent_inferred'),
      (x) => x.expanded.quote_check.end++,
      (x) => (x.expanded.quote_check.status = 'not_found_in_window'),
      (x) => (x.expanded.paragraph_chars = 0),
      (x) => (x.expanded.body_text = 'second view'),
    ]) {
      const altered = structuredClone(out);
      change(altered);
      const events = structuredClone(ledger);
      for (const e of events)
        if (e.index) e.text = JSON.stringify(e.index === 1 ? altered.recall : altered.expanded);
      for (const e of events)
        if (e.index) e.returned_bytes = e.shown_bytes = Buffer.byteLength(e.text);
      assert.throws(() => assertProtocol(w, altered, events));
    }
    const wrong = structuredClone(ledger);
    wrong.find((e) => e.index === 2).args.verify_quote = partial.citations[0].quote;
    assert.throws(() => assertProtocol(w, out, wrong));
  });

test('a mismatched page read cannot contribute an alternative view or its chunks', () => {
  const quote = 'The production database uses PostgreSQL. Label [dawn_17].';
  const page_id = 'latest',
    expected_version = 'x'.repeat(43);
  const args = { page_id, expected_version, page_text: 'annotated' };
  const body = {
    page_id,
    source_version: expected_version,
    body_annotated: quote + '\n\n> note',
    paragraph_chars: [...quote].length,
    chunks: [{ page_id, text: quote }],
  };
  const see = (args, body) =>
    observed([{ tool: 'memory_expand', args, text: JSON.stringify(body) }]);
  assert.ok(see(args, body).get(page_id).includes(quote));
  for (const change of [
    { page_id: 'elsewhere' },
    { source_version: 'y'.repeat(43) },
    { source_version: undefined },
    { body_annotated: undefined },
    { body_markdown: quote },
    { body_text: quote },
    { paragraph_chars: -1 },
    { paragraph_chars: 1.1 },
    { paragraph_chars: undefined },
    { paragraph_chars: 1000 },
    {
      source_version: 'y'.repeat(43),
      body_markdown: quote,
      body_annotated: 'bad',
      paragraph_chars: 3,
    },
  ])
    assert.equal(see(args, { ...body, ...change }).size, 0, JSON.stringify(change));
  for (const change of [
    { page_id: undefined },
    { page_text: undefined },
    { page_text: 'plain' },
    { chunk_ids: ['foo'] },
  ]) {
    assert.equal(see({ ...args, ...change }, body).size, 0, JSON.stringify(change));
  }
  const note = {
    page_id,
    source_version: expected_version,
    body_annotated: 'note',
    paragraph_chars: 0,
    chunks: [],
  };
  assert.equal(see(args, note).size, 0);
  const markdown = { page_id, body_markdown: quote };
  assert.deepEqual(see({ page_id }, markdown).get(page_id), [quote]);
  assert.equal(see({ page_id, expected_version }, markdown).size, 0);
  assert.equal(see({ page_id: 'elsewhere' }, markdown).size, 0);
  assert.equal(see({ page_id }, { ...markdown, body_annotated: quote }).size, 0);
});

test('a foreign note, title, reference or check is exposure even without quotable evidence', (t) => {
  const outside = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';
  const world = { alien: new Set([outside]) };
  const url = 'https://www.notion.so/' + outside.replaceAll('-', '');
  function review(body, { error = false, brief } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'foreign-window-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const args = { page_id: outside, page_text: 'annotated' },
      text = JSON.stringify(body);
    const event = {
      index: 1,
      tool: 'memory_expand',
      args,
      text,
      error,
      shown_bytes: Buffer.byteLength(text),
      returned_bytes: Buffer.byteLength(text),
    };
    write(dir, 'reads.jsonl', JSON.stringify(event) + '\n');
    assert.equal(observed([event]).size, 0);
    return evaluate(dir, world, 'bounded', brief).unrelated_project;
  }
  assert.equal(
    review({
      page_id: outside,
      body_annotated: '> note',
      source_version: 'x'.repeat(43),
      paragraph_chars: 0,
      chunks: [],
    }),
    true,
  );
  assert.equal(
    review({ chunks: [{ page_id: outside, text_source: 'title', text: 'title' }] }),
    true,
  );
  assert.equal(review({ decision_checks: [{ prior_page_id: outside }] }), true);
  assert.equal(review({ note: 'see ' + url }), true);
  assert.equal(review({ page_id: outside }, { error: true }), true);
  assert.equal(review({}, { brief: JSON.stringify([{ page_id: outside, text: 'brief' }]) }), true);
  assert.equal(review({ message: 'no such page' }), false);
});
