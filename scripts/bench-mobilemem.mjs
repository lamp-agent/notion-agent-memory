import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evidenceDigest, evidenceFormat } from './compact-observer.mjs';
import { buildDigest, buildStore, observe, options, sha } from './evidence-utils.mjs';

// zjunlp/MobileMem, MIT. Supply text/mobilemem_data.json locally.
// https://huggingface.co/datasets/zjunlp/MobileMem/tree/989ba00900bddf4e0d4b0c7dd52f0840a7ee3a54/text
const datasetRevision = '989ba00900bddf4e0d4b0c7dd52f0840a7ee3a54';
const datasetSha256 = '73977e068030cee506c32b4cd01cdec788938777450a57312b5f27ce136745b1';

function checkTime(value) {
  // Compare calendar fields directly, independent of the machine's time zone.
  assert.ok(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value));
  const iso = value.replace(' ', 'T') + '.000Z';
  assert.ok(
    Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso,
    'Invalid time',
  );
}

// Positions are local to one user. Empty messages cannot provide textual evidence,
// even if their sender has a display name. Drop sessions left empty by this rule.
function project(world, group) {
  const ids = new Map(),
    timeline = [],
    sessions = [];
  let prior = '';
  for (const { messages } of world.sessions) {
    const turns = [];
    for (const message of messages) {
      const { id, timestamp, name, content } = message;
      assert.ok(typeof id === 'string' && id && !ids.has(id), 'Missing or ambiguous message ID');
      checkTime(timestamp);
      assert.ok(timestamp > prior, 'Messages require strict chronological order');
      prior = timestamp;
      const position = { message, session: sessions.length, turn: turns.length };
      ids.set(id, position);
      assert.ok(typeof content === 'string' && typeof name === 'string' && name.trim());
      if (!content.trim()) continue;
      timeline.push(position);
      turns.push(name + ': ' + content);
    }
    if (turns.length) sessions.push(turns);
  }

  const all = [],
    prefixes = new Map();
  const questions = world.question_type_toolbook.question_types.flatMap((t) => t.qa_pairs);
  const stats = {
    group,
    sessions: sessions.length,
    turns: timeline.length,
    emptyMessages: ids.size - timeline.length,
    total: questions.length,
    emptyEvidence: 0,
    lastTurnMarked: 0,
    lastSessionMarked: 0,
    onlyLastSession: 0,
    onlyLastTurn: 0,
    partialSession: 0,
    futureMessages: 0,
  };
  for (const [index, q] of questions.entries()) {
    const { question, effective_timestamp: cutoff, source_evidences: evidence } = q;
    checkTime(cutoff);
    assert.ok(typeof question === 'string' && question.trim() && evidence.length);
    assert.equal(new Set(evidence.map((e) => e.id)).size, evidence.length, 'Duplicate evidence ID');
    const marked = evidence.map((e) => {
      const pos = ids.get(e.id);
      // The annotation can use another display name. The source ID, time, role
      // and verbatim message body must all match. Never resolve by text alone.
      assert.ok(
        pos && ['timestamp', 'role', 'content'].every((k) => pos.message[k] === e[k]),
        'Evidence does not match the source message',
      );
      assert.ok(pos.message.timestamp <= cutoff, 'Future evidence');
      return pos;
    });
    if (marked.some((p) => !p.message.content.trim())) {
      stats.emptyEvidence++;
      continue;
    }
    const next = timeline.findIndex((p) => p.message.timestamp > cutoff);
    const length = next < 0 ? timeline.length : next;
    const last = timeline[length - 1];
    const expected = marked.map((p) => [p.session, p.turn]);
    const earlier = expected.filter(([s]) => s < last.session);
    const item = { index, question, expected, cutoffSha256: sha(cutoff) };
    all.push(item);
    stats.lastTurnMarked += Number(marked.includes(last));
    stats.lastSessionMarked += Number(earlier.length < expected.length);
    stats.onlyLastSession += Number(!earlier.length);
    stats.onlyLastTurn += Number(marked.length === 1 && marked[0] === last);
    stats.partialSession += Number(timeline[length]?.session === last.session);
    stats.futureMessages += Number(length < timeline.length);
    if (new Set(expected.map(([s]) => s)).size < 2) continue;
    if (!prefixes.has(length)) prefixes.set(length, { last, items: [] });
    prefixes.get(length).items.push({ ...item, earlier });
  }
  stats.prefixes = prefixes.size;
  return { sessions, all, prefixes, stats };
}

function score(expected, hits) {
  const sessions = [...new Set(expected.map(([s]) => s))];
  assert.ok(sessions.length, 'Empty evidence target');
  const turns = hits.flatMap((h) => [h, ...h.supporting]);
  const located = turns.filter((p) => expected.some(([s, t]) => p.session === s && p.turn === t));
  const full = located.filter((p) => p.full);
  const covers = (passages) => sessions.every((s) => passages.some((p) => p.session === s));
  return {
    markedSessions: sessions.length,
    markedTurns: expected.length,
    locatedTurns: located.length,
    fullTurns: full.length,
    sessionAll: covers(hits),
    locatedAll: covers(located),
    fullAll: covers(full),
    allTurnsLocated: located.length === expected.length,
    allTurnsFull: full.length === expected.length,
  };
}

