import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { runContext } from '../dist/cli/context.js';
import { provision, replace } from './decision-fixture.mjs';
import { stdioMeta, rich } from './final-runtime-fixture.mjs';

const future = '2030-03-01T00:00:00.000Z';
const moved = '2027-03-01T00:00:00.000Z';
const between = '2028-01-01T00:00:00.000Z';
const before = '2027-02-28T23:59:59.999Z';
const scope = 'catalog';
const request = {
  query: 'Database',
  scope,
  as_of_iso: between,
  decision_context: true,
  reinforce: false,
};
const recall = (app, options = {}) => app.call('memory_recall', { ...request, ...options });
const sync = (app) => app.call('kb_sync', { mode: 'full' });

async function scenario(t, freshCache = false, projectPolicy) {
  const f = await provision(t);
  const app = await f.launch({ models: false, freshCache, projectPolicy });
  const { old, next } = await replace(app, scope, future, 'PostgreSQL');
  const other = await replace(app, 'billing', future, 'SQLite');
  const separate = await app.call('memory_remember', {
    operation_id: randomUUID(),
    scope,
    title: 'Database backups',
    text: 'Database backups use glacier.',
    valid_from: '2022-03-01T00:00:00Z',
    memory_tier: 'core',
    resolution: 'create',
  });
  await sync(app);
  const edit = (id, date) => {
    const p = f.pages.get(id);
    p.properties[id === old ? 'Valid Until' : 'Valid From'].date = date ? { start: date } : null;
    p.last_edited_time = f.time();
    p.last_edited_by = f.actors.person;
  };
  const dir = dirname(f.cache);
  const options = {
    cwd: dir,
    homeDir: dir,
    env: { NOTION_DATA_SOURCE_ID: f.sources[0], KB_CACHE_PATH: f.cache },
  };
  return { app, f, old, next, other, edit, separate: separate.page_id, options };
}

function paused(result, previous) {
  const { hits, decision_checks } = result;
  assert.equal(decision_checks.length, 1);
  const check = decision_checks[0];
  assert.equal(check.action, 'confirm_before_use');
  assert.equal(check.reason, 'dates_disagree');
  assert.deepEqual(check.affected, { from: moved, until: future });
  assert.equal(check.indexed_boundary, previous);
  assert.doesNotMatch(JSON.stringify(result), /MySQL|PostgreSQL|SQLite/);
  assert.match(check.question, /confirm|verify/i);
  assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
  return hits;
}

test('a scheduled replacement distinguishes the prior interval from an expired or unrelated page', async (t) => {
  const { app, f, old, next, other, separate, options } = await scenario(t);
  const writes = f.calls.writes.length;
  // The offset spelling of the instant must not change which side is returned.
  const last = '2030-03-01T07:59:59.999+08:00';
  for (const pin_sources of [true, 'compact']) {
    const prev = await recall(app, { as_of_iso: last, pin_sources });
    const chosen = prev.hits.find((h) => h.page_id === old);
    assert.equal(chosen.decision.within_prior_window, true);
    assert.equal(chosen.decision.historical_only, undefined);
    assert.equal(chosen.decision.valid_until, future);
    if (pin_sources === true) assert.equal(chosen.memory.epistemic_status, 'superseded');
    assert.equal(
      prev.hits.find((h) => h.page_id === separate).decision.within_prior_window,
      undefined,
    );
    assert.equal(prev.tokens_used, Buffer.byteLength(JSON.stringify(prev)));
    const prior = await app.call('memory_expand', chosen.expand);
    assert.deepEqual(prior.decisions, [{ page_id: old, ...chosen.decision }]);
    // The visible Notion page itself contains a link to its successor.
    // Preserve that text without promoting the linked page to evidence.
    assert.equal(prior.page_id, old);
    assert.ok(JSON.stringify(prior).includes('notion://page/' + next));
    assert.ok(prior.chunks.every((chunk) => chunk.page_id === old));
    assert.ok(
      !JSON.stringify(chosen.decision).replaceAll('-', '').includes(next.replaceAll('-', '')),
    );
    for (const id of [other.old, other.next])
      assert.ok(
        !JSON.stringify([prev, prior]).replaceAll('-', '').includes(id.replaceAll('-', '')),
      );
    assert.doesNotMatch(JSON.stringify([prev, prior]), /PostgreSQL|SQLite/);
    const after = await recall(app, { as_of_iso: future, pin_sources });
    assert.ok(after.hits.some((h) => h.page_id === next));
    assert.ok(after.hits.every((h) => h.page_id !== old && !('within_prior_window' in h.decision)));
    const past = await recall(app, { include_history: true, as_of_iso: future, pin_sources });
    const history = past.hits.find((h) => h.page_id === old);
    assert.equal(history.decision.historical_only, true);
    assert.equal(history.decision.within_prior_window, undefined);
    const expanded = await app.call('memory_expand', history.expand);
    assert.equal(expanded.decisions[0].within_prior_window, undefined);
  }
  const rendered = (at) =>
    runCommand('recall', ['Database', '--scope', scope, '--as-of', at, '--decisions'], options);
  assert.match(await rendered(between), /within .* window before replacement/);
  assert.doesNotMatch(await rendered(future), /window before replacement/);
  assert.equal(f.calls.writes.length, writes);
  await app.stop();
});

