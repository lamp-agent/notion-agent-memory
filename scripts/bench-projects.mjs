import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: opts } = parseArgs({
  options: {
    baseline: { type: 'string' },
    rounds: { type: 'string', default: '5' },
    'scheduled-pairs': { type: 'string' },
    identical: { type: 'boolean' },
    analyze: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
const rounds = Number(opts.rounds);
const scheduled = opts['scheduled-pairs'] !== undefined;
const identical = scheduled || opts.identical === true;
const pairs = Number(opts['scheduled-pairs']);
if (opts.help || !opts.baseline || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) {
  console.log('npm run bench:projects -- --baseline PATH_TO_TRUSTED_BUILT_CHECKOUT [--rounds 5]');
  console.log(
    'For two explicit-project builds add --identical or --scheduled-pairs 128, optionally with --analyze',
  );
  process.exit(opts.help ? 0 : 2);
}
if (scheduled && (!Number.isSafeInteger(pairs) || pairs < 1 || pairs > 256))
  throw new Error('--scheduled-pairs must be an integer from 1 to 256');
if (opts.analyze && !identical)
  throw new Error('--analyze requires --identical or --scheduled-pairs');
const candidate = fileURLToPath(new URL('../', import.meta.url));
const baseline = resolve(opts.baseline);
const stamp = '2028-01-01T00:00:00.000Z';
const now = () => Date.parse(stamp);
const start = '2022-01-01T00:00:00.000Z';
const change = '2026-03-01T00:00:00.000Z';
const edited = '2026-04-03T00:00:00.000Z';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const primary = id(0);
const projects = ['', 'catalog', 'billing', 'dispatch', '库存', 'ledger', 'partner', '物流'];
const topics = [
  'database deployment',
  'scheduled migration',
  '版本发布',
  'customer support',
  'access policy',
  'shipment routing',
  '工单处理',
  'inventory audit',
];
const signals = [
  'alder',
  'amber',
  'aurora',
  'cobalt',
  'copper',
  'delta',
  'elm',
  'frost',
  'olive',
  'opal',
  'quartz',
  'ruby',
];
const queries = [];
const workload = createHash('sha256');

function page(number, scope, title, body, status, valid_from, successor) {
  const page_id = id(number * 2 + 1);
  const date = (start) => ({ type: 'date', date: start ? { start } : null });
  const raw_properties = {
    Status: { type: 'select', select: { name: status } },
    'Valid From': date(valid_from),
    'Valid Until': date(successor ? change : null),
    'Superseded By': { type: 'relation', relation: successor ? [{ id: successor }] : [] },
  };
  return {
    authorship: { creator: 'person', editor: 'person', verifiedEdition: true },
    source: {
      page_id,
      scope,
      title,
      kind: 'note',
      tags: [],
      status: 'active',
      data_source_id: primary,
      source_url: '',
      created_time: start,
      last_edited_time: edited,
      synced_at: edited,
      valid_from,
      raw_properties,
      content_hash: sha(JSON.stringify({ title, scope, body, raw_properties })),
    },
    blocks: [
      {
        page_id,
        block_id: id(number * 2 + 2),
        parent_block_id: null,
        position: 0,
        block_type: 'paragraph',
        plain_text: body,
        markdown_fragment: body,
        rich_metadata: {},
        last_edited_time: edited,
      },
    ],
    media_assets: [],
  };
}

// Overlapping terms across 8 projects, 768 current pages, 128 recorded
// replacements. Include queries for an earlier name and for a previous date.
function seed(store) {
  let count = 0,
    changes = 0;
  function add(p) {
    workload.update(JSON.stringify(p));
    store.upsertPage(p);
    return p.source.page_id;
  }
  for (const [p, scope] of projects.entries()) {
    for (const [t, topic] of topics.entries()) {
      for (const [s, label] of signals.entries()) {
        const changed = s < 2;
        const title = label + ' ' + topic;
        const serial = 'service' + (t * signals.length + s);
        const text =
          'Use ' +
          serial +
          ' for ' +
          title +
          ' in region ' +
          (p + 1) +
          '. Confirm the rollout date with the local operator and keep the source citation in the plan.';
        const current = add(page(count++, scope, title, text, 'fact', changed ? change : start));
        if (changed) {
          const earlier = 'former' + (t * signals.length + s);
          const prior = add(
            page(
              count++,
              scope,
              earlier + ' ' + topic,
              'The previous routing rule used ' +
                earlier +
                ' for ' +
                topic +
                '. Review the named project before deploying.',
              'superseded',
              start,
              current,
            ),
          );
          store.memory.supersede(prior, current, change);
          changes++;
          if (s === 0) {
            queries.push({
              scope,
              query: earlier,
              as_of_iso: stamp,
              group: 'alias',
              target: current,
            });
            queries.push({
              scope,
              query: earlier,
              as_of_iso: '2025-01-01T00:00:00.000Z',
              group: 'past',
              target: prior,
            });
          }
        }
        if (s === 0 || s === ((p + t) % 10) + 2) {
          queries.push({
            scope,
            query: serial,
            as_of_iso: stamp,
            group: changed ? 'replaced' : 'ordinary',
            target: current,
          });
        }
      }
      queries.push({ scope, query: topic, as_of_iso: stamp, group: 'broad' });
    }
  }
  workload.update(JSON.stringify(queries));
  if (opts.analyze) store.db.exec('ANALYZE');
  return {
    pages: count,
    replacements: changes,
    ...(identical ? { analyzed: !!opts.analyze } : {}),
    projects: projects.length,
    queries: queries.length,
    sha256: workload.digest('hex'),
  };
}

// Isolate workloads where the same word occurs on many pages either
// side of a future cutover. Keep the original release workload unchanged.
function seedSchedule(store) {
  let count = 0;
  const before = '2025-01-01T00:00:00.000Z';
  function add(scope, title, from, successor) {
    const snapshot = page(
      count++,
      scope,
      title,
      'Routing rule for ' + title + '.',
      successor ? 'superseded' : 'fact',
      from,
      successor,
    );
    workload.update(JSON.stringify(snapshot));
    store.upsertPage(snapshot);
    return snapshot.source.page_id;
  }
  const scopes = ['catalog', 'billing', ''];
  for (const scope of scopes) {
    const ids = [];
    for (let i = 0; i < pairs; i++) {
      const next = add(scope, 'planned' + i, change);
      const old = add(scope, 'earlier' + i, start, next);
      store.memory.supersede(old, next, change);
      ids.push({ old, next });
    }
    for (let j = 0; j < 4; j++) {
      const i = Math.floor((j * pairs) / 4);
      const { old, next } = ids[i];
      queries.push(
        { scope, query: 'earlier' + i, as_of_iso: before, group: 'earlier', target: old },
        { scope, query: 'planned' + i, as_of_iso: before, group: 'future' },
        { scope, query: 'routing', as_of_iso: before, group: 'broad' },
        { scope, query: 'planned' + i, as_of_iso: change, group: 'cutover', target: next },
      );
    }
  }
  // A real but unrelated replacement, plus future pages without predecessors.
  const scope = 'intake';
  const next = add(scope, 'confirmed', change);
  const old = add(scope, 'archivedname', start, next);
  store.memory.supersede(old, next, change);
  for (let i = 0; i < pairs; i++) add(scope, 'standalone' + i, '2030-01-01T00:00:00.000Z');
  for (let i = 0; i < 4; i++)
    queries.push({ scope, query: 'routing', as_of_iso: stamp, group: 'unlinked', target: next });
  workload.update(JSON.stringify(queries));
  if (opts.analyze) store.db.exec('ANALYZE');
  return {
    pages: count,
    replacements: pairs * scopes.length + 1,
    projects: scopes.length + 1,
    queries: queries.length,
    sha256: workload.digest('hex'),
    scheduled_pairs_per_project: pairs,
    analyzed: !!opts.analyze,
  };
}

async function engine(root, db, explicit) {
  const load = (name) => import(pathToFileURL(join(root, 'dist', name + '.js')).href);
  const { SqliteStore } = await load('storage/sqlite-store');
  const { HybridSearch } = await load('search/hybrid-search');
  const { MemoryRanking } = await load('search/memory-ranking');
  const { projectRead, readProjectPolicy } = explicit ? await load('project-policy') : {};
  const policy = explicit ? readProjectPolicy({}) : undefined;
  if (explicit) assert.equal(policy.mode, 'explicit');
  const store = new SqliteStore(db);
  store.bind(primary);
  const ranking = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now),
    { now },
  );
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const code = sha(readFileSync(join(root, 'dist/search/memory-ranking.js')));
  return {
    store,
    version,
    code,
    retrieval: sha(readFileSync(join(root, 'dist/storage/retrieval.js'))),
    memory: sha(readFileSync(join(root, 'dist/storage/memory-store.js'))),
    graph: sha(readFileSync(join(root, 'dist/search/ppr-graph.js'))),
    recall(input) {
      const options = explicit ? projectRead(policy, input).options : input;
      return ranking.recall(options);
    },
  };
}
function summarize(rows) {
  const latencies = rows.map((r) => r.ms).sort((a, b) => a - b);
  const eligible = rows.filter((r) => r.target !== undefined);
  return {
    n: rows.length,
    p50: latencies[Math.ceil(rows.length * 0.5) - 1],
    p95: latencies[Math.ceil(rows.length * 0.95) - 1],
    mean_bytes: Math.round(rows.reduce((n, r) => n + r.bytes, 0) / rows.length),
    found: eligible.filter((r) => r.found).length,
    expected: eligible.length,
    empty: rows.filter((r) => r.hits === 0).length,
  };
}
async function run() {
  const dir = mkdtempSync(join(tmpdir(), 'project-recall-'));
  const db = join(dir, 'index.sqlite');
  const engines = [];
  try {
    engines.push(await engine(baseline, db, identical));
    const data = scheduled ? seedSchedule(engines[0].store) : seed(engines[0].store);
    engines.push(await engine(candidate, db, true));
    const samples = [[], []];
    // Warm both readers. Every timed pair uses the same physical database,
    // as-of instant, selector, byte budget and query. Alternate which goes first.
    for (let round = -1; round < rounds; round++) {
      for (let i = 0; i < queries.length; i++) {
        const { scope, query, as_of_iso, target, group } =
          queries[(i * 113 + (round + 1) * 47) % queries.length];
        // With an odd stride each query flips parity on the next round.
        // Keep the original release comparison in its established order.
        const order = identical ? i : i + round;
        let previous;
        for (const which of order & 1 ? [1, 0] : [0, 1]) {
          const request = {
            scope,
            query,
            as_of_iso,
            limit: 10,
            max_tokens: 8192,
            detail_level: 'auto_budget',
            pin_sources: 'compact',
            reinforce: false,
          };
          const began = performance.now();
          const result = await engines[which].recall(request);
          const ms = performance.now() - began;
          assert.equal(result.decision_checks?.length ?? 0, 0);
          assert.ok(result.hits.every((h) => h.expand.scope === scope));
          if (which || identical)
            assert.ok(
              result.hits.every(
                (h) => h.decision?.scope === scope && h.decision.as_of_iso === as_of_iso,
              ),
            );
          const body = JSON.stringify(result);
          if (identical) {
            if (previous !== undefined) assert.equal(body, previous, 'Project replies differ');
            previous = body;
            if (target) assert.ok(result.hits.some((h) => h.page_id === target));
            if (group === 'future') assert.deepEqual(result.hits, []);
            if (group === 'broad') assert.ok(result.hits.length > 0);
          }
          const bytes = Buffer.byteLength(body);
          assert.ok(bytes <= 8192);
          if (round >= 0)
            samples[which].push({
              ms,
              bytes,
              target,
              scope,
              group,
              found: result.hits.some((h) => h.page_id === target),
              hits: result.hits.length,
            });
        }
      }
    }
    const [reference, preview] = samples.map((rows, j) => ({
      version: engines[j].version,
      ranking_sha256: engines[j].code,
      retrieval_sha256: engines[j].retrieval,
      memory_sha256: engines[j].memory,
      graph_sha256: engines[j].graph,
      overall: summarize(rows),
      groups: Object.fromEntries(
        [...new Set(rows.map((r) => r.group))].map((g) => [
          g,
          summarize(rows.filter((r) => r.group === g)),
        ]),
      ),
    }));
    const ratio = preview.overall.p95 / reference.overall.p95;
    console.log(
      JSON.stringify(
        {
          node: process.version,
          platform: process.platform,
          rounds,
          data,
          reference,
          preview,
          p95_ratio: ratio,
          ...(identical ? { identical_replies: true } : { within_budget: ratio <= 1.15 }),
          complete_target_coverage: preview.overall.found === preview.overall.expected,
          coverage_regressions: samples[0].filter((r, i) => r.found && !samples[1][i].found).length,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const e of engines.reverse()) e.store.close();
    rmSync(dir, { recursive: true, maxRetries: 3 });
  }
}
await run();
