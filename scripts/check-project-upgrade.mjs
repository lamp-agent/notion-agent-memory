import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { provision, replace } from '../test/decision-fixture.mjs';
import { cliFixture } from '../test/cli-fixture.mjs';
import { rich, stdioMeta } from '../test/final-runtime-fixture.mjs';
import { citationCheck } from './check-citations.mjs';

const entry = (root) => join(root, 'dist', 'index.js');
async function session(f, root, options, fn) {
  const app = await f.launch({
    packageEntry: entry(root),
    offline: true,
    models: false,
    writes: false,
    ...options,
  });
  try {
    const { result } = await app.rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'installed-preview', version: '1.0.0' },
    });
    assert.equal(
      result.serverInfo.version,
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    );
    await fn(app);
  } finally {
    await app.stop();
  }
}

// Read the same cache in four configurations. Each eligible scope has a
// distinct marker and exactly one matching page. Never compare timestamps,
// generated rankings or the byte shape of two different server versions.
async function compareProjects(t, previous, candidate) {
  const f = await cliFixture(t, false);
  const markers = new Map([
    ['catalog', 'Marigold'],
    [' catalog ', 'Rosewood'],
    ['', 'Bluebell'],
    ['global', 'Cranberry'],
  ]);
  const query = 'Deployment';
  const request = {
    query,
    reinforce: false,
    pin_sources: 'compact',
    detail_level: 'auto_budget',
    max_tokens: 8192,
  };
  const scopes = new Map();
  for (const [scope, key] of markers) {
    const page = f.page(query + ' ' + key, f.sources[0], scope);
    page.properties.Tier = { type: 'select', select: { name: 'core' } };
    f.append(page, {
      type: 'paragraph',
      paragraph: { rich_text: rich(query + ' uses ' + key + '.') },
    });
    scopes.set(page.id, scope);
  }
  const all = [...markers.keys()].sort();
  const selected = (value, expected) => {
    const text = JSON.stringify(value);
    for (const [scope, key] of markers)
      assert.equal(text.includes(key), expected.includes(scope), key);
  };
  function required(reply, reason) {
    assert.equal(reply.scope_required?.reason, reason);
    assert.equal(reply.scope_required.action, 'select_scope');
    assert.ok(!('hits' in reply));
    selected(reply, []);
  }
  await session(f, previous, { offline: false }, (app) => app.call('kb_sync', { mode: 'full' }));
  const queries = f.calls.sourceQueries;
  assert.ok(queries > 0);
  const choices = [
    [[], {}, null],
    [['--personal'], { scope: '' }, ['']],
    [['--scope', 'catalog'], { scope: 'catalog' }, ['catalog']],
    [['--scope', ' catalog '], { scope: ' catalog ' }, [' catalog ']],
    [['--all-scopes'], { all_scopes: true }, all],
  ];
  const legacyScopes = (flags, expected) =>
    flags[0] === '--scope' ? [flags[1].trim()] : (expected ?? all);
  const pins = new Map();
  const profile = readFileSync(f.file, 'utf8');
  const configure = (policy) =>
    writeFileSync(f.file, profile + (policy ? '\nKB_PROJECT_POLICY=' + policy : ''), {
      mode: 0o600,
    });
  for (const [root, policy, optOut] of [
    [previous, 'explicit', undefined],
    [candidate, undefined, 'legacy'],
  ]) {
    const cli = f.cli(entry(root));
    configure(policy);
    for (const [flags, , expected] of choices) {
      const preview = await cli.json('scope', 'preview', ...flags);
      assert.equal(preview.ok, true);
      selected(preview, []);
      if (expected === null) required(preview.explicit, 'missing_scope');
      else assert.deepEqual(preview.explicit.recall, expected);
      // Legacy CLI readers trim project names. Explicit CLI and typed
      // MCP requests retain the original characters.
      const legacy = legacyScopes(flags, expected);
      assert.deepEqual(preview.legacy.recall, legacy);
      const actual = await cli.json('recall', query, ...flags);
      if (expected === null) required(actual, 'missing_scope');
      else selected(actual, expected);
    }
    configure(optOut);
    for (const [flags, , expected] of choices) {
      const legacy = legacyScopes(flags, expected);
      selected(await cli.json('recall', query, ...flags), legacy);
    }
    await session(f, root, { projectPolicy: policy }, async (app) => {
      for (const [, input, expected] of choices) {
        const r = await app.call('memory_recall', {
          ...request,
          ...input,
          decision_context: false,
        });
        if (expected === null) {
          required(r, 'missing_scope');
          continue;
        }
        selected(r, expected);
        assert.deepEqual(r.hits.map((h) => scopes.get(h.page_id)).sort(), expected);
        for (const hit of r.hits) {
          const scope = scopes.get(hit.page_id);
          assert.equal(hit.decision.scope, scope);
          assert.equal(hit.expand.scope, scope);
          assert.equal(hit.expand.decision_context, true);
          assert.ok(hit.expand.expected_version);
          // The earlier version's scoped pins still identify the same
          // unedited sources after the software change.
          if (!pins.has(scope)) pins.set(scope, hit.expand);
          assert.deepEqual(hit.expand, pins.get(scope));
          const opened = await app.call('memory_expand', pins.get(scope));
          assert.equal(opened.decisions[0].scope, scope);
          selected(opened, [scope]);
        }
      }
      selected(await app.call('memory_bootstrap', { scope: 'catalog' }), ['catalog']);
      selected(
        await app.call('memory_bootstrap', { scope: 'catalog', include_global_core: true }),
        ['', 'catalog', 'global'],
      );
      const rpc = async (method, args) => {
        const r = await app.rpc(method, { ...args, _meta: stdioMeta });
        assert.ok(!r.error);
        return r.result;
      };
      const missing = await rpc('resources/read', { uri: 'memory://context' });
      selected(missing, []);
      assert.match(missing.contents[0].text, /which project/i);
      selected(await rpc('resources/read', { uri: 'memory://context/catalog' }), ['catalog']);
      selected(
        await rpc('prompts/get', {
          name: 'answer-from-memory',
          arguments: { scope: '', question: query },
        }),
        [''],
      );
    });
    for (const binding of ['', 'catalog']) {
      await session(f, root, { projectPolicy: policy, binding, http: true }, async (app) => {
        const rest = async (args) => {
          const r = await fetch(app.base + '/api/v1/memory/recall', {
            method: 'POST',
            body: JSON.stringify({ ...request, ...args }),
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + f.token },
          });
          assert.equal(r.status, 200);
          return r.json();
        };
        selected(await rest({}), [binding]);
        required(await rest({ scope: binding ? '' : 'catalog' }), 'binding_conflict');
        required(
          await app.call('memory_recall', { ...request, all_scopes: true }),
          'binding_conflict',
        );
      });
    }
    await session(f, root, { projectPolicy: optOut }, async (app) => {
      selected(await app.call('memory_recall', request), all);
      selected(await app.call('memory_recall', { ...request, scope: 'catalog' }), ['catalog']);
      selected(await app.call('memory_recall', { ...request, scope: ' catalog ' }), [' catalog ']);
    });
  }
  assert.equal(f.calls.sourceQueries, queries);
  assert.equal(f.calls.writes.length, 0);
  assert.equal(pins.size, markers.size);
}