test('a partial reschedule pauses only the disputed choice, including a gap or overlap on a new index', async (t) => {
  for (const first of ['prior', 'successor']) {
    const { app, f, old, next, other, edit, separate, options } = await scenario(
      t,
      false,
      'legacy',
    );
    const initial = await recall(app);
    const chosen = initial.hits.find((h) => h.page_id === old);
    assert.equal(chosen.decision.scope, scope);
    assert.equal(chosen.decision.valid_until, future);
    assert.ok(chosen.decision.synced_at);
    assert.equal(chosen.expand.as_of_iso, between);
    assert.equal(chosen.expand.scope, scope);
    assert.ok(chosen.expand.expected_version);
    const prior = await app.call('memory_expand', chosen.expand);
    assert.ok(JSON.stringify(prior).includes('MySQL'));
    const firstId = first === 'prior' ? old : next;
    edit(firstId, moved);
    await app.call('kb_sync', { page_id: firstId });
    // Legacy clients keep the prior confirmed boundary.
    assert.ok((await recall(app, { decision_context: false })).hits.some((h) => h.page_id === old));
    const check = await recall(app);
    assert.deepEqual(
      paused(check, future).map((h) => h.page_id),
      [separate],
    );
    const compact = await recall(app, {
      pin_sources: 'compact',
      detail_level: 'auto_budget',
      max_tokens: 1900,
    });
    assert.ok(compact.tokens_used <= 1900);
    paused(compact, future);
    assert.ok(!JSON.stringify(check).includes(other.old));
    const blocked = await app.call('memory_expand', {
      page_id: old,
      scope,
      as_of_iso: between,
      decision_context: true,
    });
    assert.equal(blocked.decision_checks[0].action, 'confirm_before_use');
    assert.doesNotMatch(JSON.stringify(blocked), /MySQL|PostgreSQL|within_prior_window/);
    const reader = await f.launch({ models: false, writes: false, freshCache: true });
    await sync(reader);
    const cold = await recall(reader);
    assert.deepEqual(await recall(reader, { decision_context: false }), cold);
    if (first === 'prior') assert.ok(!JSON.stringify(cold).includes(old.replaceAll('-', '')));
    // A scheduled successor's name can be the only clue. Its future text
    // cannot be quoted as current evidence.
    for (const query of ['MySQL', 'PostgreSQL']) {
      const gap = await recall(reader, { query });
      assert.equal(gap.decision_checks?.[0].reason, 'dates_disagree', query);
      assert.doesNotMatch(JSON.stringify(gap), /MySQL|PostgreSQL/);
    }
    assert.deepEqual(
      paused(cold, undefined).map((h) => h.page_id),
      [separate],
    );
    assert.ok((await recall(reader, { as_of_iso: before })).hits.some((h) => h.page_id === old));
    assert.ok((await recall(reader, { as_of_iso: future })).hits.some((h) => h.page_id === next));
    const cli = await runCommand(
      'recall',
      ['Database', '--scope', scope, '--as-of', between, '--decisions'],
      options,
    );
    assert.match(cli, /Confirm/i);
    assert.doesNotMatch(cli, /MySQL|PostgreSQL/);
    const brief = await runContext(
      ['--scope', scope, '--query', 'Database', '--decisions', '--as-of', between],
      options,
    );
    assert.match(brief, /Confirm/i);
    assert.doesNotMatch(brief, /MySQL|PostgreSQL/);
    edit(firstId === old ? next : old, moved);
    await sync(app);
    await sync(reader);
    for (const client of [app, reader]) {
      for (const [when, id] of [
        [before, old],
        [moved, next],
        [between, next],
      ]) {
        const at = await recall(client, { as_of_iso: when });
        assert.ok(at.hits.some((h) => h.page_id === id));
        assert.ok(!at.decision_checks?.length);
      }
      const alias = await recall(client, { query: 'MySQL' });
      assert.equal(alias.hits[0].page_id, next);
      assert.ok(
        JSON.stringify(await client.call('memory_expand', alias.hits[0].expand)).includes(
          'PostgreSQL',
        ),
      );
    }
    await assert.rejects(app.call('memory_expand', chosen.expand), /changed|unavailable/);
    await reader.stop();
    await app.stop();
  }
});
test('dated links withhold disputed decisions from both seeds and follow-up searches', async (t) => {
  const { app, old, next, edit, separate } = await scenario(t);
  const at = { scope, as_of_iso: between, decision_context: true };
  async function source(page_id) {
    const { chunks } = await app.call('memory_expand', { page_id, ...at });
    const chunk_ids = [chunks.find((c) => c.chunk_id.startsWith('block:')).chunk_id];
    const { source_version } = await app.call('memory_expand', { chunk_ids, ...at });
    return { ...at, chunk_ids, expected_version: source_version };
  }
  const backup = await source(separate);
  const earlier = await source(old);
  const read = (...sources) =>
    app.call('memory_expand', {
      read_links: {
        sources,
        question: 'Which engine is in production?',
        max_bytes: 8192,
        restore_chunk_ids: backup.chunk_ids,
      },
    });
  const baseline = await read(backup);
  assert.match(JSON.stringify(baseline), /MySQL/);
  assert.doesNotMatch(JSON.stringify(baseline), /PostgreSQL|SQLite/);
  // The original selector still has its old edition. The partner page alone changed.
  edit(next, moved);
  await app.call('kb_sync', { page_id: next });
  const safe = await read(backup);
  assert.match(JSON.stringify(safe), /glacier/);
  assert.doesNotMatch(JSON.stringify(safe), /MySQL|PostgreSQL|SQLite/);
  await assert.rejects(read(backup, earlier), /confirm|verify/i);
  await app.stop();
});

