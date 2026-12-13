// Replay scores from recorded positions. No corpus, question or expanded text is needed.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';

export const maxPoints = 6000;
export const longBytes = 2400;
function long(layout, t) {
  return layout[t.page][t.block].bytes > longBytes;
}
export function stratum(layout, targets) {
  const lengths = targets.map((t) => long(layout, t));
  return lengths.every(Boolean) ? 'allLong' : lengths.some(Boolean) ? 'mixed' : 'short';
}
export function coverage(parts, targets) {
  assert.ok(targets.length);
  const bits = targets.map((t) =>
    parts.some(
      (p) =>
        p.page === t.page &&
        p.block === t.block &&
        p.intervals.some(([a, b]) => a <= t.start && t.end <= b),
    ),
  );
  return { fullTurns: bits.filter(Boolean).length, allTurnsFull: bits.every(Boolean), bits };
}

function digest(value) {
  assert.match(value, /^[a-f0-9]{64}$/u);
}
function count(value, min = 0) {
  assert.ok(Number.isSafeInteger(value) && value >= min);
}
function validateLayout(layout) {
  assert.ok(layout.length);
  return layout.map((blocks, page) => {
    assert.ok(blocks.length);
    const turns = [];
    for (const [block, d] of blocks.entries()) {
      digest(d.digest);
      count(d.points, 1);
      count(d.bytes, d.points);
      assert.ok(d.points <= maxPoints && d.bytes <= d.points * 4);
      let cursor = 0;
      for (const { turn, start, end, digest: sha, breaks } of d.turns) {
        digest(sha);
        assert.equal(turn, turns.length);
        assert.equal(start, cursor);
        count(end, start + 1);
        if (breaks !== undefined) {
          assert.ok(Array.isArray(breaks) && breaks.length);
          let previous = start - 1;
          for (const offset of breaks) {
            count(offset, previous + 1);
            assert.ok(offset < end);
            previous = offset;
          }
        }
        if (block && !cursor) assert.ok(blocks[block - 1].points + 1 + end > maxPoints);
        turns.push({ page, block, turn, start, end });
        cursor = end + 1;
      }
      assert.equal(cursor, d.points + 1);
    }
    return turns;
  });
}

function views(layout, parts) {
  const seen = new Map();
  for (const p of parts) {
    count(p.page);
    count(p.block);
    const block = layout[p.page][p.block];
    assert.ok(block);
    const key = [p.page, p.block].join('/');
    assert.ok(!seen.has(key));
    seen.set(key, p);
    digest(p.visible);
    digest(p.pin);
    count(p.matches);
    count(p.points, 1);
    assert.ok(['l0', 'l1', 'l2'].includes(p.level));
    let end = -1,
      shown = 0;
    for (const interval of p.intervals) {
      assert.equal(interval.length, 2);
      const [a, b] = interval;
      count(a, end + 1);
      count(b, a + 1);
      assert.ok(b <= block.points);
      shown += b - a;
      end = b;
    }
    assert.ok(shown <= p.points && (p.matches || !shown));
    if ('partial' in p) assert.ok(p.partial === true && p.level === 'l2');
    if (p.level === 'l2') {
      assert.equal(p.matches, 1);
      assert.equal(p.intervals.length, 1);
      assert.equal(shown, p.points);
      if (p.partial) assert.ok(shown < block.points);
      else {
        assert.equal(shown, block.points);
        assert.equal(p.visible, block.digest);
      }
    }
  }
  return seen;
}

function size(receipt, cap = Number.MAX_SAFE_INTEGER) {
  digest(receipt.sha);
  count(receipt.bytes, 1);
  assert.ok(receipt.bytes <= cap);
  return receipt.bytes;
}
function checkTurnSource(layout, source, part, check) {
  const { page, block, visible: digest } = part;
  const { start, end } = check;
  assert.deepEqual(source, { page, block, start, end, digest });
  const { turns, points } = layout[page][block];
  const boundary = (n) => turns.some((t) => t.end === n || t.breaks?.includes(n));
  assert.ok(start === 0 || boundary(start - 1));
  assert.ok(end === points || boundary(end));
  const exact = turns.find((t) => t.start === start && t.end === end);
  if (exact) assert.equal(digest, exact.digest);
}

