import { parseArgs } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { allStates, modes, states, world } from './handoff/world.mjs';
import { runClient } from './handoff/client.mjs';
import { check } from './handoff/protocol.mjs';
import { evaluate } from './handoff/score.mjs';
import { savedOutput } from './handoff/output.mjs';

const { values: opts } = parseArgs({
  options: {
    client: { type: 'string' },
    case: { type: 'string' },
    mode: { type: 'string' },
    model: { type: 'string' },
    brief: { type: 'boolean' },
    literal: { type: 'boolean' },
    policy: { type: 'string' },
    baseline: { type: 'string' },
    profile: { type: 'string', default: 'bounded' },
    help: { type: 'boolean' },
  },
});
const help = `npm run bench:handoff
npm run bench:handoff -- --case confirmed --mode independent --client codex
--case ${allStates.join('|')}
[--literal]
--mode ${modes.join('|')}
--client codex|claude [--model NAME] [--profile bounded|defaults]
[--brief | --baseline PATH_TO_TRUSTED_BUILT_CHECKOUT | --policy explicit|legacy]

Without --client, run the deterministic local protocol regression.
Omitting --case runs the original seven cases. Drafts require an explicit case.
An explicit client invokes your installed CLI and its configured model.
This can incur charges. Choose one case and one mode per invocation.`;
if (opts.help) {
  console.log(help);
  process.exit(0);
}
const live = opts.client !== undefined;
if (
  (live && (!['codex', 'claude'].includes(opts.client) || !opts.mode || !opts.case)) ||
  (opts.case !== undefined && !allStates.includes(opts.case)) ||
  (opts.mode !== undefined && !modes.includes(opts.mode)) ||
  (opts.model !== undefined && (!live || !/^[a-z0-9][a-z0-9./:_-]*$/iu.test(opts.model))) ||
  !['bounded', 'defaults'].includes(opts.profile) ||
  (opts.brief && opts.baseline !== undefined) ||
  opts.baseline === '' ||
  (opts.policy !== undefined &&
    (opts.brief || opts.baseline !== undefined || !['explicit', 'legacy'].includes(opts.policy))) ||
  (!live && (opts.profile !== 'bounded' || opts.brief || opts.baseline !== undefined))
)
  throw new Error(help);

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
      ...(opts.literal ? { literal: true } : {}),
    };
    let demo;
    try {
      demo = await world(dir, state, mode, opts);
      if (control === 'candidate') {
        result.policy = demo.policy;
        result.bound = demo.bound;
      }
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
      if (live && demo) {
        try {
          result.saved_output = savedOutput(dir, demo);
        } catch {
          result.saved_output = { review_error: true };
        }
      }
      rmSync(dir, { recursive: true, maxRetries: 3 });
    }
    console.log(JSON.stringify(result));
  }
}
if (failures) process.exitCode = 1;