test('a postponement survives restart, rejects stale pins and labels historical wording separately', async (t) => {
  const { app, f, old, next, edit } = await scenario(t, false, 'legacy');
  const prior = await recall(app, { as_of_iso: '2025-01-01T00:00:00Z' });
  const current = prior.hits.find((h) => h.page_id === old);
  assert.equal(current.decision.edited_after_as_of, true);
  assert.equal(current.decision.historical_wording, 'unverified');
  assert.equal(current.decision.within_prior_window, undefined);
  assert.match(current.warnings.join(' '), /wording/);
  const historical = await app.call('memory_expand', current.expand);
  assert.equal(historical.decisions[0].historical_wording, 'unverified');
  assert.equal(historical.decisions[0].within_prior_window, undefined);
  await assert.rejects(
    app.call('memory_expand', { ...current.expand, scope: 'billing' }),
    /unavailable|changed/,
  );
  await assert.rejects(
    app.call('memory_expand', { ...current.expand, decision_context: false }),
    /changed/,
  );
  await assert.rejects(
    app.call('memory_expand', { ...current.expand, as_of_iso: between }),
    /changed/,
  );
  const later = '2033-09-01T00:00:00.000Z';
  const at = '2031-04-01T00:00:00.000Z';
  const chosen = (await recall(app, { as_of_iso: at })).hits.find((h) => h.page_id === next);
  edit(old, later);
  await app.call('kb_sync', { page_id: old });
  await app.stop();
  const reopened = await f.launch({ models: false, writes: false });
  const partial = await recall(reopened, { as_of_iso: at });
  assert.deepEqual(partial.decision_checks[0].affected, { from: future, until: later });
  assert.equal(partial.decision_checks[0].indexed_boundary, future);
  assert.doesNotMatch(JSON.stringify(partial), /MySQL|PostgreSQL/);
  const pinned = await reopened.call('memory_expand', chosen.expand);
  assert.equal(pinned.decision_checks[0].action, 'confirm_before_use');
  assert.doesNotMatch(JSON.stringify(pinned), /PostgreSQL/);
  edit(next, later);
  await sync(reopened);
  for (const [when, id] of [
    [at, old],
    ['2033-08-31T23:59:59.999Z', old],
    [later, next],
  ]) {
    const result = await recall(reopened, { as_of_iso: when });
    assert.equal(result.decision_checks, undefined);
    assert.ok(result.hits.some((h) => h.page_id === id));
  }
  const past = await recall(reopened, { include_history: true, as_of_iso: later });
  assert.equal(past.hits.find((h) => h.page_id === old).decision.historical_only, true);
  await reopened.stop();
});