function validateObservation(layout, obs, seq, turnSources, mode) {
  const { request, response, status, prompt, first, extra, check, overviews } = obs;
  digest(obs.query);
  assert.ok(['read', 'ineligible_paragraph', 'no_eligible_lead'].includes(status));
  assert.equal(!!request, status !== 'no_eligible_lead');
  assert.equal(!!response, status === 'read');
  if (!request) assert.equal(request, null);
  if (!response) assert.equal(response, null);
  count(overviews);
  assert.ok(overviews <= 10 && (request || !overviews));
  if (response) {
    digest(obs.selection);
    assert.equal(typeof obs.limited, 'boolean');
  } else {
    assert.deepEqual([obs.selection, obs.limited, extra], [null, null, []]);
  }
  const initial = views(layout, first);
  views(layout, extra);
  assert.ok(first.every((p) => !p.partial));
  assert.ok(extra.every((p) => p.level === 'l2'));
  assert.ok(
    obs.reopened.length >= extra.length + Number(!!first.length) &&
      obs.reopened.length <= first.length + extra.length,
  );
  for (const pair of obs.reopened) {
    assert.equal(pair.length, 2);
    pair.forEach(digest);
  }
  const initialReopens = obs.reopened.slice(0, obs.reopened.length - extra.length);
  const previews = new Map();
  for (const [key, level] of [
    ['turnPreviews', 'l0'],
    ['turnOverviews', 'l1'],
  ]) {
    if (!Object.hasOwn(obs, key)) continue;
    const pins = obs[key];
    assert.ok(request && Array.isArray(pins) && pins.length && previews.size + pins.length <= 10);
    if (level === 'l1') assert.ok(pins.length <= overviews);
    for (const pin of pins) {
      digest(pin);
      assert.ok(!previews.has(pin));
      const parts = first.filter((p) => p.pin === pin);
      assert.ok(parts.length === 1 && parts[0].level === level);
      // A narrow selector derived by opening a group did not appear in
      // recall. Require the actual initial single-block reopen as well.
      const opened = initialReopens.filter(([id]) => id === pin);
      assert.equal(opened.length, 1);
      previews.set(pin, opened[0]);
    }
  }
  // Whole passages are reopened first, then an optional L1 excerpt,
  // then dialogue windows. Only the latter have line-boundary receipts.
  const checks = [];
  if (check !== null) {
    assert.ok(overviews && check);
    checks.push(check);
  }
  const turnBase = checks.length;
  if (Object.hasOwn(obs, 'turnChecks')) {
    const turns = obs.turnChecks;
    assert.ok(Array.isArray(turns) && turns.length && turns.length <= 8);
    assert.ok(turns.length <= previews.size);
    assert.ok(Array.isArray(turnSources) && turnSources.length === turns.length);
    checks.push(...turns);
  } else assert.equal(turnSources, undefined);
  const whole = extra.length - checks.length;
  assert.ok(whole >= 0 && extra.slice(0, whole).every((p) => !p.partial));
  // The larger ceiling is available only when the planner can send a
  // displayed, independently reopenable L0 or L1 dialogue selector.
  const extended = mode === 'dialogue_extended' && previews.size > 0;
  if (obs.turnChecks && (check || whole))
    assert.ok(
      obs.turnOverviews || extended,
      'Mixed turns require dialogue overviews or an extended dialogue read',
    );
  // The same single-block selector must reopen the identical source, even
  // when its final use was a restoration or an excerpt rather than a turn.
  if (obs.turnOverviews || obs.turnChecks) {
    for (const [i, part] of extra.entries()) {
      const opened = obs.reopened.at(i - extra.length);
      assert.equal(opened[0], part.pin);
      const origin = initial.get([part.page, part.block].join('/'));
      if (origin) assert.equal(part.pin, origin.pin);
      if (previews.has(part.pin)) assert.deepEqual(opened, previews.get(part.pin));
    }
  }
  for (const [i, verified] of checks.entries()) {
    const part = extra[whole + i];
    const origin = initial.get([verified.page, verified.block].join('/'));
    assert.ok(obs.limited && part.partial && verified.found === true);
    assert.equal(verified.id, seq + 1 + i);
    size(verified.request);
    size(verified.response);
    assert.deepEqual(
      [verified.page, verified.block, verified.quote, verified.pin],
      [part.page, part.block, part.visible, part.pin],
    );
    assert.deepEqual(part.intervals, [[verified.start, verified.end]]);
    assert.equal(origin.pin, part.pin);
    if (i < turnBase) assert.equal(origin.level, 'l1');
    else {
      assert.ok(previews.has(part.pin));
      checkTurnSource(layout, turnSources[i - turnBase], part, verified);
    }
  }
  assert.equal(prompt.id, seq);
  const costs = {
    recallInput: size(obs.recall),
    initial: size(obs.initial, 8192),
    linkedInput: request ? size(request) : 0,
    linkedOutput: response ? size(response, readLimit(extended ? mode : 'linked')) : 0,
    promptInput: size(prompt.request),
    promptOutput: size(prompt.response),
  };
  costs.promptTotal = costs.promptInput + costs.promptOutput;
  costs.serviceTotal = costs.recallInput + costs.initial + costs.linkedInput + costs.linkedOutput;
  return costs;
}

