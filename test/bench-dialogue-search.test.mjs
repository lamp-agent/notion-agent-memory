import assert from 'node:assert/strict';
import test from 'node:test';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import { expansionFor } from '../dist/service/evidence.js';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';
import { benchmarkProfile } from '../scripts/benchmark-profile.mjs';
import { evaluateTranscripts } from '../scripts/bench-transcripts.mjs';
import { auditLinkedMatches, checkLinkedQuote } from '../scripts/check-linked-excerpt.mjs';
import { compareTranscriptPages } from '../scripts/compare-transcript-pages.mjs';
import { buildStore, sha } from '../scripts/evidence-utils.mjs';
import { observeTranscripts } from '../scripts/transcript-observer.mjs';
import { compareTranscripts, summarize } from '../scripts/transcript-report.mjs';

test('search checks a new single-block edition, complete lines, page exclusions and quote offsets', async (t) => {
  const line = 'Bea: tea & biscuits 🐾';
  const text = 'Ana: 😀\n' + line + '\nAna: Thanks!';
  const longest = 'Ana: ' + '🎏'.repeat(1533) + '!';
  const { engine, positions, close } = buildStore([
    [text],
    [text, text],
    [text],
    ['Bea: hello\n' + longest + '\nBea: goodbye'],
    ['Bea: hello\n' + longest + '!\nBea: goodbye'],
  ]);
  t.after(close);
  const reader = new MemoryExpansion(engine.store, {}, 1024);
  const pin = expansionFor(engine.store.disclosure, { pin_sources: true });
  const blocks = [...positions].map(([block_id, pos]) => ({
    pos,
    expand: pin({ page_id: pos.page_id, block_id, chunk_id: 'block:' + block_id }),
  }));
  const open = async (args) => JSON.parse((await reader.expand(args)).content[0].text);
  async function window(i, raw) {
    const { pos, expand } = blocks[i];
    const [chunk] = (await open(expand)).chunks;
    const start = [...pos.text.slice(0, pos.text.indexOf(raw))].length;
    return {
      page_id: pos.page_id,
      trust_tier: chunk.content_trust_tier,
      epistemic_status: chunk.epistemic_status,
      valid_from: chunk.valid_from,
      valid_until: chunk.valid_until,
      page_last_edited_time: chunk.page_last_edited_time,
      expand,
      start,
      end: start + [...raw].length,
      text: untrustedEnvelope(raw, chunk.url).text,
    };
  }
  const first = await window(1, line);
  const whole = await window(3, text);
  const limit = await window(4, longest);
  const [lead] = blocks;
  const fixture = {
    links: {
      sources: [lead.expand],
      extend_dialogue: true,
      max_bytes: 8192,
      search_dialogues: true,
    },
    pins: [lead.expand],
    body: { limited: true, passages: [], dialogue_matches: [first, whole, limit] },
  };
  const audit = ({ links, body, pins }) => auditLinkedMatches(reader, positions, links, body, pins);
  const { matches, searchPages } = await audit(fixture);
  assert.deepEqual(searchPages, [0]);
  assert.deepEqual(
    matches.map((m) => m.text),
    [line, text, longest],
  );
  assert.equal(matches[0].start, 7);
  assert.equal(matches[2].text.length, 3072);
  const { expand, start } = first;
  const quote = await open({ ...expand, text_offset: start, verify_quote: line });
  checkLinkedQuote(quote, blocks[1].pos, expand, first);
  quote.quote_check.start++;
  assert.throws(() => checkLinkedQuote(quote, blocks[1].pos, expand, first));
  const empty = structuredClone(fixture);
  delete empty.body.dialogue_matches;
  assert.deepEqual(await audit(empty), { matches: [], searchPages: [0] });
  const samePage = await window(2, line);
  const tooLong = await window(5, longest + '!');
  for (const change of [
    ({ links }) => delete links.search_dialogues,
    ({ links }) => delete links.extend_dialogue,
    ({ links }) => (links.max_bytes = 3072),
    ({ links }) => links.sources.push(samePage.expand),
    ({ links }) => (links.skip_chunk_ids = first.expand.chunk_ids),
    ({ pins }) => pins.push(first.expand),
    ({ body }) => body.passages.push(samePage),
    ({ body }) => (body.turns = [{ chunk_id: first.expand.chunk_ids[0] }]),
    ({ body }) => (body.excerpt = first),
    ({ body }) => (body.limited = false),
    ({ body }) => (body.dialogue_matches = []),
    ({ body }) => body.dialogue_matches.push(samePage),
    ({ body }) => (body.dialogue_matches[1] = samePage),
    ({ body }) => (body.dialogue_matches[2] = tooLong),
    (_, item) => (item.page_id = whole.page_id),
    (_, item) => (item.expand.expected_version = 'x'.repeat(43)),
    (_, item) => (item.expand.scope = ''),
    (_, item) => item.expand.chunk_ids.push(whole.expand.chunk_ids[0]),
    (_, item) => (item.trust_tier = 'system'),
    (_, item) => delete item.page_last_edited_time,
    (_, item) => (item.text = line),
    (_, item) => (item.text = item.text.replace('tea', 'pie')),
    (_, item) => item.start++,
    (_, item) => item.end--,
    (_, item) => (item.end = start + line.length),
  ]) {
    const copy = structuredClone(fixture);
    change(copy, copy.body.dialogue_matches[0]);
    await assert.rejects(audit(copy));
  }
});