test('a withdrawn predecessor leaves the same postponed start on shared and rebuilt indexes', async (t) => {
  const { app, f, old, next, edit, separate } = await scenario(t);
  const start = '2033-09-01T00:00:00.000Z';
  const instantBefore = '2033-08-31T23:59:59.999Z';
  edit(next, start);
  await app.call('kb_sync', { page_id: next });
  const pin = (await recall(app, { as_of_iso: start })).hits.find((h) => h.page_id === next).expand;
  const writes = f.calls.writes.length;
  f.pages.get(old).in_trash = true;
  await sync(app);
  await app.stop();
  for (const freshCache of [false, true]) {
    const client = await f.launch({ models: false, writes: false, freshCache });
    if (freshCache) await sync(client);
    const before = await recall(client, { as_of_iso: instantBefore });
    assert.deepEqual(
      before.hits.map((hit) => hit.page_id),
      [separate],
    );
    assert.doesNotMatch(JSON.stringify(before), /MySQL|PostgreSQL|SQLite/);
    const current = await recall(client, { as_of_iso: start });
    const hit = current.hits.find((h) => h.page_id === next);
    assert.equal(hit.decision.valid_from, start);
    assert.equal(hit.decision.start_basis, 'explicit');
    assert.equal(current.decision_checks, undefined);
    const expanded = await client.call('memory_expand', hit.expand);
    assert.equal(expanded.decisions[0].valid_from, start);
    if (!freshCache) await assert.rejects(client.call('memory_expand', pin), /changed/);
    await client.stop();
  }
  assert.equal(f.calls.writes.length, writes);
});

test('changed relations, withdrawn pages and wrong projects do not authorize a decision', async (t) => {
  const { app, f, old, next, other } = await scenario(t);
  const original = f.pages.get(old);
  for (const [relation, reason] of [
    [[other.next], 'check_relationship'],
    [[], 'check_relationship'],
    [[next, other.next], 'check_relationship'],
  ]) {
    original.properties['Superseded By'].relation = relation.map((id) => ({ id }));
    original.last_edited_time = f.time();
    original.last_edited_by = f.actors.person;
    await sync(app);
    const result = await recall(app);
    assert.equal(result.decision_checks?.[0].reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /MySQL|PostgreSQL|SQLite|billing/);
    assert.ok(!JSON.stringify(result).includes(other.next));
  }
  original.properties['Superseded By'].relation = [{ id: next }];
  original.last_edited_time = f.time();
  f.pages.get(next).in_trash = true;
  await sync(app);
  const removed = await recall(app);
  assert.equal(removed.decision_checks?.[0].reason, 'missing_evidence');
  assert.ok(!JSON.stringify(removed).includes(next));
  assert.doesNotMatch(JSON.stringify(removed), /MySQL|PostgreSQL/);
  await app.stop();
});