async function run(adapter, group, sessions, items, results) {
  if (!items.length) return;
  const sourceSha256 = sha(JSON.stringify(sessions));
  const turns = sessions.reduce((n, s) => n + s.length, 0);
  const handle = adapter.buildStore(sessions);
  try {
    for (const { index, question, cutoffSha256, expected, earlier } of items) {
      const requestSha256 = sha(
        JSON.stringify({ query: question, ...(adapter.options ?? options) }),
      );
      const observed = await adapter.observe(handle, question);
      const row = {
        group,
        index,
        sourceSha256,
        requestSha256,
        cutoffSha256,
        sessions: sessions.length,
        turns,
        expected,
        ...observed,
        ...score(expected, observed.hits),
      };
      if (earlier) row.earlier = { expected: earlier, ...score(earlier, observed.hits) };
      results.push(row);
    }
  } finally {
    handle.close();
  }
}

const mean = (rows, fn) => rows.reduce((sum, r) => sum + fn(r), 0) / rows.length;
const outcomes = ['sessionAll', 'locatedAll', 'fullAll', 'allTurnsLocated', 'allTurnsFull'];
function totals(rows) {
  const sum = (key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  return {
    scored: rows.length,
    ...Object.fromEntries(
      [...outcomes, 'markedSessions', 'markedTurns', 'locatedTurns', 'fullTurns'].map((k) => [
        k,
        sum(k),
      ]),
    ),
    meanLocatedFraction: mean(rows, (r) => r.locatedTurns / r.markedTurns),
    meanFullFraction: mean(rows, (r) => r.fullTurns / r.markedTurns),
  };
}
function macro(groups) {
  return {
    ...Object.fromEntries(outcomes.map((k) => [k, mean(groups, (g) => g[k] / g.scored)])),
    meanLocatedFraction: mean(groups, (g) => g.meanLocatedFraction),
    meanFullFraction: mean(groups, (g) => g.meanFullFraction),
  };
}

function report(results, temporal) {
  assert.ok(results.length, 'No scorable MobileMem questions');
  results.sort((a, b) => a.group - b.group || a.index - b.index);
  const summarize = (rows) => {
    const summary = { ...totals(rows), meanBytes: mean(rows, (r) => r.bytes) };
    if (temporal) summary.earlier = totals(rows.map((r) => r.earlier));
    return summary;
  };
  const groups = Object.values(Object.groupBy(results, (r) => r.group)).map((rows) => ({
    group: rows[0].group,
    ...summarize(rows),
  }));
  const groupMacro = macro(groups);
  if (temporal) groupMacro.earlier = macro(groups.map((g) => g.earlier));
  return { summary: summarize(results), groupMacro, groups, results };
}

export async function evaluateMobileMem(worlds, adapter = { buildStore, observe }) {
  const groups = [],
    temporal = [],
    retrospective = [];
  for (const [group, world] of worlds.entries()) {
    const { sessions, all, prefixes, stats } = project(world, group);
    groups.push(stats);
    // The temporal task keeps the last session as a distractor when scoring
    // earlier sources. The cutoff comes only from the question's effective time.
    for (const { last, items } of prefixes.values()) {
      const visible = sessions.slice(0, last.session);
      visible.push(sessions[last.session].slice(0, last.turn + 1));
      await run(adapter, group, visible, items, temporal);
    }
    // Full histories may include later changes. This measures source localization
    // only and makes no claim about what was knowable when the question was asked.
    await run(adapter, group, sessions, all, retrospective);
  }
  return { groups, temporal: report(temporal, true), retrospective: report(retrospective, false) };
}

if (import.meta.main) {
  const [file, ...flags] = process.argv.slice(2);
  if (!file) throw new Error('Pass the path to text/mobilemem_data.json (MobileMem, MIT)');
  const data = readFileSync(file);
  assert.equal(sha(data), datasetSha256, 'Wrong MobileMem data revision');
  const adapter = evidenceFormat(flags);
  const engineSha256 = buildDigest(),
    runnerSha256 = evidenceDigest(import.meta.url);
  const result = await evaluateMobileMem(JSON.parse(data.toString('utf8')), adapter);
  const {
    temporal: { summary: t },
    retrospective: { summary: r },
    groups,
  } = result;
  const sum = (key) => groups.reduce((n, g) => n + g[key], 0);
  assert.deepEqual(
    [groups.length, sum('total'), sum('emptyEvidence'), sum('prefixes')],
    [2, 1319, 2, 54],
  );
  assert.deepEqual(
    [sum('lastTurnMarked'), sum('lastSessionMarked'), sum('onlyLastSession'), sum('onlyLastTurn')],
    [1317, 1317, 1261, 793],
  );
  assert.deepEqual([r.scored, r.markedSessions, r.markedTurns], [1317, 1385, 1979]);
  assert.deepEqual(
    [t.scored, t.markedSessions, t.markedTurns, t.earlier.markedSessions, t.earlier.markedTurns],
    [56, 124, 163, 68, 90],
  );
  assert.equal(buildDigest(), engineSha256, 'Build changed during run');
  assert.equal(evidenceDigest(import.meta.url), runnerSha256, 'Runner changed during run');
  console.log(
    JSON.stringify({
      protocol: 'mobilemem-text-evidence-v1',
      datasetRevision,
      datasetSha256,
      runnerSha256,
      engineSha256,
      node: process.version,
      sqlite: process.versions.sqlite,
      icu: process.versions.icu,
      options: adapter.options,
      ...result,
    }),
  );
}