export function readLimit(mode) {
  assert.ok(['linked', 'dialogue', 'dialogue_overviews', 'dialogue_extended'].includes(mode));
  return mode === 'dialogue_extended' ? 8192 : 3072;
}

// Original linked runs omit the mode. Small in-memory fixtures predating
// the larger budget can also lack the file-level protocol and byte cap.
export function transcriptMode(run) {
  const explicit = Object.hasOwn(run, 'mode');
  const mode = explicit ? run.mode : 'linked';
  const limit = readLimit(mode);
  assert.ok(!explicit || mode !== 'linked');
  if (
    mode === 'dialogue_extended' ||
    Object.hasOwn(run, 'protocol') ||
    Object.hasOwn(run, 'maxReadBytes')
  )
    assert.equal(run.maxReadBytes, limit, 'Read budget does not match transcript mode');
  return mode;
}

function samples(run) {
  const mode = transcriptMode(run);
  const skipped = { adversarial: 0, noEvidence: 0, unresolved: 0 };
  const rows = [];
  let marked = 0,
    total = 0;
  for (const [group, g] of run.groups.entries()) {
    assert.equal(group, g.group);
    digest(g.original);
    digest(g.source);
    const labels = validateLayout(g.layout);
    const indexes = [];
    let seq = 1;
    for (const r of g.rows) {
      count(r.index);
      count(r.category, 1);
      assert.ok(r.category <= 4 && r.index > (indexes.at(-1) ?? -1));
      indexes.push(r.index);
      digest(r.untrimmed);
      const { observed, targets } = r;
      if (mode === 'linked') {
        assert.ok(
          !Object.hasOwn(observed, 'turnPreviews') &&
            !Object.hasOwn(observed, 'turnOverviews') &&
            !Object.hasOwn(observed, 'turnChecks'),
          'Dialogue previews require an explicit dialogue mode',
        );
      } else if (mode === 'dialogue') {
        assert.ok(
          !Object.hasOwn(observed, 'turnOverviews'),
          'L1 previews require dialogue_overviews mode',
        );
      }
      for (const t of targets) {
        count(t.page);
        count(t.turn);
        assert.deepEqual(labels[t.page][t.turn], t);
      }
      assert.equal(new Set(targets.map((t) => [t.page, t.turn].join('/'))).size, targets.length);
      assert.equal(r.stratum, stratum(g.layout, targets));
      const costs = validateObservation(g.layout, observed, seq, r.turnSources, mode);
      seq += 1 + Number(!!observed.check) + (observed.turnChecks?.length ?? 0);
      assert.deepEqual(r.first, coverage(observed.first, targets));
      assert.deepEqual(r.linked, coverage([...observed.first, ...observed.extra], targets));
      const lengths = targets.map((t) => long(g.layout, t));
      rows.push({ ...r, group, lengths, costs });
      marked += targets.length;
    }
    for (const { index, reason } of g.omitted) {
      assert.ok(Object.hasOwn(skipped, reason));
      skipped[reason]++;
      indexes.push(index);
    }
    indexes.sort((a, b) => a - b).forEach((n, i) => assert.equal(n, i));
    total += indexes.length;
  }
  assert.deepEqual(
    [run.n, run.marked, run.total, run.skipped],
    [rows.length, marked, total, skipped],
  );
  return rows;
}
function costSummary(rows) {
  if (!rows.length) return null;
  return Object.fromEntries(
    Object.keys(rows[0].costs).map((key) => {
      const values = rows.map((r) => r.costs[key]).sort((a, b) => a - b);
      const total = values.reduce((a, b) => a + b, 0);
      return [
        key,
        {
          total,
          mean: total / values.length,
          p95: values[Math.ceil(values.length * 0.95) - 1],
          max: values.at(-1),
        },
      ];
    }),
  );
}
function totals(rows) {
  const sum = (fn) => rows.reduce((n, r) => n + Number(fn(r)), 0);
  const arm = (field) => {
    const allTurnsFull = sum((r) => r[field].allTurnsFull);
    return {
      allTurnsFull,
      fullTurns: sum((r) => r[field].fullTurns),
      fullLongTurns: sum((r) => r[field].bits.filter((bit, i) => bit && r.lengths[i]).length),
      rate: rows.length ? allTurnsFull / rows.length : null,
    };
  };
  const requested = (r) => !!(r.observed.turnPreviews || r.observed.turnOverviews);
  const reads = {};
  for (const {
    observed: { status },
  } of rows)
    reads[status] = (reads[status] ?? 0) + 1;
  return {
    n: rows.length,
    marked: sum((r) => r.targets.length),
    longMarked: sum((r) => r.lengths.filter(Boolean).length),
    first: arm('first'),
    linked: arm('linked'),
    reads,
    withOverviews: sum((r) => !!r.observed.overviews),
    excerpt: sum((r) => !!r.observed.check),
    ...(rows.some(requested) && {
      withTurnPreviews: sum(requested),
      withTurns: sum((r) => !!r.observed.turnChecks),
      turnChecks: sum((r) => r.observed.turnChecks?.length ?? 0),
    }),
    unaligned: sum((r) => r.observed.first.filter((p) => !p.matches).length),
    ambiguous: sum((r) => r.observed.first.filter((p) => p.matches > 1).length),
  };
}
export function summarize(run) {
  const rows = samples(run);
  const byStratum = { all: rows, anyLong: rows.filter((r) => r.stratum !== 'short') };
  for (const name of ['allLong', 'mixed', 'short'])
    byStratum[name] = rows.filter((r) => r.stratum === name);
  const summary = {};
  for (const [name, set] of Object.entries(byStratum)) {
    const groups = Object.entries(Object.groupBy(set, (r) => r.group)).map(([group, items]) => ({
      group: Number(group),
      ...totals(items),
    }));
    const macro = (arm) =>
      groups.length ? groups.reduce((sum, g) => sum + g[arm].rate, 0) / groups.length : null;
    summary[name] = {
      ...totals(set),
      costs: costSummary(set),
      groups,
      macro: { first: macro('first'), linked: macro('linked') },
    };
  }
  if (Object.hasOwn(run, 'summary')) assert.deepEqual(run.summary, summary);
  return summary;
}

