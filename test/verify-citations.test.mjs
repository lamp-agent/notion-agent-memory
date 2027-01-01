import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runVerify } from '../dist/cli/verify.js';
import { sha } from '../scripts/evidence-utils.mjs';
import { provision, replace } from './decision-fixture.mjs';
import { rich } from './final-runtime-fixture.mjs';
import { checkCitations } from '../scripts/check-citations.mjs';

test('CLI reads stdin without a token and exits nonzero for gaps or an unsettled cache', async () => {
  await checkCitations(fileURLToPath(new URL('../dist/index.js', import.meta.url)));
});

const scope = 'catalog';
const between = '2028-01-01T00:00:00.000Z';
const future = '2030-03-01T00:00:00.000Z';
const before = '2030-02-28T23:59:59.999Z';
const flags = ['--scope', scope, '--as-of', between];
const json = (...citations) => Buffer.from(JSON.stringify({ citations }));

function inspector(f) {
  const cwd = dirname(f.cache);
  const env = { NOTION_DATA_SOURCE_ID: f.sources[0], KB_CACHE_PATH: f.cache };
  const files = () =>
    readdirSync(cwd)
      .filter((name) => join(cwd, name).startsWith(f.cache))
      .map((name) => [name, sha(readFileSync(join(cwd, name)))]);
  async function check(input, args = flags, override = {}) {
    const disk = files();
    const requests = structuredClone(f.calls);
    const options = { cwd, homeDir: cwd, env: { ...env, ...override } };
    const result = await runVerify(
      [...args, '--json'],
      options,
      (async function* () {
        yield input.subarray(0, 3);
        yield input.subarray(3);
      })(),
    );
    assert.deepEqual(files(), disk);
    assert.deepEqual(f.calls, requests);
    assert.doesNotMatch(result.output, /catalog|billing|MySQL|PostgreSQL|PRIVATE|[a-f0-9]{8}-/iu);
    const report = JSON.parse(result.output);
    assert.equal(result.ok, report.ok);
    assert.equal(report.checked, report.items.length);
    return report;
  }
  return { cwd, env, check, files };
}

async function cite(app, page_id, quote, asOf, extra = {}) {
  const selector = {
    page_id,
    scope,
    decision_context: true,
    ...(asOf ? { as_of_iso: asOf } : {}),
    ...extra,
  };
  if (selector.chunk_ids) delete selector.page_id;
  const { source_version } = await app.call('memory_expand', selector);
  assert.ok(source_version);
  return { page_id, quote, expand: { ...selector, expected_version: source_version } };
}

test('offline verification uses the exact decision boundary and rechecks a changed neighbor', async (t) => {
  const f = await provision(t);
  const app = await f.launch({ models: false });
  const { old, next, text } = await replace(app, scope, future, 'PostgreSQL');
  const other = await replace(app, 'billing', future, 'SQLite');
  await app.call('kb_sync', { mode: 'full' });
  const { check } = inspector(f);
  for (const [id, quote, at] of [
    [old, 'MySQL', before],
    [next, text, future],
  ]) {
    const result = await app.call('memory_recall', {
      query: 'database',
      scope,
      as_of_iso: at,
      decision_context: true,
      reinforce: false,
    });
    const hit = result.hits.find((r) => r.page_id === id);
    const input = json({ page_id: id, quote, expand: hit.expand });
    const report = await check(input, ['--scope', scope, '--as-of', at]);
    assert.equal(report.status, 'matched');
    assert.deepEqual(report.items, [{ index: 1, status: 'matched' }]);
    assert.ok(report.oldest_sync_at);
    assert.equal((await check(input)).items[0].status, 'time_mismatch');
  }
  const prior = await cite(app, old, 'MySQL', between);
  const historical = await cite(app, old, 'MySQL', '2025-01-01T00:00:00.000Z');
  assert.equal(
    (await check(json(historical), ['--scope', scope, '--as-of', '2025-01-01'])).items[0].status,
    'edition_unconfirmed',
  );
  const alien = await cite(app, other.old, 'MySQL', between, { scope: 'billing' });
  const mixed = await check(json(prior, alien));
  assert.equal(mixed.ok, false);
  assert.deepEqual(
    mixed.items.map((item) => item.status),
    ['matched', 'scope_mismatch'],
  );
  assert.equal(
    (
      await check(json(prior), ['--as-of', '2028-01-01T08:00:00+08:00'], {
        KB_PROJECT_SCOPE: scope,
      })
    ).ok,
    true,
  );
  assert.equal(
    (await check(json(prior), flags, { KB_PROJECT_SCOPE: 'billing' })).scope_required.reason,
    'binding_conflict',
  );
  assert.equal(
    (await check(json(prior), [], { KB_PROJECT_POLICY: 'legacy' })).scope_required.reason,
    'missing_scope',
  );
  const successor = f.pages.get(next);
  successor.properties['Valid From'].date = { start: '2027-03-01T00:00:00Z' };
  successor.last_edited_time = f.time();
  successor.last_edited_by = f.actors.person;
  await app.call('kb_sync', { page_id: next });
  assert.equal((await check(json(prior))).items[0].status, 'confirm_decision');
  await app.stop();
  assert.equal((await check(json(prior))).items[0].status, 'confirm_decision');
});

