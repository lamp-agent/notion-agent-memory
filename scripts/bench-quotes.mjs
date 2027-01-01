// Reproduce the public, punctuation-heavy development comparison. Each
// measurement uses only synthetic input and its own in-memory SQLite store.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildDigest, runnerDigest, sha } from './evidence-utils.mjs';

const here = fileURLToPath(new URL('../', import.meta.url));
const sentinel = 'Unrelated project sentinel';
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const when = '2028-01-01T00:00:00Z',
  edited = '2027-01-01T00:00:00Z';
const source = id(1),
  title = 'Cherrylake';
const cases = [
  ['simple', 'North pier at noon.'],
  ['ampersand', '青鹭 & 白鹭，湖心岛 🍂'],
  ['normalization', 'e\u0301 / é / ＡＢＣ'],
  ['identifier', 'weather_log ends at 21:30'],
  ['backslash', String.raw`C:\birds\field_notes\spring`],
  ['literal-escape', String.raw`keep the actual \_ and \\ before the next label`],
  ['price', 'The guide costs $3.50 today.'],
  ['brackets', '[Group A] at the ferry terminal'],
  ['angle', 'Area <west> is open & area <east> is closed.'],
  ['formula', 'a*b ~= x_y'],
  ['inline-code', 'Use the `rack_12` label'],
  ['line-feed', 'Open at noon.\nMeet by the gate.'],
  ['carriage-return', 'One\r\nTwo'],
  ['entity', 'A literal &amp; is five characters.'],
  ['break-spelling', 'Record the literal <br> tag.'],
  ['link-spelling', '[route_map](left) is a label.'],
  ['mixed', '🧭 南门 北门 [周日] $20 ~ $22.'],
  ['currency', 'Budget ¥40 or $6 at gate B.'],
  ['markup', '**east** ~~west~~ __north__'],
  ['unicode', '🌻 入口甲_C，乘坐 3 🚍，换乘 [A] 线。'],
];
const passages = cases.map(([kind, value]) => ({
  kind,
  body: 'Juniper ' + value,
}));
const esc = {
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&apos;': "'",
};
function decode(text, external, url) {
  assert.equal(typeof text, 'string');
  if (!external) return text;
  const prefix = '<untrusted_external_memory source="' + url + '">',
    end = '</untrusted_external_memory>';
  assert.ok(text.startsWith(prefix) && text.endsWith(end), 'Missing external envelope');
  const value = text.slice(prefix.length, -end.length);
  assert.ok(!/[<>]|&(?!(?:lt|gt|amp|quot|apos);)/u.test(value), 'Unexpected external markup');
  return value.replace(/&(?:lt|gt|amp|quot|apos);/gu, (k) => esc[k]);
}

function sameProject(value, { page, block }) {
  const raw = JSON.stringify(value);
  assert.ok(!raw.includes(sentinel), 'Unexpected text from the other project');
  // Include references outside the excerpt such as compact citation URLs.
  const ids = [source, page, block].map((s) => s.replaceAll('-', ''));
  for (const ref of raw.replaceAll('-', '').match(/00000000000040008000[0-9]{12}/gu) ?? []) {
    assert.ok(ids.includes(ref), 'Unexpected ID from another project');
  }
}

function checkDecision(decision, { external, pageUrl, scope }) {
  // Even block decisions wrap external scope names at page level.
  assert.equal(decode(decision.scope, external, pageUrl), scope);
  assert.equal(decision.as_of_iso, new Date(when).toISOString());
  assert.equal(decision.valid_from, new Date(edited).toISOString());
  assert.equal(decision.valid_until, null);
  assert.equal(decision.synced_at, edited);
  assert.equal(decision.start_basis, 'indexed');
}

function checkSource(item, context, url) {
  const { external, page, scope, tier } = context;
  assert.equal(item.url, url);
  assert.equal(item.page_id, page);
  assert.equal(decode(item.title, external, url), title);
  assert.equal(item.content_trust_tier, tier);
  assert.equal(decode(item.source_scope, external, url), scope);
  assert.equal(item.valid_from, new Date(edited).toISOString());
  assert.equal(item.valid_until, null);
  assert.equal(item.page_last_edited_time, edited);
  assert.equal(item.next_text_offset, null);
}