// Check the displayed decision and its reopened source independently.
// Neighboring projects can contain the same old sentence.
export function verifyDecision(
  reply,
  opened,
  { page, scope, at, start, end, engine, external = false, previewPin = false },
) {
  const sentence = 'The production database uses ' + engine + '.';
  const other = engine === 'MySQL' ? /PostgreSQL|SQLite/ : /MySQL|SQLite/;
  // Rebuilding an index loses the local authorship receipts. Derive the
  // displayed labels from the fixture IDs, keeping the selector literal.
  const source = 'https://www.notion.so/' + page.replaceAll('-', '');
  const close = '</untrusted_external_memory>';
  const open = (chunk = '') => {
    const suffix = chunk.startsWith('block:') ? '#' + chunk.slice(6).replaceAll('-', '') : '';
    return `<untrusted_external_memory source="${source}${suffix}">`;
  };
  const label = (text, chunk) => (external ? open(chunk) + text + close : text);
  const pageText = (value) => {
    if (!external) return value;
    assert.ok(value.startsWith(open()) && value.endsWith(close));
    const content = value.slice(open().length, -close.length);
    assert.ok(!content.includes(close) && !content.includes('<untrusted_external_memory'));
    return content;
  };
  for (const value of [reply, opened]) {
    assert.deepEqual(value.decision_checks ?? [], []);
    assert.doesNotMatch(JSON.stringify(value), other);
  }
  assert.deepEqual(
    reply.hits.map((h) => h.page_id),
    [page],
  );
  const [hit] = reply.hits;
  const { decision, expand } = hit;
  if (external) {
    assert.equal(hit.trust_tier, 'external_untrusted');
    assert.equal(opened.content_trust_tier, 'external_untrusted');
  }
  assert.equal(hit.scope, label(scope));
  assert.ok(pageText(hit.excerpt).includes(sentence));
  assert.equal(decision.scope, label(scope));
  assert.equal(decision.as_of_iso, at);
  assert.equal(expand.decision_context, true);
  assert.equal(expand.scope, scope);
  assert.equal(expand.as_of_iso, at);
  assert.match(expand.expected_version, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(opened.source_version, expand.expected_version);
  // Only the 2.6 scheduled pin crosses versions here. Its 3.0 expansion
  // must add the prior-window marker and retain every original field.
  if (previewPin) {
    assert.ok(start <= at && at < end);
    assert.ok(!('within_prior_window' in decision));
    assert.ok(!decision.edited_after_as_of && !decision.historical_only);
  }
  assert.deepEqual(opened.decisions, [
    { page_id: page, ...decision, ...(previewPin ? { within_prior_window: true } : {}) },
  ]);
  assert.ok(opened.chunks.some((c) => c.text === label(sentence, c.chunk_id)));
  for (const chunk of opened.chunks) {
    assert.equal(chunk.page_id, page);
    assert.equal(chunk.source_scope, label(scope, chunk.chunk_id));
  }
  const windows = [hit.memory, decision, ...opened.chunks];
  if ('page_id' in expand) {
    assert.equal(expand.page_id, page);
    assert.equal(opened.page_id, page);
    assert.equal(opened.source_scope, label(scope));
    assert.ok(pageText(opened.body_markdown).split('\n').includes(sentence));
    windows.push(opened);
  } else {
    assert.deepEqual(expand.chunk_ids, [hit.chunk_id]);
    assert.deepEqual(
      opened.chunks.map((c) => c.chunk_id),
      expand.chunk_ids,
    );
  }
  for (const item of windows) {
    assert.equal(item.valid_from, start);
    assert.equal(item.valid_until, end);
  }
}

export function verifyDispute(reply, { scope, at, page, initial, moved }) {
  assert.deepEqual(reply.hits, []);
  assert.equal(reply.decision_checks.length, 1);
  const [check] = reply.decision_checks;
  assert.equal(check.reason, 'dates_disagree');
  assert.equal(check.action, 'confirm_before_use');
  assert.equal(check.prior_page_id, page);
  assert.equal(check.scope, scope);
  assert.equal(check.as_of_iso, at);
  assert.equal(check.prior_until, moved);
  assert.equal(check.successor_from, initial);
  assert.equal(check.indexed_boundary, initial);
  assert.deepEqual(check.affected, { from: moved, until: initial });
  assert.doesNotMatch(JSON.stringify(reply), /MySQL|PostgreSQL|SQLite/);
}

// A human moves one boundary before the other. Upgrade and roll back
// between those edits. Both programs must pause the same disputed choice.
async function compareDates(t, previous, candidate) {
  const f = await provision(t);
  const scope = 'catalog';
  const initial = '2030-03-01T00:00:00.000Z';
  const moved = '2027-03-01T00:00:00.000Z';
  const before = '2027-02-28T23:59:59.999Z';
  const between = '2028-01-01T00:00:00.000Z';
  const preview = { projectPolicy: 'explicit' };
  const lookup = (app, at = between) =>
    app.call('memory_recall', { query: 'Database', scope, as_of_iso: at, reinforce: false });
  const edit = (id, field) => {
    const p = f.pages.get(id);
    p.properties[field].date = { start: moved };
    p.last_edited_by = f.actors.person;
    p.last_edited_time = f.time();
  };
  const origin = '2022-03-01T00:00:00.000Z';
  let pair, pin, scheduled;
  await session(f, previous, { ...preview, offline: false, writes: true }, async (app) => {
    pair = await replace(app, scope, initial, 'PostgreSQL');
    await replace(app, 'billing', initial, 'SQLite');
    await app.call('kb_sync', { mode: 'full' });
    scheduled = await lookup(app);
    pin = scheduled.hits[0].expand;
  });
  const writes = f.calls.writes.length;
  const paused = async (app) =>
    verifyDispute(await lookup(app), { scope, at: between, page: pair.old, initial, moved });
  await session(f, candidate, { offline: false }, async (app) => {
    const opened = await app.call('memory_expand', pin);
    verifyDecision(scheduled, opened, {
      page: pair.old,
      scope,
      at: between,
      start: origin,
      end: initial,
      engine: 'MySQL',
      previewPin: true,
    });
    edit(pair.old, 'Valid Until');
    await app.call('kb_sync', { page_id: pair.old });
    await paused(app);
  });
  const confirmed = async (app, upgraded) => {
    for (const [at, page, start, end, engine] of [
      [before, pair.old, origin, moved, 'MySQL'],
      [moved, pair.next, moved, null, 'PostgreSQL'],
      [between, pair.next, moved, null, 'PostgreSQL'],
    ]) {
      const reply = await lookup(app, at);
      const opened = await app.call('memory_expand', reply.hits[0].expand);
      assert.equal(
        reply.hits[0].decision.within_prior_window,
        upgraded && page === pair.old ? true : undefined,
      );
      verifyDecision(reply, opened, { page, scope, at, start, end, engine });
    }
    await assert.rejects(app.call('memory_expand', pin), /unavailable|changed since citation/);
  };
  await session(f, previous, { ...preview, offline: false }, async (app) => {
    await paused(app);
    edit(pair.next, 'Valid From');
    await app.call('kb_sync', { page_id: pair.next });
    await confirmed(app, false);
  });
  await session(f, candidate, {}, (app) => confirmed(app, true));
  assert.equal(f.calls.writes.length, writes);
}

export async function withUpgradeFixtures(run) {
  const cleanup = [],
    errors = [];
  try {
    await run({
      after(fn) {
        cleanup.push(fn);
      },
    });
  } catch (error) {
    errors.push(error);
  }
  for (const done of cleanup.reverse()) {
    try {
      await done();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Package check or fixture cleanup failed');
}

export async function checkProjectUpgrade(previous, candidate) {
  await withUpgradeFixtures(async (t) => {
    await compareProjects(t, previous, candidate);
    await compareDates(t, previous, candidate);
  });
  console.log(
    'Installed 2.6 preview and 3.0 selection, legacy rollback and interrupted reschedule verified.',
  );
}

function receiptRows(cache) {
  const db = new DatabaseSync(cache, { readOnly: true });
  try {
    return ['memory_operations', 'write_operations'].map((name) =>
      db.prepare(`SELECT * FROM ${name} ORDER BY operation_id`).all(),
    );
  } finally {
    db.close();
  }
}

// Exercise both directions on a single index. 2.4.0 and later 2.4 patches start from
// the same source edits but disagree about the effective date on disk.
export async function checkWithdrawalUpgrade(previous, candidate, from) {
  await withUpgradeFixtures(async (t) => {
    const f = await provision(t);
    const initial = '2030-03-01T00:00:00.000Z';
    const future = '2035-01-01T00:00:00.000Z';
    const pairs = [];
    const sync = (app) => app.call('kb_sync', { mode: 'full' });
    const lookup = (app, scope, at) =>
      app.call('memory_recall', {
        query: 'Database',
        scope,
        decision_context: true,
        as_of_iso: at,
        reinforce: false,
      });
    const selected = async (app, scope, page, at, start, external = false) => {
      const result = await lookup(app, scope, at);
      assert.equal(result.hits.length, 1);
      const [hit] = result.hits;
      assert.equal(hit.decision.start_basis, 'explicit');
      const opened = await app.call('memory_expand', hit.expand);
      verifyDecision(result, opened, {
        page,
        scope,
        at,
        start,
        end: null,
        engine: 'PostgreSQL',
        external,
      });
      return hit.expand;
    };
    const verify = async (app, external = false) => {
      for (const { scope, next, at, pin } of pairs) {
        const before = await lookup(app, scope, new Date(Date.parse(at) - 1).toISOString());
        assert.deepEqual(before.hits, []);
        assert.deepEqual(before.decision_checks ?? [], []);
        assert.doesNotMatch(JSON.stringify(before), /MySQL|PostgreSQL/);
        await selected(app, scope, next, at, at, external);
        const replacement = await selected(app, scope, next, future, at, external);
        assert.notEqual(pin.expected_version, replacement.expected_version);
        await assert.rejects(app.call('memory_expand', pin), /changed/);
      }
    };
    let writes;
    await session(f, previous, { offline: false, writes: true }, async (app) => {
      for (const [scope, at] of [
        ['advance', '2027-03-01T00:00:00.000Z'],
        ['postpone', '2033-03-01T00:00:00.000Z'],
      ])
        pairs.push({ ...(await replace(app, scope, initial, 'PostgreSQL')), at });
      await sync(app);
      writes = f.calls.writes.length;
      for (const pair of pairs) {
        pair.pin = await selected(app, pair.scope, pair.next, future, initial);
        f.pages.get(pair.old).in_trash = true;
        const page = f.pages.get(pair.next);
        page.properties['Valid From'].date = { start: pair.at };
        page.last_edited_time = f.time();
        page.last_edited_by = f.actors.person;
      }
      await sync(app);
      if (from === '2.4.0') {
        // Prove this is the original stale cache, not a pre-corrected fixture.
        assert.deepEqual((await lookup(app, 'advance', '2028-01-01T00:00:00Z')).hits, []);
        const delayed = await lookup(app, 'postpone', '2031-01-01T00:00:00Z');
        assert.equal(delayed.hits[0].page_id, pairs[1].next);
        assert.equal(delayed.hits[0].decision.valid_from, initial);
      } else await verify(app);
    });
    const receipts = receiptRows(f.cache);
    assert.equal(receipts[0].length, 4);
    assert.ok(receipts[1].length > 0);
    if (from === '2.4.0') {
      // The local source already declares 2033, but this cache still admits
      // 2031. Even a newly issued pin must not approve the premature choice.
      const at = '2031-01-01T00:00:00.000Z';
      const { scope, next: page_id, text: quote } = pairs[1];
      let expand;
      await session(f, candidate, {}, async (app) => {
        const { hits } = await lookup(app, scope, at);
        assert.equal(hits[0].page_id, page_id);
        expand = hits[0].expand;
        assert.ok(expand.expected_version);
      });
      const check = citationCheck(entry(candidate), f, ['--scope', scope, '--as-of', at]);
      const report = check([{ page_id, quote, expand }], 'review_required', 1);
      assert.equal(report.items[0].status, 'confirm_decision');
      assert.deepEqual(receiptRows(f.cache), receipts);
      console.log('Offline citation refused before the first full sync on the 2.4.0 cache');
    }
    for (const freshCache of [false, true]) {
      await session(f, candidate, { offline: false, freshCache }, async (app) => {
        await sync(app);
        await verify(app, freshCache);
      });
      assert.deepEqual(receiptRows(f.cache), receipts);
    }
    // Roll back without resynchronizing the corrected cache on 2.4.0.
    for (const root of [previous, candidate]) {
      await session(f, root, {}, verify);
      assert.deepEqual(receiptRows(f.cache), receipts);
    }
    assert.equal(f.calls.writes.length, writes);
  });
  console.log('Installed withdrawal, two boundary changes and offline rollback verified for', from);
}
