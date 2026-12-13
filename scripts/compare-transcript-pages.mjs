// node scripts/compare-transcript-pages.mjs before.json.gz after.json.gz
// Compare recorded deliveries only. Never reopen a pin or load the question corpus.
import assert from 'node:assert/strict';
import { readTranscriptRun } from './bench-transcripts.mjs';
import { compareTranscripts, summarize } from './transcript-report.mjs';

const metrics = ['deliveredPages', 'allPages', 'fullTurns', 'allTurnsFull', 'pagesButIncomplete'];
const counters = (create) => Object.fromEntries(metrics.map((name) => [name, create()]));
const bucket = () => ({
  n: 0,
  marked: 0,
  markedPages: 0,
  ...counters(() => ({ before: 0, after: 0, gains: 0, losses: 0, net: 0 })),
});
const split = () => ({ all: bucket(), singlePage: bucket(), multiPage: bucket() });

// Even an ambiguous preview identifies its page. Only validated linked.bits
// can credit an entire turn at its original location in one displayed interval.
function displayed({ observed: { first, extra } }) {
  return new Set([...first, ...extra].map((part) => part.page));
}

function pairedPages(before, after) {
  // This binds controls, queries, labels, and the positions of each paired row.
  const paired = compareTranscripts(before, after);
  const total = split();
  const keys = counters(() => ({ gains: [], losses: [] }));
  const groups = before.groups.map(({ group, rows }) => {
    const local = split();
    for (const [i, a] of rows.entries()) {
      const b = after.groups[group].rows[i];
      const targets = [...new Set(a.targets.map((t) => t.page))];
      const kind = targets.length === 1 ? 'singlePage' : 'multiPage';
      const buckets = [total.all, total[kind], local.all, local[kind]];
      for (const row of buckets) {
        row.n++;
        row.marked += a.targets.length;
        row.markedPages += targets.length;
      }

      // Count each paired target, including offsetting gains/losses on one question.
      // Keys use original [group,index] followed by page and, for a turn, turn.
      function count(metric, left, right, ...position) {
        const change = left === right ? null : right ? 'gains' : 'losses';
        if (change) keys[metric][change].push([group, a.index, ...position]);
        for (const row of buckets) {
          const value = row[metric];
          value.before += Number(left);
          value.after += Number(right);
          if (change) value[change]++;
          value.net = value.after - value.before;
        }
      }

      const x = displayed(a),
        y = displayed(b);
      const allX = targets.every((p) => x.has(p)),
        allY = targets.every((p) => y.has(p));
      for (const p of targets) count('deliveredPages', x.has(p), y.has(p), p);
      count('allPages', allX, allY);
      for (const [j, t] of a.targets.entries())
        count('fullTurns', a.linked.bits[j], b.linked.bits[j], t.page, t.turn);
      count('allTurnsFull', a.linked.allTurnsFull, b.linked.allTurnsFull);
      count('pagesButIncomplete', allX && !a.linked.allTurnsFull, allY && !b.linked.allTurnsFull);
    }
    return { group, ...local };
  });
  assert.deepEqual(keys.allTurnsFull, { gains: paired.wins, losses: paired.losses });
  assert.equal(total.all.fullTurns.gains, paired.turnWins.length);
  assert.equal(total.all.fullTurns.losses, paired.turnLosses.length);
  return { modes: paired.modes, ...total, groups, keys };
}

// In-memory fixtures use the same receipt and stored-summary checks as file replay.
export function compareTranscriptPages(before, after) {
  summarize(before);
  summarize(after);
  return pairedPages(before, after);
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length !== 2) throw new Error('Expected before.json[.gz] after.json[.gz]');
  try {
    // The benchmark reader validates the protocol and recomputes both summaries.
    const [left, right] = paths.map(readTranscriptRun);
    const { protocol, dataset, license, runner, storeScript } = left.run;
    const identity = ({ report: { engine, runSha256 } }) => ({ engine, runSha256 });
    console.log(
      JSON.stringify({
        protocol,
        dataset,
        license,
        runner,
        storeScript,
        before: identity(left),
        after: identity(right),
        ...pairedPages(left.run, right.run),
      }),
    );
  } catch (error) {
    // Assertion diffs and JSON parser messages may quote licensed source text.
    console.error(
      JSON.stringify({
        error: error.code ?? error.name,
        reason: error.message.startsWith('Different inputs, layouts, settings or runner')
          ? 'Different inputs, layouts, settings or runner'
          : 'Transcript replay or pairing failed',
      }),
    );
    process.exitCode = 1;
  }
}