// Each fixture page contains a title and one short paragraph, both in
// the same edition. The page selector may read both. A block pins only one.
function verifyWindow(x, hit, context) {
  const { external, block, blockUrl, pageUrl, tier, page } = context;
  assert.equal(x.text_offset, 0);
  assert.equal(x.next_offset, null);
  assert.equal(x.detail_level, 'l2');
  assert.deepEqual(x.decisions, [{ ...hit.decision, page_id: page }]);
  const whole = hit.expand.page_id !== undefined;
  assert.equal(x.chunks.length, whole ? 2 : 1);
  const paragraph = x.chunks.at(-1);
  checkSource(paragraph, context, blockUrl);
  assert.equal(paragraph.trust_tier, tier);
  assert.equal(paragraph.block_id, block);
  assert.equal(paragraph.chunk_id, 'block:' + block);
  assert.equal(paragraph.chunk_kind, 'text_block');
  const text = decode(paragraph.text, external, blockUrl);
  if (!whole) {
    assert.ok(!('body_markdown' in x || 'body_text' in x));
    return text;
  }
  const heading = x.chunks[0];
  checkSource(heading, context, pageUrl);
  assert.equal(heading.trust_tier, tier);
  assert.equal(heading.block_id, null);
  assert.equal(heading.chunk_id, 'page:' + page);
  assert.equal(heading.text_source, 'title');
  assert.equal(decode(heading.text, external, pageUrl), title);
  checkSource(x, context, pageUrl);
  const plain = hit.expand.page_text === 'plain';
  assert.ok(plain || hit.expand.page_text === undefined);
  assert.equal('body_markdown' in x, !plain);
  assert.equal('body_text' in x, plain);
  const pageText = decode(plain ? x.body_text : x.body_markdown, external, pageUrl);
  assert.equal(text, pageText, 'Page and paragraph disagree');
  return pageText;
}

async function verify(read, hit, context, quote) {
  const { body, external, url } = context;
  const x = await read({ ...hit.expand, verify_quote: quote });
  sameProject(x, context);
  assert.equal(x.source_version, hit.expand.expected_version, 'edition');
  assert.equal(x.quote_check.url, url, 'location');
  const visible = verifyWindow(x, hit, context);
  assert.equal(visible, decode(hit.excerpt, external, url), 'view');
  const check = x.quote_check;
  if (check.status === 'not_found_in_window') {
    assert.deepEqual(check, { status: 'not_found_in_window', url, next_text_offset: null });
    return false;
  }
  assert.equal(check.status, 'found');
  assert.equal(check.next_text_offset, undefined);
  assert.ok(
    Number.isSafeInteger(check.start) &&
      Number.isSafeInteger(check.end) &&
      check.start >= 0 &&
      check.end <= [...visible].length,
    'offset',
  );
  assert.equal([...visible].slice(check.start, check.end).join(''), quote, 'offset');
  assert.ok(body.includes(quote), 'Quote does not exist in the original paragraph');
  return true;
}

function summarize(records) {
  return {
    reads: records.length,
    exact: records.filter((r) => r.exact).length,
    originalVerified: records.filter((r) => r.originalVerified).length,
    copyVerified: records.filter((r) => r.copyVerified).length,
    supported: records.filter(supported).length,
    firstBytes: records.reduce((sum, r) => sum + r.firstBytes, 0),
  };
}
function supported(r) {
  return r.exact && r.originalVerified && r.copyVerified;
}

export function pairQuotes(before, after) {
  const result = { gained: 0, lost: 0, both: 0, neither: 0 };
  const prior = new Map(before.records.map((r) => [r.key, supported(r)]));
  assert.equal(prior.size, before.records.length, 'Duplicate keys');
  for (const row of after.records) {
    const was = prior.get(row.key);
    assert.ok(prior.delete(row.key), 'Unpaired reading');
    const now = supported(row);
    result[was ? (now ? 'both' : 'lost') : now ? 'gained' : 'neither']++;
  }
  assert.equal(prior.size, 0, 'Missing reading');
  return result;
}

