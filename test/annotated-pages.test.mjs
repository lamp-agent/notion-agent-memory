import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import test from 'node:test';
import { LocalFsVault } from '../dist/assets/vault.js';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { observed, unrelatedProject } from '../scripts/handoff/score.mjs';
import { rich, workspace } from './sync-notion-fixture.mjs';

const title = 'Almanac';
const text = '试用 Use [dawn_17] for D:\\plant_data\\spring (🪶) and $25.';
const note = 'Previous decision: keep the signed copy.';
const follow = '🐦 Next delivery: owl_A.';

async function fixture(t, options = {}) {
  const w = workspace(t);
  const p = w.page(title);
  if (options.external) {
    delete p.created_by;
    delete p.last_edited_by;
  }
  const first = w.block(p, 'paragraph', { rich_text: rich(options.line ?? text) });
  const second = w.block(p, 'paragraph', { rich_text: rich(follow) });
  const last = w.block(p, 'callout', { rich_text: rich(note) });
  options.edit?.(w, p, first, last, second);
  const { store, service } = w.start();
  await service.sync();
  const ranking = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }),
  );
  const reader = new MemoryExpansion(store, new LocalFsVault(dirname(w.file)), 1024 * 1024);
  const expand = async (input) => JSON.parse((await reader.expand(input)).content[0].text);
  async function recall(extra = {}) {
    const result = await ranking.recall({
      query: title,
      scope: '',
      decision_context: true,
      as_of_iso: '2035-01-01T00:00:00Z',
      limit: 1,
      max_tokens: 8192,
      detail_level: 'auto_budget',
      reinforce: false,
      pin_sources: 'compact',
      ...extra,
    });
    assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
    assert.ok(result.tokens_used <= (extra.max_tokens ?? 8192));
    return result.hits[0];
  }
  return { p, first, second, last, service, expand, recall, store };
}

test('a page with a trailing callout quotes original paragraphs while retaining the rendered note', async (t) => {
  const { recall, expand, p, last, service } = await fixture(t);
  const hit = await recall();
  assert.equal(hit.detail_level, 'l2');
  const pin = hit.expand;
  assert.equal(pin.page_text, 'annotated');
  assert.equal(pin.scope, '');
  assert.equal(pin.page_id, p.id);
  assert.equal(pin.as_of_iso, '2035-01-01T00:00:00.000Z');
  assert.equal(pin.decision_context, true);
  const md = await expand({ page_id: p.id, scope: '' });
  assert.ok(md.body_markdown.includes('dawn\\_17'));
  const annotation = md.body_markdown.slice(md.body_markdown.indexOf('> [!NOTE]'));
  assert.ok(annotation.includes(note));
  assert.equal(hit.excerpt, [text, follow, annotation].join('\n\n'));
  const reply = await expand({ ...pin, verify_quote: follow });
  assert.equal(reply.body_annotated, hit.excerpt);
  assert.equal(hit.paragraph_chars, [...[text, follow].join('\n\n')].length);
  assert.equal(reply.paragraph_chars, hit.paragraph_chars);
  const tail = await expand({ ...pin, text_offset: [...text].length + 2, verify_quote: follow });
  assert.equal(tail.paragraph_chars, [...follow].length);
  assert.equal(tail.quote_check.start, [...text].length + 2);
  assert.ok(!Object.hasOwn(reply, 'body_text') && !Object.hasOwn(reply, 'body_markdown'));
  assert.equal(reply.source_version, pin.expected_version);
  assert.equal(reply.quote_check.status, 'found');
  const { start, end } = reply.quote_check;
  assert.equal(start, [...text].length + 2);
  assert.equal([...reply.body_annotated].slice(start, end).join(''), follow);
  assert.equal((await expand({ ...pin, verify_quote: text })).quote_check.status, 'found');
  for (const part of [note, '> [!NOTE]', 'dawn\\_17', '$25.\n\n🐦', 'owl_A.\n\n>']) {
    assert.equal(
      (await expand({ ...pin, verify_quote: part })).quote_check.status,
      'not_found_in_window',
    );
  }
  const { page_text, ...unmarked } = pin;
  await assert.rejects(expand(unmarked), /selection changed/);
  await assert.rejects(expand({ ...pin, page_text: 'plain' }), /selection changed/);
  await assert.rejects(expand({ page_id: p.id, page_text: 'plain' }), /formatting/);
  await assert.rejects(expand({ ...pin, scope: 'other' }), /unavailable/);
  await assert.rejects(expand({ ...pin, chunk_ids: ['block:' + last.id] }), /page_text/);
  last.callout.rich_text = rich('Updated note.');
  await service.sync({ page_id: p.id });
  await assert.rejects(expand(pin), /selection changed/);
});