test('session bootstrap and both MCP prompts pause a disputed core item without suppressing independent work', async (t) => {
  const { app, f, old, next, edit, separate } = await scenario(t);
  for (const id of [old, next]) {
    const p = f.pages.get(id);
    // This case is authored by a person. A cold index correctly demotes
    // unverified bot-authored core pages to ordinary semantic memories.
    p.created_by = f.actors.person;
    p.properties.Tier.select = { name: 'core' };
    p.last_edited_time = f.time();
    p.last_edited_by = f.actors.person;
  }
  edit(old, moved);
  await sync(app);
  const boot = await app.call('memory_bootstrap', {
    scope,
    as_of_iso: between,
    decision_context: true,
  });
  const fresh = await f.launch({ models: false, writes: false, freshCache: true });
  await sync(fresh);
  const cold = await fresh.call('memory_bootstrap', {
    scope,
    as_of_iso: between,
    decision_context: true,
  });
  assert.match(cold.warnings.join(' '), /Confirm/);
  assert.doesNotMatch(cold.context, /MySQL|PostgreSQL/);
  await fresh.stop();
  assert.match(boot.context, new RegExp(separate));
  assert.match(boot.warnings.join(' '), /Confirm/);
  assert.doesNotMatch(boot.context, /MySQL|PostgreSQL|SQLite/);
  for (const [name, args] of [
    ['load-user-context', { task: 'Database' }],
    ['answer-from-memory', { question: 'Database' }],
  ]) {
    const reply = await app.rpc('prompts/get', {
      _meta: stdioMeta,
      name,
      arguments: { ...args, scope, decision_context: 'true', as_of_iso: between },
    });
    assert.ok(reply.result?.messages?.length, JSON.stringify(reply.error));
    const result = JSON.stringify(reply.result);
    assert.match(result, /Confirm/);
    assert.doesNotMatch(result, /MySQL|PostgreSQL|SQLite/);
  }
  await app.stop();
});

test('a bounded response never drops the decision warning to fit a disputed excerpt', async (t) => {
  const { app, old, edit, options } = await scenario(t);
  edit(old, moved);
  await sync(app);
  const short = await runContext(
    [
      '--decisions',
      '--query',
      'Database',
      '--scope',
      scope,
      '--as-of',
      between,
      '--max-tokens',
      '220',
    ],
    options,
  );
  assert.match(short, /Confirm/);
  assert.ok(Buffer.byteLength(short) <= 220);
  for (const max_tokens of [725, 850, 1600, 3500]) {
    const result = await recall(app, {
      max_tokens,
      detail_level: 'auto_budget',
      pin_sources: 'grouped',
    });
    paused(result, future);
    assert.ok(result.tokens_used <= max_tokens);
  }
  await app.stop();
});
test('two incompatible proposals include the retained boundary and never turn an expired page into current evidence', async (t) => {
  const { app, edit, old, next } = await scenario(t);
  edit(old, moved);
  await app.call('kb_sync', { page_id: old });
  edit(next, between);
  await app.call('kb_sync', { page_id: next });
  const at = '2029-06-01T00:00:00.000Z';
  const report = await recall(app, { as_of_iso: at });
  paused(report, future);
  const details = await app.call('memory_expand', {
    decision_context: true,
    scope,
    as_of_iso: at,
    page_id: old,
  });
  assert.equal(details.decision_checks[0].indexed_boundary, future);
  assert.doesNotMatch(JSON.stringify(details), /MySQL/);
  await app.stop();
});

test('a cold gap, an inaccessible successor and a one-hit limit keep other decisions available', async (t) => {
  const { app, f, old, next, edit, separate } = await scenario(t);
  edit(old, moved);
  await sync(app);
  const one = await recall(app, { limit: 1, query: 'MySQL Database' });
  assert.equal(one.hits[0].page_id, separate);
  assert.equal(one.decision_checks[0].action, 'confirm_before_use');
  const independent = f.page('PostgreSQL backup ticket', f.sources[0], scope);
  f.append(independent, {
    type: 'paragraph',
    paragraph: { rich_text: rich('PostgreSQL backup owner.') },
  });
  const fresh = await f.launch({ models: false, writes: false, freshCache: true });
  await sync(fresh);
  const search = await recall(fresh, { query: 'PostgreSQL' });
  assert.equal(search.decision_checks[0].reason, 'dates_disagree');
  assert.deepEqual(
    search.hits.map((h) => h.page_id),
    [independent.id],
  );
  assert.ok(!JSON.stringify(search).includes(next));
  await fresh.stop();
  f.pages.get(old).properties['Superseded By'].relation = [];
  f.pages.get(next).in_trash = true;
  // Drop the unrelated project too so there are no replacement edges.
  for (const p of f.pages.values())
    if (p.properties.Scope.rich_text[0]?.plain_text === 'billing') p.in_trash = true;
  const empty = await f.launch({ models: false, writes: false, freshCache: true });
  await sync(empty);
  const orphan = await recall(empty, { query: 'MySQL' });
  assert.deepEqual(orphan.hits, []);
  assert.equal(orphan.decision_checks[0].action, 'confirm_before_use');
  assert.doesNotMatch(JSON.stringify(orphan), /MySQL|PostgreSQL/);
  await empty.stop();
  await app.stop();
});

