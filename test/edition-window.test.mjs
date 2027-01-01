import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStore } from '../scripts/evidence-utils.mjs';
import { finalFixture, rich } from './final-runtime-fixture.mjs';

const scope = 'warehouse';
const phrase = 'Cedar rollout';
const paragraph = (f, page, text) =>
  f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(text) } });

test('edition checks use instants and do not reuse results after a block update', (t) => {
  const { engine, positions, close } = buildStore([['Cedar deployment']]);
  t.after(close);
  const { store } = engine;
  const page = positions.values().next().value.page_id;
  const decisions = store.disclosure.decisionWindow;
  const at = '2026-06-19T08:00:00.123+08:00';
  const edited = '2026-06-19T00:00:00.123Z';
  const save = store.db.prepare('UPDATE blocks SET last_edited_time=? WHERE page_id=?');
  for (const value of [
    '2026-06-19T00:00:00.124Z',
    '2026-06-19T00:00:00.123Z',
    '2026-06-18T17:00:00.124-07:00',
    '2026-06-19T08:00:00.122+08:00',
    '2026-06-19T00:00:00.1239Z',
  ]) {
    assert.equal(save.run(value, page).changes, 1);
    assert.equal(decisions.editedAfter(page, edited, at), Date.parse(value) > Date.parse(at));
  }
  assert.equal(decisions.editedAfter(page, '2026-06-19T00:00:00.124Z', at), true);
});

test('block edits warn about historical wording without changing the page date or decision interval', async (t) => {
  const f = await finalFixture(t);
  const page = f.page('Warehouse', f.sources[0], scope);
  const quote = phrase + ' uses mineral mode.';
  const anchor = paragraph(f, page, quote);
  const later = paragraph(f, page, phrase + ' starts at noon.');
  // A different rendering of the same instant must not create an extra hour
  // of uncertainty. A later edit on a different page is irrelevant as well.
  const edit = Date.parse(later.last_edited_time);
  later.last_edited_time = later.last_edited_time.replace('T00:', 'T08:').replace('Z', '+08:00');
  assert.equal(Date.parse(later.last_edited_time), edit);
  paragraph(f, f.page('Other page', f.sources[0], scope), 'Unrelated observations.');
  const app = await f.launch({ models: false, writes: false });
  try {
    await app.call('kb_sync', { mode: 'full' });
    const read = (input) => app.call('memory_expand', input);
    const chunk_id = 'block:' + anchor.id;
    for (const delta of [-1, 0, 1, -1]) {
      const as_of_iso = new Date(edit + delta).toISOString();
      const fields = { scope, decision_context: true, as_of_iso };
      const recalled = await app.call('memory_recall', {
        ...fields,
        query: 'mineral',
        reinforce: false,
      });
      const hit = recalled.hits.find((h) => h.page_id === page.id);
      assert.equal(hit.decision.valid_from, page.last_edited_time);
      assert.equal(hit.decision.valid_until, null);
      const opened = await read({ ...fields, page_id: page.id, verify_quote: quote });
      const selector = { ...fields, chunk_ids: [chunk_id] };
      const one = await read({ ...selector, verify_quote: quote });
      const expand = { ...selector, expected_version: one.source_version };
      const batch = await read({ verify_quotes: [{ expand, quotes: [{ chunk_id, quote }] }] });
      const around = await read({ read_around: { expand, direction: 'after' } });
      const found = await read({ find_mentions: { expand, find: phrase } });
      assert.equal(found.chunks.length, 1);
      const check = batch.quote_checks[0];
      for (const result of [opened, one, check]) assert.equal(result.quote_check.status, 'found');
      for (const item of [hit.decision, opened.decisions[0], one.decisions[0]]) {
        assert.equal(item.edited_after_as_of, delta < 0 ? true : undefined);
        assert.equal(item.historical_wording, delta < 0 ? 'unverified' : undefined);
      }
      for (const item of [opened, one.chunks[0], check.chunk, around, found.chunks[0]]) {
        assert.equal(item.page_last_edited_time, page.last_edited_time);
        assert.equal(item.edited_after_as_of, delta < 0 ? true : undefined);
      }
    }
    const current = await read({ scope, page_id: page.id });
    assert.equal(current.edited_after_as_of, undefined);
    assert.equal(f.calls.writes.length, 0);
  } finally {
    await app.stop();
  }
});
