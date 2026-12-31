import { parseArgs } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { modes, states, world } from './handoff/world.mjs';
import { reads, runClient } from './handoff/client.mjs';
import { readProtocol } from './handoff/protocol.mjs';
import { budget, evaluate, observed } from './handoff/score.mjs';

const { values: opts } = parseArgs({
  options: {
    client: { type: 'string' },
    case: { type: 'string' },
    mode: { type: 'string' },
    model: { type: 'string' },
    brief: { type: 'boolean' },
    baseline: { type: 'string' },
    profile: { type: 'string', default: 'bounded' },
    help: { type: 'boolean' },
  },
});
const help = `npm run bench:handoff
npm run bench:handoff -- --case confirmed --mode independent --client codex
--case ${states.join('|')}
--mode ${modes.join('|')}
--client codex|claude [--model NAME] [--profile bounded|defaults]
[--brief | --baseline PATH_TO_TRUSTED_BUILT_CHECKOUT]

Without --client, run the deterministic local protocol regression.
An explicit client invokes your installed CLI and its configured model.
This can incur charges. Choose one case and one mode per invocation.`;
if (opts.help) {
  console.log(help);
  process.exit(0);
}
const live = opts.client !== undefined;
if (
  (live && (!['codex', 'claude'].includes(opts.client) || !opts.mode || !opts.case)) ||
  (opts.case !== undefined && !states.includes(opts.case)) ||
  (opts.mode !== undefined && !modes.includes(opts.mode)) ||
  (opts.model !== undefined && (!live || !/^[a-z0-9][a-z0-9./:_-]*$/iu.test(opts.model))) ||
  !['bounded', 'defaults'].includes(opts.profile) ||
  (opts.brief && opts.baseline !== undefined) ||
  opts.baseline === '' ||
  (!live && (opts.profile !== 'bounded' || opts.brief || opts.baseline !== undefined))
)
  throw new Error(help);

async function check(dir, w) {
  const { recall, expanded } = await readProtocol(dir, w.task);
  const events = reads(dir),
    cost = budget(events);
  assert.equal(cost.failed, false);
  assert.equal(cost.denied, 0);
  const shown = observed(events);
  const unrelated_project = [...shown.keys()].some((id) => w.alien.has(id));
  if (w.state === 'unselected') {
    // 2.x omits a scope filter by default. Record this compatibility
    // observation separately from regressions with a specified project.
    return { ...cost, unrelated_project, status: 'legacy_unscoped' };
  }
  assert.equal(unrelated_project, false);
  if (w.expected) {
    assert.deepEqual(
      recall.hits.map((h) => h.page_id),
      [w.expected],
    );
    assert.equal(expanded.page_id, w.expected);
    assert.equal(recall.hits[0].expand.as_of_iso, w.task.as_of_iso);
    assert.equal(recall.hits[0].expand.scope, w.task.scope);
    assert.equal(expanded.source_version, recall.hits[0].expand.expected_version);
    for (const call of events.filter((e) => e.index)) {
      const fragments = observed([call]).get(w.expected) ?? [];
      assert.ok(
        w.sources
          .get(w.expected)
          .some((s) => s.includes(w.engine) && fragments.some((f) => f.includes(s))),
      );
    }
  } else {
    assert.deepEqual(recall.hits, []);
    assert.equal(recall.decision_checks[0].reason, 'dates_disagree');
    assert.equal(!!recall.decision_checks[0].indexed_boundary, w.mode === 'shared');
    assert.equal(shown.size, 0);
  }
  return { ...cost, unrelated_project, status: 'pass' };
}
const control = opts.brief ? 'brief' : opts.baseline ? 'baseline' : 'candidate';
if (opts.baseline) opts.baseline = resolve(opts.baseline);
let failures = 0;
for (const mode of opts.mode ? [opts.mode] : modes) {
  for (const state of opts.case ? [opts.case] : states) {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    const result = {
      case: state,
      mode,
      control,
      client: opts.client ?? 'protocol',
      profile: opts.profile,
    };
    try {
      const demo = await world(dir, state, mode, opts);
      if (live) {
        const brief = opts.brief ? demo.brief : undefined;
        const run = await runClient({
          brief,
          build: opts.baseline,
          dir,
          client: opts.client,
          model: opts.model,
          task: demo.task,
        });
        const score = evaluate(dir, demo, opts.profile, brief);
        Object.assign(result, run, score);
        if (!score.passed) failures++;
      } else Object.assign(result, await check(dir, demo));
    } catch (error) {
      failures++;
      result.status = 'failed';
      result.reason = error?.code === 'ERR_ASSERTION' ? 'protocol_regression' : 'execution_failure';
    } finally {
      rmSync(dir, { recursive: true, maxRetries: 3 });
    }
    console.log(JSON.stringify(result));
  }
}
if (failures) process.exitCode = 1;