// Each arm's cap is checked against its mode during replay. A comparison
// can change the mode and its fixed ceiling together.
function controls({ engine, groups, summary, mode, maxReadBytes, ...meta }) {
  return { ...meta, groups: groups.map(({ rows, ...group }) => group) };
}
export function compareTranscripts(before, after) {
  assert.deepEqual(
    controls(before),
    controls(after),
    'Different inputs, layouts, settings or runner',
  );
  const left = samples(before),
    right = samples(after);
  assert.equal(left.length, right.length);
  const changedRows = [],
    wins = [],
    losses = [],
    turnWins = [],
    turnLosses = [];
  const whole = (o) => o.extra.filter((p) => !p.partial);
  for (const [i, a] of left.entries()) {
    const b = right[i],
      x = a.observed,
      y = b.observed;
    const key = [a.group, a.index];
    for (const k of ['group', 'index', 'category', 'untrimmed', 'targets', 'stratum'])
      assert.deepEqual(a[k], b[k]);
    assert.deepEqual([x.query, x.recall], [y.query, y.recall]);
    const initial = !equal(x.initial, y.initial) || !equal(x.first, y.first);
    const request = !equal(x.request, y.request),
      response = !equal(x.response, y.response);
    const wholeChanged = !equal(whole(x), whole(y));
    if (!request) {
      // A larger eligible read has distinct serialized arguments, even
      // when it returns the same evidence or cannot open the paragraph.
      if (x.turnPreviews || x.turnOverviews)
        assert.equal(readLimit(transcriptMode(before)), readLimit(transcriptMode(after)));
      assert.deepEqual(x.turnPreviews, y.turnPreviews);
      assert.deepEqual(x.turnOverviews, y.turnOverviews);
    }
    if (!response) assert.deepEqual(x.extra, y.extra);
    if (initial || request || response || wholeChanged)
      changedRows.push({
        key,
        stratum: a.stratum,
        initial,
        request,
        response,
        wholeChanged,
        before: a.linked.bits,
        after: b.linked.bits,
      });
    if (a.linked.allTurnsFull !== b.linked.allTurnsFull)
      (b.linked.allTurnsFull ? wins : losses).push(key);
    for (const [j, t] of a.targets.entries())
      if (a.linked.bits[j] !== b.linked.bits[j])
        (b.linked.bits[j] ? turnWins : turnLosses).push({ key, long: a.lengths[j], ...t });
  }
  const changed = (k) => changedRows.filter((r) => r[k]).length;
  return {
    modes: { before: transcriptMode(before), after: transcriptMode(after) },
    initialChanged: changed('initial'),
    requestChanged: changed('request'),
    responseChanged: changed('response'),
    fullPassagesChanged: changed('wholeChanged'),
    wins,
    losses,
    turnWins,
    turnLosses,
    changedRows,
  };
}