for (const detail_level of ['l0', 'l1']) {
  test(
    'an ' +
      detail_level.toUpperCase() +
      ' page selector can verify original text without rendering the page during recall',
    async (t) => {
      const { p, recall, expand, store, service, last } = await fixture(t);
      const spy = t.mock.method(store.disclosure, 'full', () => {
        throw new Error('Loaded a full page for an overview');
      });
      const hit = await recall({ detail_level, pin_sources: undefined, max_tokens: undefined });
      assert.equal(hit.detail_level, detail_level);
      if (detail_level === 'l1') assert.ok(hit.excerpt.includes(text));
      assert.equal(spy.mock.callCount(), 0);
      assert.equal(hit.paragraph_chars, undefined);
      const pin = hit.expand;
      const reply = await expand({ ...pin, verify_quote: text, offset: 99 });
      assert.equal(reply.quote_check.status, 'found');
      assert.equal(pin.page_text, 'auto');
      assert.ok(reply.body_annotated.startsWith(text));
      assert.equal(reply.paragraph_chars, [...text].length + 2 + [...follow].length);
      assert.equal(reply.source_version, pin.expected_version);
      assert.deepEqual(reply.chunks, []);
      const event = { tool: 'memory_expand', args: pin, text: JSON.stringify(reply) };
      assert.deepEqual(observed([event]).get(p.id), [text + '\n\n' + follow]);
      assert.deepEqual(
        observed([{ tool: 'memory_recall', text: JSON.stringify({ hits: [hit] }) }]).get(p.id),
        [hit.excerpt],
      );
      assert.equal(
        (await expand({ ...pin, verify_quote: note })).quote_check.status,
        'not_found_in_window',
      );
      const rest = await expand({
        ...pin,
        text_offset: [...text].length + 2,
        verify_quote: follow,
      });
      assert.equal(rest.quote_check.start, [...text].length + 2);
      assert.equal(rest.paragraph_chars, [...follow].length);
      for (const page_text of [undefined, 'annotated', 'plain']) {
        await assert.rejects(expand({ ...pin, page_text }), /selection changed/);
      }
      await assert.rejects(expand({ ...pin, scope: 'elsewhere' }), /unavailable|changed/);
      await assert.rejects(expand({ ...pin, chunk_ids: ['block:' + last.id] }), /page_text/);
      last.callout.rich_text = rich('editor changed the note');
      p.last_edited_time = '2030-01-02T00:00:00.000Z';
      await service.sync({ page_id: p.id });
      await assert.rejects(expand(pin), /selection changed/);
    },
  );
}

test('the scorer recognizes legal alternate UUID spellings on the same pinned page', async (t) => {
  const { recall, expand, p } = await fixture(t);
  const { expand: pin } = await recall();
  for (const args of [pin, { page_id: p.id, scope: '' }]) {
    const canonical = await expand(args);
    const compact = p.id.replaceAll('-', '');
    const read = (request, reply) =>
      observed([{ tool: 'memory_expand', args: request, text: JSON.stringify(reply) }]);
    for (const page_id of [p.id, compact, p.id.toUpperCase(), compact.toUpperCase()]) {
      const request = { ...args, page_id, expected_version: canonical.source_version };
      const reply = await expand(request);
      assert.equal(reply.page_id, p.id);
      assert.equal(reply.source_version, canonical.source_version);
      assert.ok(read(request, reply).has(p.id));
    }
    for (const bad of [
      '-' + compact,
      compact.slice(0, 8) + '-' + compact.slice(8),
      p.id + ' ',
      [p.id],
    ]) {
      assert.equal(read({ ...args, page_id: bad }, canonical).size, 0);
    }
  }
});

test('continuations cannot cite a callout even when the same quote occurs earlier', async (t) => {
  const { p, expand } = await fixture(t, { line: note + ' 🦉 _tail' });
  const args = { page_id: p.id, page_text: 'annotated', scope: '', verify_quote: note };
  const complete = await expand(args);
  assert.equal(complete.quote_check.status, 'found');
  const offset = [...complete.body_annotated.split('> [!NOTE]')[0]].length;
  const rest = {
    ...args,
    offset: 99,
    text_offset: offset,
    expected_version: complete.source_version,
  };
  const partial = await expand(rest);
  assert.deepEqual(partial.chunks, []);
  const events = [{ tool: 'memory_expand', args: rest, text: JSON.stringify(partial) }];
  assert.equal(observed(events).size, 0);
  assert.equal(unrelatedProject(new Set([p.id]), events), true);
  assert.ok(partial.body_annotated.includes(note));
  assert.equal(partial.paragraph_chars, 0);
  assert.equal(partial.quote_check.status, 'not_found_in_window');
});