const turn = (dia_id, speaker, text) => ({ dia_id, speaker, text });
const search = 'dialogue_search';
const extended = 'dialogue_extended';
const run = (world, mode) => evaluateTranscripts([world], observeTranscripts, mode);

function bannerConversation(padding = 160) {
  const conversation = {
    session_1: [
      turn('a', 'Ana', 'Who has the festival banners?'),
      turn('b', 'Bea', 'I sent the list of festival banners.'),
      turn('c', 'Ana', 'Thanks!'),
      turn('d', 'Bea', 'Are the festival banners ready?'),
      turn('e', 'Ana', 'Yes!'),
    ],
  };
  const evidence = [];
  for (let i = 0; i < 14; i++) {
    evidence.push('answer' + i);
    conversation['session_' + (i + 2)] = [
      turn('left' + i, 'Bea', 'b'.repeat(1880)),
      turn(
        'answer' + i,
        'Ana',
        'The festival banners are at booth ' + i + ' 🎏 & ' + 'a'.repeat(padding),
      ),
      turn('right' + i, 'Bea', 'c'.repeat(1980)),
    ];
  }
  const question = { question: 'Where are the festival banners?', category: 1, evidence };
  return { conversation, qa: [question, question] };
}

test('scoped MCP previews keep their versions across parsing, independent reopens and replay', async () => {
  for (const flag of ['--personal-legacy', '--personal']) {
    const profile = await benchmarkProfile(flag);
    const observe = (pages, queries, mode) => observeTranscripts(pages, queries, mode, profile);
    for (const mode of ['linked', 'dialogue', 'dialogue_overviews', extended, search]) {
      // Scoped pins also carry project and decision metadata. Check search
      // with space for extra windows and with a nearly full linked read.
      const worlds =
        mode === search ? [bannerConversation(90), bannerConversation()] : [bannerConversation()];
      const result = await evaluateTranscripts(worlds, observe, mode);
      for (const group of result.groups) {
        const [a, b] = group.rows.map((r) => r.observed);
        assert.deepEqual(a.initial, b.initial);
        assert.deepEqual(a.reopened, b.reopened);
        assert.ok(a.initial.bytes <= 8192 && a.response.bytes <= 8192);
        assert.deepEqual(
          a.matchChecks?.map((m) => m.pin),
          b.matchChecks?.map((m) => m.pin),
        );
      }
      assert.deepEqual(summarize(result), result.summary);
      if (mode === search) assert.ok(result.groups[0].rows[0].observed.matchChecks?.length);
    }
  }
});

