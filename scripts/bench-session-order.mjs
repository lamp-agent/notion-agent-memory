// Offline diagnostic only. Read the numeric rankings from bench-lexical.
// No extra session can enter the reader's top five or ten.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const methods = ['project', 'rrf_unicode61', 'rrf_porter', 'agreement'];
const dataset = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const fields = ['hit1', 'all3', 'all5', 'all10'];
const paired = () => ({ correct: 0, wins: 0, ties: 0, losses: 0 });
const result = () => ({
  n: 0,
  changed: 0,
  ...Object.fromEntries(fields.map((k) => [k, paired()])),
});

// Only the three ordered lists are visible at decision time. A promotion
// shifts preceding items by one slot and leaves all other ordering intact.
export function promote(project, unicode61, porter, method) {
  assert.ok(methods.includes(method));
  if (method === 'project' || project.length < 2) return [...project];
  const choices = project.slice(0, 5);
  let best = 0;
  if (method === 'agreement') {
    if (unicode61.length && unicode61[0] === porter[0]) {
      best = Math.max(0, choices.indexOf(unicode61[0]));
    }
  } else {
    const lexical = method === 'rrf_porter' ? porter : unicode61;
    // Reciprocal rank fusion, k = 60. A missing lexical candidate adds zero.
    // Strict comparison leaves equal scores in project order.
    // Compare the sums as fractions, the bounded ranks keep all
    // cross-products exact even if the two contributions are swapped.
    let high = 0;
    let divisor = 1;
    for (const [i, id] of choices.entries()) {
      const pos = lexical.indexOf(id);
      const a = 61 + i;
      const b = 61 + pos;
      const numerator = pos < 0 ? 1 : a + b;
      const denominator = pos < 0 ? a : a * b;
      if (numerator * divisor > high * denominator) {
        high = numerator;
        divisor = denominator;
        best = i;
      }
    }
  }
  return [project[best], ...project.slice(0, best), ...project.slice(best + 1)];
}

function metrics(ordered, expected) {
  const all = (k) => expected.every((id) => ordered.slice(0, k).includes(id));
  return { hit1: expected.includes(ordered[0]), all3: all(3), all5: all(5), all10: all(10) };
}

function validate(list, sessions, isExpected = false) {
  assert.ok(Array.isArray(list) && list.length <= (isExpected ? sessions : 10));
  assert.ok(!isExpected || list.length > 0);
  assert.equal(new Set(list).size, list.length);
  for (const id of list) assert.ok(Number.isSafeInteger(id) && id >= 0 && id < sessions);
}

export function compareOrder(rows) {
  const groups = Object.fromEntries(
    ['overall', 'single', 'multiple'].map((name) => [
      name,
      Object.fromEntries(methods.map((m) => [m, result()])),
    ]),
  );
  assert.ok(Array.isArray(rows) && rows.length > 0);
  for (const { sessions, project, unicode61, porter, expected } of rows) {
    assert.ok(Number.isSafeInteger(sessions) && sessions > 0);
    for (const list of [project, unicode61, porter]) validate(list, sessions);
    validate(expected, sessions, true);
    const before = metrics(project, expected);
    for (const method of methods) {
      const order = promote(project, unicode61, porter, method);
      assert.equal(order.length, project.length);
      assert.deepEqual(new Set(order.slice(0, 5)), new Set(project.slice(0, 5)));
      assert.deepEqual(order.slice(5), project.slice(5));
      const after = metrics(order, expected);
      for (const name of ['overall', expected.length === 1 ? 'single' : 'multiple']) {
        const g = groups[name][method];
        g.n++;
        if (order[0] !== project[0]) g.changed++;
        for (const field of fields) {
          g[field].correct += Number(after[field]);
          const kind = before[field] === after[field] ? 'ties' : after[field] ? 'wins' : 'losses';
          g[field][kind]++;
        }
      }
    }
  }
  return groups;
}

// Every score and comparison is recomputed, including the original controls.
// The input digest identifies a file. It does not verify its provenance.
export function replay(input) {
  const source = JSON.parse(input);
  assert.equal(source.protocol, 'paired-session-fts5-v1');
  assert.equal(source.datasetSha256, dataset);
  assert.equal(source.n, 470);
  assert.equal(source.excluded, 30);
  assert.deepEqual(source.options, {
    scope: '',
    limit: 10,
    reinforce: false,
    detail_level: 'l1',
    decision_context: true,
  });
  for (const key of [
    'engineSha256',
    'runnerSha256',
    'importerSha256',
    'profileSha256',
    'utilsSha256',
  ]) {
    assert.match(source[key], /^[a-f0-9]{64}$/);
  }
  assert.ok(Array.isArray(source.results) && source.results.length === source.n);
  for (const key of ['node', 'sqlite', 'icu']) {
    assert.equal(typeof source[key], 'string');
    assert.ok(source[key].trim());
  }
  const ids = new Set();
  const totals = {};
  const rows = source.results.map((r) => {
    assert.ok(typeof r.id === 'string' && r.id.trim() && !ids.has(r.id) && !r.id.endsWith('_abs'));
    ids.add(r.id);
    assert.match(r.inputSha256, /^[a-f0-9]{64}$/);
    const { expected, sessions } = r;
    assert.ok(Number.isSafeInteger(sessions) && sessions > 0);
    validate(expected, sessions, true);
    const row = { sessions, expected };
    for (const method of ['project', 'unicode61', 'porter']) {
      const { retrieved, ...scores } = r[method];
      validate(retrieved, sessions);
      const { hit1, all5, all10 } = metrics(retrieved, expected);
      assert.deepEqual(scores, { hit1, all5, all10 });
      row[method] = retrieved;
      for (const [field, hit] of Object.entries(scores)) {
        const g = (totals[field] ??= { project: 0, unicode61: paired(), porter: paired() });
        if (method === 'project') g.project += Number(hit);
        else {
          g[method].correct += Number(hit);
          g[method][r.project[field] === hit ? 'ties' : r.project[field] ? 'wins' : 'losses']++;
        }
      }
    }
    return row;
  });
  const sessions = rows.reduce((total, r) => total + r.sessions, 0);
  assert.equal(sessions, 22419);
  assert.deepEqual(totals, source.summary);
  return {
    protocol: 'promote-within-five-v1',
    inputSha256: createHash('sha256').update(input).digest('hex'),
    datasetSha256: source.datasetSha256,
    engineSha256: source.engineSha256,
    sessions,
    groups: compareOrder(rows),
  };
}

if (import.meta.main) {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length || file === '--help') {
    console.log('node scripts/bench-session-order.mjs lexical.json');
    process.exit(file === '--help' && !extra.length ? 0 : 2);
  }
  try {
    console.log(JSON.stringify(replay(readFileSync(file)), null, 2));
  } catch {
    console.error('Expected a full, internally consistent bench-lexical report.');
    process.exitCode = 1;
  }
}
