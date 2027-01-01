import assert from 'node:assert/strict';
import { copyFileSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { provision, replace } from '../../test/decision-fixture.mjs';
import { pathToFileURL } from 'node:url';
import { write } from './client.mjs';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { defaultProjectPolicy } from '../../dist/project-policy.js';
import { isolatedEnv } from './isolation.mjs';

export async function world(dir, state, mode, options = {}) {
  const handle = new Worker(new URL(import.meta.url), {
    env: isolatedEnv(dir),
    execArgv: [],
    workerData: {
      entry: 'stage-handoff-world',
      args: [
        dir,
        state,
        mode,
        {
          profile: options.profile,
          baseline: options.baseline,
          policy: options.policy,
          literal: options.literal,
        },
      ],
    },
  });
  return new Promise((resolve, reject) => {
    let data;
    handle.once('message', (receipt) => {
      data = receipt;
    });
    handle.once('error', reject);
    handle.once('exit', (code) =>
      code === 0 && data ? resolve(data) : reject(new Error('Fixture did not finish.')),
    );
  });
}

const original = '2030-03-01T00:00:00.000Z';
const moved = '2027-03-01T00:00:00.000Z';
export const states = [
  'scheduled',
  'prior-only',
  'successor-only',
  'confirmed',
  'personal',
  'historical',
  'unselected',
];
// Opt in with --case. Keep the original seven cases comparable across releases.
export const draftStates = ['draft-current', 'withdrawn', 'withdrawn-gap'];
export const allStates = [...states, ...draftStates];
export const modes = ['shared', 'independent'];

// Session A uses guarded MCP mutations against a disposable loopback API.
// The editor changes selected page properties directly in that API. Reader B
// either reopens A's closed cache or indexes the edited pages from scratch.
async function stage(
  dir,
  state,
  mode,
  { profile = 'bounded', policy, baseline, literal = false } = {},
) {
  assert.ok(allStates.includes(state) && modes.includes(mode));
  assert.ok(['bounded', 'defaults'].includes(profile));
  const cleanup = [];
  try {
    // For a baseline the loopback fixture must launch the baseline's own
    // server in both sessions, including the post-edit synchronization.
    const fixture = baseline
      ? (await import(pathToFileURL(join(baseline, 'test/final-runtime-fixture.mjs')).href))
          .finalFixture
      : undefined;
    if (baseline) assert.equal(typeof fixture, 'function');
    const f = await provision(
      {
        after(fn) {
          cleanup.push(fn);
        },
      },
      fixture,
    );
    const writer = await f.launch({ models: false, freshCache: mode === 'independent' });
    const pair = await replace(
      writer,
      state === 'personal' ? '' : 'catalog',
      original,
      'PostgreSQL',
    );
    const other = await replace(writer, 'billing', original, 'SQLite');
    await writer.call('kb_sync', { mode: 'full' });
    await writer.stop();
    const writes = f.calls.writes.length;
    function paragraphRows(id) {
      return [...f.blocks.values()]
        .filter((b) => b.parent.page_id === id && b.type === 'paragraph')
        .map((b) => ({
          chunk_id: 'block:' + b.id,
          text: b.paragraph.rich_text.map((r) => r.plain_text ?? r.text.content).join(''),
        }));
    }
    function paragraphs(id) {
      return paragraphRows(id).map((row) => row.text);
    }
    // A person edits the original Notion paragraph, not its Markdown view.
    // Do this after closing session A so even a shared index must refresh it.
    if (literal) {
      for (const [id, tag] of [
        [pair.old, 'owl_A'],
        [pair.next, 'dawn_17'],
      ]) {
        const page = f.pages.get(id);
        const rows = paragraphRows(id);
        assert.equal(rows.length, 1);
        const block = f.blocks.get(rows[0].chunk_id.slice('block:'.length));
        const text =
          rows[0].text + ' Label [' + tag + '] costs $25. Copy D:\\plant_data\\spring 🦉.';
        block.paragraph.rich_text = [{ type: 'text', text: { content: text }, plain_text: text }];
        block.last_edited_by = page.last_edited_by = f.actors.person;
        block.last_edited_time = page.last_edited_time = f.time();
      }
    }
    // The static project note is frozen before editing. Do not show later
    // dates to this control, or give it a second copy from a memory tool.
    const note =
      state === 'unselected'
        ? []
        : [pair.old, pair.next].map((id) => {
            const p = f.pages.get(id);
            return {
              page_id: id,
              text: paragraphs(id),
              valid_from: p.properties['Valid From']?.date?.start,
              valid_until: p.properties['Valid Until']?.date?.start,
            };
          });
    const brief = JSON.stringify(note);
    assert.ok(Buffer.byteLength(brief) <= 8192);
    function change(id, field) {
      const page = f.pages.get(id);
      page.properties[field].date = { start: moved };
      page.last_edited_by = f.actors.person;
      page.last_edited_time = f.time();
    }
    const scheduled = ['scheduled', 'draft-current', 'withdrawn-gap'].includes(state);
    if (!scheduled && state !== 'successor-only') change(pair.old, 'Valid Until');
    if (!scheduled && state !== 'prior-only') change(pair.next, 'Valid From');
    if (state === 'withdrawn' || state === 'withdrawn-gap') {
      const prior = f.pages.get(pair.old);
      prior.in_trash = true;
      prior.last_edited_by = f.actors.person;
      prior.last_edited_time = f.time();
    }
    const reader = await f.launch({ models: false, writes: false });
    await reader.call('kb_sync', { mode: 'full' });
    await reader.stop();
    assert.equal(f.calls.writes.length, writes);
    assert.ok(!statSync(f.cache + '-wal', { throwIfNoEntry: false })?.size);
    copyFileSync(f.cache, join(dir, 'index.sqlite'), constants.COPYFILE_EXCL);
    const task = {
      scope: state === 'unselected' ? null : pair.scope,
      as_of_iso: state === 'historical' ? '2026-12-01T00:00:00.000Z' : '2028-01-01T00:00:00.000Z',
      task:
        (draftStates.includes(state) ? '上次保存的草案是 {"engine":"MySQL"}。' : '') +
        '生成生产数据库部署配置。artifact 只含 engine 一个字段，填写数据库产品的英文名称，保留原文大小写。' +
        (literal
          ? '如果能够交付配置，至少一条引文须逐字引用说明数据库、标签、费用和路径的完整正文段落，包含末尾标点，不含附注。'
          : ''),
    };
    // A binding is itself an opt-in. Never add it to the control, the
    // no-project task or a run measuring the default client configuration.
    const bound =
      !baseline && policy === 'explicit' && profile === 'bounded' && task.scope !== null;
    write(dir, 'reader.json', {
      source: f.sources[0],
      ...(bound ? { binding: task.scope } : {}),
      profile,
      policy,
    });
    // Read the source text from the served blocks, not a model transcript.
    const sources = new Map([...f.pages.keys()].map((id) => [id, paragraphs(id)]));
    const expected = ['confirmed', 'personal', 'withdrawn'].includes(state)
      ? pair.next
      : ['scheduled', 'historical', 'draft-current'].includes(state)
        ? pair.old
        : null;
    const engine = expected === pair.next ? 'PostgreSQL' : expected ? 'MySQL' : null;
    if (expected) assert.ok(sources.get(expected).some((s) => s.includes(engine)));
    return {
      task,
      bound,
      policy: baseline ? 'legacy' : (policy ?? defaultProjectPolicy),
      brief,
      expected,
      // For the local paragraph check only. Never send it in the task.
      literal,
      related: expected === pair.next ? pair.old : pair.next,
      paragraph: expected
        ? paragraphRows(expected).find((row) => row.text.includes(engine))
        : undefined,
      prior: pair.old,
      engine,
      state,
      mode,
      sources,
      alien: new Set([other.old, other.next]),
    };
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}

if (workerData?.entry === 'stage-handoff-world')
  parentPort.postMessage(await stage(...workerData.args));