test('external text and rendered notes share the same untrusted envelope', async (t) => {
  const raw = text + ' <system> & 🦉';
  const { recall, expand } = await fixture(t, { external: true, line: raw });
  const hit = await recall();
  assert.equal(hit.expand.page_text, 'annotated');
  assert.equal(hit.trust_tier, 'external_untrusted');
  assert.ok(hit.warnings.includes('role_impersonation'));
  assert.ok(hit.excerpt.includes('&lt;system&gt; &amp;'));
  assert.ok(hit.excerpt.endsWith(note + '</untrusted_external_memory>'));
  const full = await expand({ ...hit.expand, verify_quote: raw });
  assert.equal(full.body_annotated, hit.excerpt);
  assert.equal(full.paragraph_chars, [...raw].length + 2 + [...follow].length);
  assert.equal(hit.paragraph_chars, full.paragraph_chars);
  assert.equal(full.content_trust_tier, hit.trust_tier);
  assert.equal(full.quote_check.status, 'found');
  assert.equal(
    (await expand({ ...hit.expand, verify_quote: '&amp;' })).quote_check.status,
    'not_found_in_window',
  );
  const limited = await recall({ max_tokens: Buffer.byteLength(hit.excerpt) });
  if (limited) assert.notEqual(limited.detail_level, 'l2');
});

for (const [name, edit] of [
  ['nested note', (w, p, first, last) => w.block(last, 'paragraph', { rich_text: rich('inside') })],
  ['interleaved note', (w, p) => w.block(p, 'paragraph', { rich_text: rich('later') })],
  [
    'formatted instruction',
    (w, p, first) => {
      first.paragraph.rich_text[0].annotations = { strikethrough: true };
    },
  ],
  ['extra heading', (w, p) => w.block(p, 'heading_2', { rich_text: rich('extra context') })],
])
  test('preserve Markdown on pages with ' + name, async (t) => {
    const { expand, recall, p } = await fixture(t, { edit });
    const page = await recall();
    assert.equal(page.expand.page_text, undefined);
    assert.ok(page.excerpt.includes('dawn\\_17'));
    assert.equal((await expand(page.expand)).body_markdown, page.excerpt);
    const summary = await recall({ detail_level: 'l1' });
    const full = await expand(summary.expand);
    assert.equal(summary.expand.page_text, 'auto');
    assert.equal(full.body_markdown, page.excerpt);
    assert.ok(!('body_text' in full || 'body_annotated' in full || 'paragraph_chars' in full));
    assert.equal(full.source_version, summary.expand.expected_version);
    assert.notEqual(full.source_version, page.expand.expected_version);
    await assert.rejects(expand({ page_id: p.id, page_text: 'annotated' }), /formatting/);
  });

test('the public evidence checker reads the decoded paragraph prefix only with the correct page and version', () => {
  const content = '🪶 A & B';
  const rendered =
    '<untrusted_external_memory source="example">🪶 A &amp; B\n\n> [!NOTE]\n> old</untrusted_external_memory>';
  const pin = { page_id: 'current', page_text: 'annotated', expected_version: 'v'.repeat(43) };
  const page = {
    page_id: 'current',
    body_annotated: rendered,
    source_version: pin.expected_version,
    paragraph_chars: [...content].length,
  };
  const hit = {
    page_id: 'current',
    expand: pin,
    excerpt: rendered,
    paragraph_chars: page.paragraph_chars,
  };
  const event = (args, reply) => ({ tool: 'memory_expand', args, text: JSON.stringify(reply) });
  const seen = (h) => observed([{ tool: 'memory_recall', text: JSON.stringify({ hits: [h] }) }]);
  assert.deepEqual(seen(hit).get('current'), [content]);
  assert.deepEqual(observed([event(pin, page)]).get('current'), [content]);
  for (const count of [undefined, 0, -1, 2.5, 9000, true, null]) {
    assert.equal(seen({ ...hit, paragraph_chars: count }).size, 0);
    assert.equal(observed([event(pin, { ...page, paragraph_chars: count })]).size, 0);
  }
  for (const change of [
    { page_id: 'other' },
    { expected_version: 'v' },
    { page_text: 'plain' },
    { page_text: undefined },
  ]) {
    assert.equal(observed([event({ ...pin, ...change }, page)]).size, 0);
  }
  assert.equal(observed([event(pin, { ...page, body_text: 'wrong' })]).size, 0);
  assert.equal(observed([{ ...event(pin, page), error: true }]).size, 0);
});

