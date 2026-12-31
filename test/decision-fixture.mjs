import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureLayout } from '../dist/notion/bootstrap-layout.js';
import { bootstrapFixture } from './bootstrap-fresh-fixture.mjs';
import { finalFixture } from './final-runtime-fixture.mjs';

// Read the actual provisioned schema, including any post-creation relation.
// Hand-picking the fields here would mask a regression in the default layout.
export async function provision(t, fixture = finalFixture) {
  const f = await bootstrapFixture(t);
  const request = async (method, path, body) => {
    const response = await fetch(f.origin + '/v1/' + path, {
      method,
      headers: { authorization: 'Bearer fixture-bootstrap', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { primary } = await ensureLayout(request, f.root.id, [], true);
  const source = f.sources.get(primary.dataSourceId);
  return fixture(t, { source });
}

export async function replace(app, scope, cutover, engine) {
  const fields = {
    scope,
    memory_tier: 'semantic',
    epistemic_status: 'fact',
    title: 'Database engine',
  };
  const old = await app.call('memory_remember', {
    ...fields,
    operation_id: randomUUID(),
    text: 'The production database uses MySQL.',
    valid_from: '2022-03-01T00:00:00Z',
    resolution: 'create',
  });
  const text = 'The production database uses ' + engine + '.';
  const next = await app.call('memory_supersede', {
    ...fields,
    operation_id: randomUUID(),
    old_page_id: old.page_id,
    text,
    valid_from: cutover,
  });
  assert.equal(next.action, 'SUPERSEDE');
  assert.notEqual(next.page_id, old.page_id);
  return { scope, old: old.page_id, next: next.page_id, cutover, text };
}
