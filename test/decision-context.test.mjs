import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import test from 'node:test';
import { runCommand } from '../dist/cli/commands.js';
import { runContext } from '../dist/cli/context.js';
import { provision, replace } from './decision-fixture.mjs';
import { stdioMeta } from './final-runtime-fixture.mjs';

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

async function scenario(t) {
  const f = await provision(t);
  const app = await f.launch({ models: false });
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

test('a partial reschedule pauses only the disputed choice, including a gap or overlap on a new index', async (t) => {
  for (const first of ['prior', 'successor']) {
    const { app, f, old, next, other, edit, separate, options } = await scenario(t);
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
    assert.doesNotMatch(JSON.stringify(blocked), /MySQL|PostgreSQL/);
    const reader = await f.launch({ models: false, writes: false, freshCache: true });
    await sync(reader);
    const cold = await recall(reader);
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
test('a postponement survives restart, rejects stale pins and labels historical wording separately', async (t) => {
  const { app, f, old, next, edit } = await scenario(t);
  const prior = await recall(app, { as_of_iso: '2025-01-01T00:00:00Z' });
  const current = prior.hits.find((h) => h.page_id === old);
  assert.equal(current.decision.edited_after_as_of, true);
  assert.equal(current.decision.historical_wording, 'unverified');
  assert.match(current.warnings.join(' '), /wording/);
  const historical = await app.call('memory_expand', current.expand);
  assert.equal(historical.decisions[0].historical_wording, 'unverified');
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
  const { app, old, edit } = await scenario(t);
  edit(old, moved);
  await sync(app);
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