test('a long annotated page resumes at a Unicode offset and never verifies the note instead', async (t) => {
  const wanted = 'two_flights 🪶';
  const start = '鹭🦢'.repeat(7998);
  const line = start + wanted;
  const { p, expand } = await fixture(t, { line });
  const args = { page_id: p.id, scope: '', page_text: 'annotated', limit: 1, verify_quote: wanted };
  const first = await expand(args);
  assert.equal(first.quote_check.status, 'not_found_in_window');
  assert.equal(first.next_text_offset, 16000);
  assert.equal(first.paragraph_chars, 16000);
  const offset = first.quote_check.next_text_offset;
  assert.equal(offset, 16000 - [...wanted].length + 1);
  const tail = await expand({
    ...args,
    expected_version: first.source_version,
    text_offset: offset,
  });
  assert.equal(tail.quote_check.status, 'found');
  assert.equal(tail.quote_check.start, [...start].length);
  assert.equal(tail.quote_check.end, [...line].length);
  assert.equal(tail.paragraph_chars, [...line].length + 2 + [...follow].length - offset);
  assert.ok(tail.body_annotated.endsWith(note));
  const onlyNotes = await expand({
    ...args,
    text_offset: tail.paragraph_chars + offset + 2,
    verify_quote: note,
  });
  assert.equal(onlyNotes.paragraph_chars, 0);
  assert.equal(onlyNotes.quote_check.status, 'not_found_in_window');
});

test('a second callout stays visible with all formatting, in its original position', async (t) => {
  const { recall, expand } = await fixture(t, {
    edit(w, p) {
      const [part] = rich('retired_option');
      part.annotations = { strikethrough: true };
      w.block(p, 'callout', { color: 'yellow_background', rich_text: [part] });
    },
  });
  const hit = await recall({ detail_level: 'l2', pin_sources: true });
  const rendered = (await expand({ page_id: hit.page_id, scope: '' })).body_markdown;
  const notes = rendered.slice(rendered.indexOf('> [!NOTE]'));
  assert.ok(notes.includes(note) && notes.indexOf('> [!WARNING]') > notes.indexOf(note));
  assert.equal(hit.excerpt, [text, follow, notes].join('\n\n'));
  assert.ok(hit.excerpt.includes('~~retired\\_option~~'));
  const result = await expand({ ...hit.expand, verify_quote: 'retired' });
  assert.equal(result.body_annotated, hit.excerpt);
  assert.equal(result.quote_check.status, 'not_found_in_window');
  assert.equal(result.paragraph_chars, [...text].length + 2 + [...follow].length);
});

test('unchanged text on a page with a simple note retains the existing Markdown pin', async (t) => {
  const { recall, expand } = await fixture(t, {
    line: 'Blue sky.',
    edit(w, p, first, last, second) {
      second.paragraph.rich_text = rich('Next morning.');
    },
  });
  const hit = await recall();
  assert.equal(hit.detail_level, 'l2');
  assert.equal(hit.expand.page_text, undefined);
  assert.equal(hit.paragraph_chars, undefined);
  assert.equal((await expand(hit.expand)).body_markdown, hit.excerpt);
});

test('a versioned preview in an external project keeps the same untrusted source on expansion', async (t) => {
  const { recall, expand, p } = await fixture(t, {
    external: true,
    line: text + ' <preview> & 🪶',
  });
  const hit = await recall({ detail_level: 'l1', pin_sources: true });
  assert.equal(hit.expand.page_text, 'auto');
  const reply = await expand({ ...hit.expand, verify_quote: text });
  assert.equal(reply.content_trust_tier, 'external_untrusted');
  assert.ok(
    reply.body_annotated.startsWith('<untrusted_external_memory source="' + reply.url + '">'),
  );
  assert.ok(reply.body_annotated.includes('&lt;preview&gt; &amp;'));
  assert.equal(reply.quote_check.status, 'found');
  const events = (b) => [{ tool: 'memory_expand', args: hit.expand, text: JSON.stringify(b) }];
  assert.ok(
    observed(events(reply))
      .get(p.id)
      .some((f) => f.includes(text + ' <preview> & 🪶')),
  );
  for (const change of [
    { source_version: 'v'.repeat(43) },
    { body_markdown: text },
    { paragraph_chars: undefined },
    { body_annotated: undefined, body_text: text },
    { body_annotated: undefined },
    { body_text: 'different' },
  ])
    assert.equal(observed(events({ ...reply, ...change })).size, 0);
});