test('a real MCP search appends independent windows, replays their costs and pairs page credit', async () => {
  const world = bannerConversation();
  const base = await run(world, extended);
  const after = await run(world, search);
  const a = base.groups[0].rows[0].observed;
  const [row, next] = after.groups[0].rows;
  const b = row.observed;
  assert.deepEqual(b.first, a.first);
  assert.deepEqual(b.initial, a.initial);
  assert.deepEqual(b.turnPreviews, a.turnPreviews);
  assert.deepEqual(b.turnOverviews, a.turnOverviews);
  assert.equal(
    b.prompt.request.bytes - a.prompt.request.bytes,
    Buffer.byteLength(',"search_dialogues":"true"'),
  );
  assert.equal(b.request.bytes - a.request.bytes, Buffer.byteLength(',"search_dialogues":true'));
  assert.ok(b.response.bytes <= 8192);
  assert.deepEqual(new Set(b.searchPages), new Set(b.first.map((p) => p.page)));
  assert.ok(b.matchChecks.length > 0 && b.matchChecks.length <= 3);
  const n = b.matchChecks.length;
  assert.equal(row.matchSources.length, n);
  assert.equal(after.summary.all.withMatches, 2);
  assert.equal(after.summary.all.matchChecks, 2 * n);
  assert.equal(next.observed.prompt.id, b.matchChecks.at(-1).id + 1);
  for (const [i, check] of b.matchChecks.entries()) {
    const window = b.extra.at(i - n);
    assert.ok(window.partial && !b.searchPages.includes(window.page));
    assert.equal(check.id, b.prompt.id + Number(!!b.check) + (b.turnChecks?.length ?? 0) + 1 + i);
    assert.equal(check.pin, b.reopened.at(i - n)[0]);
    assert.deepEqual(row.matchSources[i], {
      page: window.page,
      block: window.block,
      start: check.start,
      end: check.end,
      digest: window.visible,
      units: window.points + 1,
    });
  }
  assert.doesNotMatch(JSON.stringify(after), /festival|booth|🎏/u);
  assert.deepEqual(summarize(JSON.parse(JSON.stringify(after))), after.summary);
  const paired = compareTranscripts(base, after);
  assert.equal(paired.initialChanged, 0);
  assert.equal(paired.fullPassagesChanged, 0);
  const pages = compareTranscriptPages(base, after);
  assert.equal(pages.all.deliveredPages.gains, 2 * n);
  assert.equal(pages.all.deliveredPages.losses, 0);
  assert.deepEqual(
    compareTranscriptPages(after, base).keys.deliveredPages.losses,
    pages.keys.deliveredPages.gains,
  );

  for (const change of [
    (_, r) => delete r.matchSources,
    (_, r) => (r.matchSources[0].digest = sha('incorrect')),
    (_, r) => (r.matchSources[0].units = 3073),
    (_, r) => (r.matchSources[0].units = 1),
    (_, r, record) => (record.mode = extended),
    (_, r, record) => record.groups[0].rows[1].observed.prompt.id--,
    (o) => (o.limited = false),
    (o) => (o.response.bytes = 8193),
    (o) => delete o.searchPages,
    (o) => (o.searchPages = []),
    (o) => o.searchPages.push(o.matchChecks[0].page),
    (o) => o.searchPages.push(o.searchPages[0]),
    (o) => (o.reopened.at(-1)[0] = sha('changed')),
    (o) => delete o.matchChecks,
    (o) => (o.matchChecks = []),
    (o) => (o.matchChecks[0].found = false),
    (o) => (o.matchChecks[0].pin = o.first[0].pin),
    (o) => (o.matchChecks[0].quote = sha('wrong')),
    (o) => o.matchChecks[0].id++,
    (o) => o.matchChecks[0].end--,
    (o) => o.matchChecks[0].start++,
    (o) => delete o.extra.at(-1).partial,
    (o) => (o.extra.at(-1).page = o.first[0].page),
    (o) => (o.extra.at(-1).pin = o.first[0].pin),
    (o) => (o.extra.at(-1).visible = sha('wrong')),
    (o, r) => {
      // Coordinated offset edits still cannot move a quote into a line.
      const item = o.extra.at(-1);
      item.points--;
      item.intervals[0][1]--;
      o.matchChecks.at(-1).end--;
      r.matchSources.at(-1).end--;
      r.matchSources.at(-1).units--;
    },
  ]) {
    const changed = structuredClone(after);
    delete changed.summary;
    const [first] = changed.groups[0].rows;
    change(first.observed, first, changed);
    assert.throws(() => summarize(changed));
    assert.throws(() => compareTranscripts(base, changed));
  }
});