function paragraph(f, page, text) {
  return f.append(page, { type: 'paragraph', paragraph: { rich_text: rich(text) } });
}

test('match one original paragraph, keep the complete group pin and enforce the selected sources', async (t) => {
  const f = await provision(t);
  const p = f.page('PRIVATE heading', f.sources[0], scope);
  const statement = '🌍 交接前核对「上海」与 e\u0301。';
  const first = paragraph(f, p, statement);
  const second = paragraph(f, p, 'Not part of the preceding paragraph.');
  const repeated = paragraph(f, p, statement);
  const heading = f.append(p, {
    type: 'heading_2',
    heading_2: { rich_text: rich('PRIVATE secondary') },
  });
  const additional = f.page('Secondary source', f.sources[1], scope);
  paragraph(f, additional, statement);
  const app = await f.launch({ models: false, extras: true });
  await app.call('kb_sync', { mode: 'full' });
  const { check, cwd, env } = inspector(f);
  const atPage = await cite(app, p.id, statement, p.last_edited_time);
  assert.equal(
    (await check(json(atPage), ['--scope', scope, '--as-of', p.last_edited_time])).items[0].status,
    'edition_unconfirmed',
  );
  const firstDate = first.last_edited_time;
  const asOf = (block) =>
    cite(app, p.id, statement, firstDate, block ? { chunk_ids: ['block:' + block.id] } : {});
  const dates = await check(json(await asOf(), await asOf(first), await asOf(repeated)), [
    '--scope',
    scope,
    '--as-of',
    firstDate,
  ]);
  assert.deepEqual(dates.items, [
    { index: 1, status: 'matched', edited_after_as_of: true },
    { index: 2, status: 'matched', edited_after_as_of: true },
    { index: 3, status: 'edition_unconfirmed' },
  ]);
  const one = json(await asOf(first));
  const plain = await runVerify(
    ['--scope', scope, '--as-of', firstDate],
    { cwd, homeDir: cwd, env },
    (async function* () {
      yield one;
    })(),
  );
  assert.equal(plain.ok, true);
  assert.match(plain.output, /^#1 matched \(another block changed later\)$/mu);
  const last = heading.last_edited_time;
  const atLast = await cite(app, p.id, statement, last, { chunk_ids: ['block:' + first.id] });
  assert.deepEqual((await check(json(atLast), ['--scope', scope, '--as-of', last])).items, [
    { index: 1, status: 'matched' },
  ]);
  const fromSecond = await cite(app, additional.id, statement, between);
  assert.equal((await check(json(fromSecond))).items[0].status, 'unavailable');
  assert.equal(
    (await check(json(fromSecond), flags, { KB_EXTRA_DATA_SOURCE_IDS: f.sources[1] })).ok,
    true,
  );
  assert.equal(
    (await check(json(fromSecond), flags, { KB_EXTRA_DATA_SOURCE_IDS: 'notes=' + f.sources[1] }))
      .status,
    'incomplete_sync',
  );
  const chunk_ids = [first, second].map((b) => 'block:' + b.id);
  const group = await cite(app, p.id, statement, between, { chunk_ids });
  const target = { ...group, chunk_id: chunk_ids[0] };
  const asPage = await cite(app, p.id, statement, between, { page_text: 'auto' });
  const changed = (obj, delta) => ({ ...obj, expand: { ...obj.expand, ...delta } });
  const mixed = [chunk_ids[0], 'block:' + heading.id];
  const mixedGroup = await cite(app, p.id, statement, between, { chunk_ids: mixed });
  const paragraphOnly = { ...mixedGroup, chunk_id: mixed[0] };
  assert.deepEqual(
    (
      await check(
        json(
          paragraphOnly,
          { ...mixedGroup, chunk_id: mixed[1], quote: 'PRIVATE secondary' },
          changed(paragraphOnly, { chunk_ids: mixed.slice(0, 1) }),
        ),
      )
    ).items.map((item) => item.status),
    ['matched', 'unavailable', 'stale_pin'],
  );
  const report = await check(
    json(
      asPage,
      target,
      group,
      { ...target, chunk_id: chunk_ids[1] },
      changed(target, { chunk_ids: [...chunk_ids].reverse() }),
      changed(target, { chunk_ids: chunk_ids.slice(0, 1) }),
      changed(asPage, { page_text: 'annotated' }),
      changed(asPage, { tiers: ['semantic'] }),
      changed(asPage, { include_history: true }),
      changed(asPage, { decision_context: false }),
      ...['PRIVATE heading', 'PRIVATE secondary', statement.normalize('NFC'), '。\nNot part'].map(
        (quote) => ({ ...asPage, quote }),
      ),
    ),
  );
  assert.deepEqual(
    report.items.map((v) => v.status),
    [
      'matched',
      'matched',
      'target_mismatch',
      'quote_missing',
      'stale_pin',
      'stale_pin',
      'stale_pin',
      'stale_pin',
      'decision_pin_required',
      'decision_pin_required',
      'quote_missing',
      'quote_missing',
      'quote_missing',
      'quote_missing',
    ],
  );
  assert.equal(report.ok, false);
  assert.equal(
    (await check(json(asPage), flags, { NOTION_DATA_SOURCE_ID: randomUUID() })).status,
    'incomplete_sync',
  );
  p.last_edited_time = f.time();
  paragraph(f, p, 'Later edit unrelated to the quote.');
  await app.call('kb_sync', { page_id: p.id });
  assert.equal((await check(json(target))).items[0].status, 'stale_pin');
  const current = await cite(app, p.id, statement, between);
  assert.equal((await check(json(current))).ok, true);
  p.in_trash = true;
  await app.call('kb_sync', { page_id: p.id });
  assert.equal((await check(json(current))).items[0].status, 'unavailable');
  await app.stop();
});

test('reject empty, unversioned, ambiguous, malformed or oversized input before opening a cache', async (t) => {
  const f = await provision(t);
  const { check } = inspector(f);
  const page_id = randomUUID();
  const entry = {
    page_id,
    quote: 'PRIVATE',
    expand: { page_id, scope, expected_version: 'a'.repeat(43), decision_context: true },
  };
  const valid = json(entry);
  assert.equal((await check(valid)).status, 'missing_cache');
  const raw = valid.toString();
  const invalid = [
    Buffer.alloc(0),
    json(),
    json({ page_id, quote: 'PRIVATE' }),
    json(...Array(17).fill(entry)),
    json({ ...entry, extra: 1 }),
    json({ ...entry, quote: '\ud800' }),
    json({ ...entry, quote: '\0' }),
    Buffer.from(raw.replace('"scope"', '"sco\\u0070e":"billing","scope"')),
    Buffer.from(raw.replace('"quote"', '"quote":"text","quote"')),
    Buffer.from(raw.replace('PRIVATE', 'PRIVATE" bad')),
    Buffer.concat([valid, Buffer.alloc(128 * 1024 - valid.length + 1, 32)]),
    Buffer.concat([
      Buffer.from(raw.slice(0, raw.indexOf('PRIVATE'))),
      Buffer.from([0xff]),
      Buffer.from(raw.slice(raw.indexOf('PRIVATE'))),
    ]),
  ];
  for (const candidate of invalid) assert.equal((await check(candidate)).status, 'invalid_input');
  await assert.rejects(check(valid, ['--as-of', '2027-02-29', '--personal']), /ISO/);
  await assert.rejects(check(valid, ['--scope', scope, '--personal']), /just one/);
  await assert.rejects(check(valid, ['--scope', scope, '--scope=billing']), /once/);
  await assert.rejects(check(valid, [...flags, '--as-of=2031-01-01']), /once/);
});