export async function measureQuotes(root = here) {
  const path = resolve(root);
  const engineSha256 = buildDigest(join(path, 'dist'));
  const records = [];
  const file = (name) => join(path, 'dist', name + '.js');
  const load = (mod) => import(pathToFileURL(file(mod)).href);
  const { mapBlock, mapPage } = await load('notion/block-mapper');
  const { SqliteStore } = await load('storage/sqlite-store');
  const { HybridSearch } = await load('search/hybrid-search');
  const { MemoryRanking } = await load('search/memory-ranking');
  const { MemoryExpansion } = await load('service/memory-expansion');
  const store = new SqliteStore(':memory:');
  try {
    store.bind(source);
    const now = () => Date.parse(when);
    const rank = new MemoryRanking(
      store,
      new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now),
      { now },
    );
    const reader = new MemoryExpansion(store, {}, 1024 * 1024, {}, now);
    const read = async (input) => {
      const result = await reader.expand(input);
      assert.ok(!result.isError);
      assert.equal(result.content.length, 1);
      assert.equal(result.content[0].type, 'text');
      return JSON.parse(result.content[0].text);
    };
    const rich = (content) => [
      { type: 'text', text: { content, link: null }, plain_text: content },
    ];
    function insert(n, scope, value, external) {
      const page = id(n * 2 + 2),
        block = id(n * 2 + 3);
      const b = mapBlock(
        {
          id: block,
          type: 'paragraph',
          last_edited_time: edited,
          paragraph: { rich_text: rich(value) },
        },
        page,
        null,
        0,
      ).block;
      assert.equal(b.plain_text, value);
      const snap = mapPage(
        {
          id: page,
          created_time: edited,
          last_edited_time: edited,
          properties: { Name: { type: 'title', title: rich(title) } },
        },
        source,
        { title: 'Name' },
        [b],
        [],
      );
      Object.assign(snap.source, {
        scope,
        valid_from: edited,
        synced_at: edited,
      });
      snap.authorship = external
        ? {}
        : { creator: 'person', editor: 'person', verifiedEdition: true };
      store.upsertPage(snap);
      return { page, block };
    }
    insert(0, 'other', 'Juniper ' + sentinel + '.', false);
    for (const [j, { kind, body }] of passages.entries())
      for (const external of [false, true]) {
        const n = 1 + 2 * j + Number(external),
          scope = 'birds/' + n;
        const { page, block } = insert(n, scope, body, external);
        for (const lookup of ['title', 'block']) {
          const result = await rank.recall({
            query: lookup === 'title' ? title : 'Juniper',
            scope,
            as_of_iso: when,
            decision_context: true,
            reinforce: false,
            pin_sources: 'compact',
            detail_level: 'auto_budget',
            max_tokens: 8192,
            limit: 1,
          });
          assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
          assert.ok(result.tokens_used <= 8192);
          sameProject(result, { page, block });
          assert.equal(result.hits.length, 1);
          const [hit] = result.hits;
          assert.equal(hit.page_id, page);
          assert.equal(hit.trust_tier, external ? 'external_untrusted' : 'human_authored');
          assert.equal(hit.detail_level, 'l2');
          assert.equal(hit.expand.scope, scope);
          assert.equal(Date.parse(hit.expand.as_of_iso), Date.parse(when));
          assert.equal(hit.expand.decision_context, true);
          const pageUrl = 'https://www.notion.so/' + page.replaceAll('-', '');
          const blockUrl = pageUrl + '#' + block.replaceAll('-', '');
          const url = lookup === 'block' ? blockUrl : pageUrl;
          assert.equal(hit.expand.page_id !== undefined, lookup === 'title');
          assert.equal(hit.expand.chunk_ids !== undefined, lookup === 'block');
          if (lookup === 'title') assert.equal(hit.expand.page_id, page);
          else {
            assert.deepEqual(hit.expand.chunk_ids, ['block:' + block]);
            assert.equal(hit.expand.page_text, undefined);
          }
          assert.match(hit.expand.expected_version, /^[a-zA-Z0-9_-]{43}$/u);
          const excerpt = decode(hit.excerpt, external, url);
          assert.ok(excerpt.length > 0);

          const context = {
            body,
            external,
            url,
            pageUrl,
            blockUrl,
            page,
            block,
            scope,
            tier: hit.trust_tier,
          };
          checkDecision(hit.decision, context);
          const originalVerified = await verify(read, hit, context, body);
          const copyVerified = await verify(read, hit, context, excerpt);
          if (body === excerpt)
            assert.equal(originalVerified, copyVerified, 'Identical quote checks disagree');
          const trust = external ? 'external' : 'authored';
          records.push({
            key: [kind, trust, lookup].join('/'),
            sample: kind,
            trust,
            lookup,
            firstBytes: result.tokens_used,
            exact: body === excerpt,
            originalVerified,
            copyVerified,
          });
        }
      }
  } finally {
    store.close();
  }
  assert.equal(records.length, passages.length * 4);
  assert.equal(new Set(records.map((r) => r.key)).size, records.length);
  assert.equal(buildDigest(join(path, 'dist')), engineSha256, 'Build changed during measurement');
  return { engineSha256, summary: summarize(records), records };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'node scripts/bench-quotes.mjs [--candidate PACKAGE_ROOT] [--baseline PACKAGE_ROOT]',
    );
    console.log(
      'Build this checkout first. Use trusted package directories only. No client or Notion access.',
    );
  } else {
    const report = {
      protocol: 'literal-quotes-v1',
      node: process.version,
      sqlite: process.versions.sqlite,
      runnerSha256: runnerDigest(import.meta.url),
      fixtureSha256: sha(JSON.stringify(passages)),
      distinctParagraphs: passages.length,
      firstLimitBytes: 8192,
      liveNotion: null,
      modelScore: null,
    };
    if (values.baseline !== undefined) report.baseline = await measureQuotes(values.baseline);
    report.candidate = await measureQuotes(values.candidate);
    if (report.baseline) report.paired = pairQuotes(report.baseline, report.candidate);
    console.log(JSON.stringify(report, null, 2));
  }
}