test('a search prompt without dialogue previews keeps the original read and cap', async () => {
  const world = {
    conversation: { session_1: [turn('a', 'Ana', 'The festival banners are at the pier.')] },
    qa: [{ question: 'Where are the festival banners?', category: 1, evidence: ['a'] }],
  };
  const base = await run(world, extended);
  const after = await run(world, search);
  const { observed } = after.groups[0].rows[0];
  assert.equal(observed.searchPages, undefined);
  assert.equal(observed.matchChecks, undefined);
  assert.equal(after.summary.all.withMatches, undefined);
  assert.deepEqual(compareTranscripts(base, after).changedRows, []);
  delete after.summary;
  observed.response.bytes = 3073;
  assert.throws(() => summarize(after));
});

test('replay distinguishes a full-block search window from an ordinary whole passage', async () => {
  const conversation = {
    session_1: [turn('a', 'Ana', 'Hello'), turn('b', 'Ben', 'Hi'), turn('c', 'Ana', 'Thanks')],
    session_2: [turn('d', 'Ben', 'Message')],
    session_3: [turn('e', 'Ana', '🐾'), turn('f', 'Ben', 'Tea?'), turn('g', 'Ana', 'Yes')],
  };
  const qa = [{ question: 'Q', category: 1, evidence: ['f'] }];
  const receipt = (key) => ({ sha: sha(key), bytes: 128 });
  const rpc = (id) => ({ id, request: receipt('ask'), response: receipt('read') });
  function observe(pages) {
    function part(page, level, text) {
      const points = [...text].length;
      return {
        page,
        block: 0,
        level,
        points,
        matches: 1,
        pin: sha('pin' + page),
        visible: sha(text),
        intervals: [[0, points]],
      };
    }
    const first = [part(0, 'l1', 'Ana: Hello'), part(1, 'l2', pages[1][0])];
    const match = { ...part(2, 'l2', pages[2][0]), partial: true };
    return [
      {
        query: sha('Q'),
        recall: receipt('recall'),
        initial: receipt('initial'),
        request: receipt('links'),
        response: receipt('result'),
        selection: sha('plan'),
        status: 'read',
        limited: true,
        overviews: 1,
        first,
        extra: [match],
        prompt: rpc(1),
        check: null,
        turnOverviews: [first[0].pin],
        searchPages: [0, 1],
        reopened: [...first, match].map((p) => [p.pin, sha(pages[p.page][0])]),
        matchChecks: [
          {
            ...rpc(2),
            page: 2,
            block: 0,
            pin: match.pin,
            found: true,
            quote: match.visible,
            start: 0,
            end: match.points,
          },
        ],
      },
    ];
  }
  const result = await evaluateTranscripts([{ conversation, qa }], observe, search);
  const [row] = result.groups[0].rows;
  assert.equal(result.summary.all.linked.allTurnsFull, 1);
  assert.equal(row.matchSources[0].digest, result.groups[0].layout[2][0].digest);
  const fallback = structuredClone(result);
  delete fallback.summary;
  const [other] = fallback.groups[0].rows;
  const o = other.observed;
  o.searchPages = [];
  o.request = receipt('extension');
  o.response = receipt('empty');
  o.extra.pop();
  o.reopened.pop();
  delete o.matchChecks;
  delete other.matchSources;
  other.linked = other.first;
  assert.equal(summarize(fallback).all.withMatches, 0);
  const paired = compareTranscripts(fallback, result);
  assert.equal(paired.fullPassagesChanged, 0);
  assert.deepEqual(paired.wins, [[0, 0]]);
  delete row.observed.extra[0].partial;
  assert.throws(() => summarize(result));
});
