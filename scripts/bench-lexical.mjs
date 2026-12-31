// Same untitled full sessions and question as bench:recall. No dates, roles,
// annotations or evidence IDs go into any of the three readers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { evaluate, pinnedQuestions, retrieve, sessionCorpus } from './bench-recall.mjs';
import { benchmarkProfile } from './benchmark-profile.mjs';
import { buildDigest, sha } from './evidence-utils.mjs';

const controls = ['unicode61', 'porter'];
const measures = ['hit1', 'all5', 'all10'];

export function lexicalRanks({ sessions, query }) {
  const db = new DatabaseSync(':memory:');
  try {
    // Tokenize the question outside the searchable corpora. Adding it to
    // either index would alter term frequencies, length and BM25 scores.
    db.exec(`
      CREATE VIRTUAL TABLE question USING fts5(body, tokenize='unicode61');
      CREATE VIRTUAL TABLE terms USING fts5vocab(question, 'row');
      CREATE VIRTUAL TABLE unicode61 USING fts5(body, tokenize='unicode61');
      CREATE VIRTUAL TABLE porter USING fts5(body, tokenize='porter unicode61');
    `);
    db.prepare('INSERT INTO question(body) VALUES (?)').run(query);
    const expression = db
      .prepare('SELECT term FROM terms ORDER BY term')
      .all()
      .map(({ term }) => '"' + term.replaceAll('"', '""') + '"')
      .join(' OR ');
    if (!expression) return { unicode61: [], porter: [] };
    // Each term appears once before stemming. Both controls see the same
    // literal OR query, without stop-word removal or query expansion.
    const ranks = {};
    for (const name of controls) {
      const insert = db.prepare(`INSERT INTO ${name}(rowid, body) VALUES (?, ?)`);
      for (const [i, text] of sessions.entries()) insert.run(i + 1, text);
      const search = db.prepare(
        `SELECT rowid FROM ${name} WHERE ${name} MATCH ?
         ORDER BY bm25(${name}), rowid LIMIT 10`,
      );
      ranks[name] = search.all(expression).map(({ rowid }) => rowid - 1);
    }
    return ranks;
  } finally {
    db.close();
  }
}

function summarize(results, measure) {
  const count = (name) => results.filter((r) => r[name][measure]).length;
  const project = count('project');
  function compare(name) {
    const wins = results.filter((r) => r.project[measure] && !r[name][measure]).length;
    const losses = results.filter((r) => !r.project[measure] && r[name][measure]).length;
    assert.equal(wins - losses, project - count(name));
    return { correct: count(name), wins, ties: results.length - wins - losses, losses };
  }
  return { project, unicode61: compare('unicode61'), porter: compare('porter') };
}

function outcome({ retrieved, hit1, all5, all10 }) {
  return { retrieved, hit1, all5, all10 };
}

export async function compareLexical(questions) {
  const profile = await benchmarkProfile('--personal');
  const options = { limit: 10, reinforce: false, detail_level: 'l1', ...profile.filters };
  const results = [];
  const seen = new Set();
  let excluded = 0;
  for await (const row of questions) {
    const id = row.question_id;
    assert.ok(typeof id === 'string' && id && !seen.has(id), 'Missing or duplicate question ID');
    seen.add(id);
    if (id.endsWith('_abs')) {
      excluded++;
      continue;
    }
    let ranks;
    const project = await evaluate(row, (input) => {
      ranks = lexicalRanks(input);
      return retrieve(input, options);
    });
    const { inputSha256, sessions, expected } = project;
    const result = { id, inputSha256, sessions, expected, project: outcome(project) };
    for (const name of controls) {
      const score = await evaluate(row, () => ({ retrieved: ranks[name] }));
      assert.equal(score.inputSha256, inputSha256);
      assert.deepEqual(score.expected, expected);
      result[name] = outcome(score);
    }
    results.push(result);
  }
  return {
    protocol: 'paired-session-fts5-v1',
    options,
    n: results.length,
    excluded,
    summary: Object.fromEntries(measures.map((k) => [k, summarize(results, k)])),
    results,
  };
}

function fingerprint() {
  const hash = (name) => sha(readFileSync(new URL(name, import.meta.url)));
  return {
    engineSha256: buildDigest(),
    runnerSha256: hash(import.meta.url),
    importerSha256: hash('./bench-recall.mjs'),
    profileSha256: hash('./benchmark-profile.mjs'),
    utilsSha256: hash('./evidence-utils.mjs'),
  };
}

if (import.meta.main) {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length || file === '--help') {
    console.log('node scripts/bench-lexical.mjs longmemeval_s_cleaned.json');
    process.exit(file === '--help' ? 0 : 2);
  }
  const before = fingerprint();
  const datasetSha256 = sessionCorpus.datasetSha;
  const report = await compareLexical(pinnedQuestions(file, datasetSha256));
  assert.equal(report.n, 470);
  assert.equal(report.excluded, 30);
  assert.deepEqual(fingerprint(), before, 'Benchmark or build changed during execution');
  console.log(
    JSON.stringify({
      ...report,
      ...before,
      datasetSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
    }),
  );
}