test('opted-in CLI reads preserve exact project names and discover a token-free project cache', async (t) => {
  const { app, f, options } = await scenario(t);
  const exact = ' catalog ';
  const other = f.page('glacier padded', f.sources[0], exact);
  f.append(other, {
    type: 'paragraph',
    paragraph: { rich_text: rich('glacier belongs to padded project.') },
  });
  await sync(app);
  await app.stop();
  const homeDir = options.homeDir;
  const project = join(homeDir, 'project');
  mkdirSync(project);
  mkdirSync(join(homeDir, '.notion-agent-memory'), { recursive: true });
  writeFileSync(
    join(homeDir, '.notion-agent-memory', '.env'),
    'NOTION_TOKEN=fixture-notion\nNOTION_DATA_SOURCE_ID=' +
      f.sources[1] +
      '\nKB_CACHE_PATH=empty.sqlite',
  );
  writeFileSync(
    join(project, '.env'),
    'NOTION_DATA_SOURCE_ID=' + f.sources[0] + '\nKB_CACHE_PATH=' + f.cache,
  );
  writeFileSync(join(project, '.notion-memory.json'), JSON.stringify({ scope: exact }));
  for (const args of [['--scope', exact], ['--auto-scope']]) {
    const local = { cwd: project, homeDir, env: {} };
    const flags = [...args, '--decisions', '--as-of', between];
    const hit = await runCommand('recall', ['glacier', ...flags], local);
    const brief = await runContext(['--query', 'glacier', ...flags], local);
    for (const output of [hit, brief]) {
      assert.match(output, /padded/);
      assert.doesNotMatch(output, /backups use/);
    }
  }
});

test('bootstrap checks both ends when a core successor starts before the original page', async (t) => {
  const { app, f, old, next, edit, options } = await scenario(t, true);
  for (const id of [old, next]) {
    const p = f.pages.get(id);
    p.created_by = p.last_edited_by = f.actors.person;
    p.properties.Tier.select = { name: 'core' };
    p.last_edited_time = f.time();
  }
  f.pages.get(old).properties['Valid From'].date = { start: '2029-01-01T00:00:00.000Z' };
  edit(next, moved);
  await app.stop();
  const cold = await f.launch({ models: false, writes: false });
  await sync(cold);
  const query = 'PostgreSQL';
  const search = await recall(cold, { query });
  assert.equal(search.decision_checks[0].reason, 'invalid_interval');
  assert.deepEqual(search.hits, []);
  const boot = await cold.call('memory_bootstrap', {
    scope,
    as_of_iso: between,
    decision_context: true,
  });
  assert.doesNotMatch(boot.context, /MySQL|PostgreSQL|SQLite/);
  assert.match(boot.warnings.join(' '), /Confirm/);
  await cold.stop();
  for (const args of [[], ['--query', 'Database']]) {
    const brief = await runContext(
      [...args, '--scope', scope, '--as-of', between, '--decisions'],
      options,
    );
    assert.doesNotMatch(brief, /MySQL|PostgreSQL|SQLite/);
    assert.match(brief, /Confirm/);
  }
});

test('a tier-restricted comparison labels the disputed project without naming hidden endpoints', async (t) => {
  const { app, f, old, next, edit } = await scenario(t);
  const page = f.pages.get(old);
  page.created_by = page.last_edited_by = f.actors.person;
  page.properties.Tier.select = { name: 'core' };
  edit(old, moved);
  await sync(app);
  const comparison = await app.call('memory_recall', {
    query: 'Database',
    tiers: ['semantic'],
    all_scopes: true,
    as_of_iso: between,
  });
  const check = comparison.decision_checks?.find((item) => item.scope?.includes(scope));
  assert.ok(check, JSON.stringify(comparison.decision_checks));
  assert.equal(check.reason, 'missing_evidence');
  for (const secret of [old, next, moved, future])
    assert.ok(!JSON.stringify(check).includes(secret));
  await app.stop();
});
