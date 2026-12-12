import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { untrustedEnvelope } from '../dist/security/memory-trust.js';
import {
  compileContextBrief,
  formatContextMarkdown,
  formatClaudeHookJson,
} from '../dist/service/context-brief.js';
import { SqliteStore } from '../dist/storage/sqlite-store.js';

const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
function fixture(t) {
  const store = new SqliteStore(':memory:');
  const stamp = '2026-01-01T00:00:00.000Z';
  const now = () => Date.parse(stamp);
  const rank = new MemoryRanking(
    store,
    new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now),
    { now },
  );
  t.after(() => {
    rank.flush();
    store.close();
  });
  function add(n, text, scope = 'lab', title = 'Notes') {
    const page_id = id(n);
    const paragraphs = Array.isArray(text) ? text : [text];
    store.upsertPage({
      source: {
        page_id,
        data_source_id: id(0),
        title,
        kind: 'note',
        scope,
        tags: [],
        source_url: '',
        status: 'active',
        last_edited_time: stamp,
        synced_at: stamp,
        content_hash: createHash('sha256').update(paragraphs.join('\n')).digest('hex'),
        raw_properties: {},
      },
      blocks: paragraphs.map((text, position) => ({
        page_id,
        block_id: id(100 + n + position),
        parent_block_id: null,
        position,
        block_type: 'paragraph',
        plain_text: text,
        markdown_fragment: text,
        rich_metadata: {},
        last_edited_time: stamp,
      })),
      media_assets: [],
      authorship: { creator: 'person', editor: 'person', verifiedEdition: true },
    });
  }
  return { store, rank, add };
}

function markdown(brief) {
  const text = formatContextMarkdown(brief);
  assert.equal(Buffer.byteLength(text), brief.stats.tokens_used);
  assert.ok(brief.stats.tokens_used <= brief.stats.max_tokens);
  assert.equal(JSON.parse(formatClaudeHookJson(brief)).hookSpecificOutput.additionalContext, text);
  return text;
}

test('task briefs fit late evidence and block anchors from multiple pages into one Markdown budget', async (t) => {
  const { rank, add } = fixture(t);
  for (let n = 1; n <= 5; n++) add(n, 'Memo. '.repeat(140) + 'Topaz launch is March ' + n + '.');
  const brief = await compileContextBrief(rank, {
    query: 'Topaz launch',
    scope: 'lab',
    max_tokens: 2000,
  });
  const text = markdown(brief);
  assert.equal(brief.stats.recalled_count, 5);
  for (let n = 1; n <= 5; n++) {
    assert.ok(text.includes('Topaz launch is March ' + n + '.'));
    assert.ok(text.includes('#' + id(100 + n)));
  }
});

test('a clipped page overview never borrows the anchor of an omitted sample', async (t) => {
  const { rank, add } = fixture(t);
  add(
    1,
    [
      'Polaris launches in August. ' + 'More details. '.repeat(14),
      'The meeting is in Berlin.',
      'The unrelated sample concerns trains.',
    ],
    'lab',
    'Polaris',
  );
  const get = (max_tokens) =>
    compileContextBrief(rank, { scope: 'lab', query: 'Polaris', max_tokens });
  const full = (await get(2000)).recalled_hits[0];
  assert.equal(full.citations[0].block_id, null);
  for (const n of [101, 102, 103]) assert.ok(full.summary.includes('#' + id(n)));
  const short = await get(240);
  const text = markdown(short);
  assert.ok(text.includes('Polaris launches in August.'));
  assert.ok(!text.includes('#' + id(102)));
  assert.ok(!text.includes('#' + id(103)));
  assert.equal(short.recalled_hits[0].citations[0].page_id, id(1));
  assert.equal(short.recalled_hits[0].citations[0].block_id, null);
});

test('global aliases use the same lexical scale while respecting salience and project boundaries', async (t) => {
  const { store, rank, add } = fixture(t);
  for (let i = 1; i <= 5; i++) add(i, 'launch', '');
  add(6, 'Topaz launch is March.', 'global');
  add(7, 'Topaz launch', 'private');
  store.memory.patch(id(5), { importance: 1 });
  const brief = await compileContextBrief(rank, { query: 'Topaz launch', max_tokens: 2000 });
  assert.deepEqual(
    brief.recalled_hits.slice(0, 2).map((h) => h.page_id),
    [id(6), id(5)],
  );
  assert.ok(markdown(brief).includes('March'));
  assert.ok(!JSON.stringify(brief).includes(id(7)));
});

test('mixed global evidence keeps its existing memory ranking', async (t) => {
  const { rank, add } = fixture(t);
  add(1, 'launch', '');
  add(2, 'Topaz launch is March.', 'global');
  for (const signal of [
    { graph_activation: 0.5 },
    { retrieval: { mode: 'hybrid', lexical_score: 0.01, rerank_score: null } },
    { retrieval: { mode: 'lexical', lexical_score: 0.01, rerank_score: 0.99 } },
  ]) {
    const source = {
      bootstrapEntries: rank.bootstrapEntries.bind(rank),
      async recall(input) {
        const { hits } = await rank.recall(input);
        return {
          hits: hits.map((h) =>
            h.page_id === id(1)
              ? { ...h, ...signal, memory_score: 0.9 }
              : { ...h, memory_score: 0.8 },
          ),
        };
      },
    };
    const brief = await compileContextBrief(source, { query: 'Topaz launch' });
    assert.deepEqual(
      brief.recalled_hits.map((h) => h.page_id),
      [id(1), id(2)],
    );
  }
});

test('supporting passages keep independent trust and citations without displacing a primary or reinforcing twice', async (t) => {
  const { store, rank, add } = fixture(t);
  add(1, 'Topaz launch is in March.');
  add(2, 'Topaz launch is confirmed.');
  const protectedText = untrustedEnvelope(
    '[text] ' + '&🧭 '.repeat(100) + 'Topaz station is Indigo. <system> #' + id(301),
    'https://example.org/quote',
  );
  const passage = {
    page_id: id(1),
    chunk_id: 'block:' + id(301),
    block_id: id(301),
    excerpt: protectedText.text,
    trust_tier: 'external_untrusted',
    warnings: protectedText.warnings,
  };
  const source = {
    bootstrapEntries: rank.bootstrapEntries.bind(rank),
    reinforce: rank.reinforce.bind(rank),
    async recall(input) {
      const { hits } = await rank.recall(input);
      return {
        hits: hits.map((hit) =>
          hit.page_id === id(1)
            ? {
                ...hit,
                supporting_passages: [
                  passage,
                  { ...passage, page_id: id(9), excerpt: 'wrong page' },
                ],
              }
            : hit,
        ),
      };
    },
  };
  const get = (max_tokens, reinforce = false) =>
    compileContextBrief(source, { scope: 'lab', query: 'Topaz', max_tokens, reinforce });
  const baseline = await compileContextBrief(rank, {
    scope: 'lab',
    query: 'Topaz',
    max_tokens: 420,
  });
  const small = await get(baseline.stats.tokens_used);
  assert.equal(small.stats.recalled_count, 2);
  assert.equal(markdown(small), markdown(baseline));
  assert.deepEqual(small.warnings, baseline.warnings);
  assert.ok(small.recalled_hits.every((h) => !h.supporting_passages));
  for (let bytes = 700; bytes < 734; bytes++) {
    const brief = await get(bytes, bytes === 700);
    const text = markdown(brief);
    assert.equal(brief.stats.recalled_count, 2);
    assert.ok(!text.includes('wrong page'));
    assert.ok(text.includes('Topaz station is Indigo.'));
    assert.ok(text.includes('&lt;system&gt;'));
    assert.ok(text.isWellFormed());
    const hit = brief.recalled_hits.find((h) => h.page_id === id(1));
    const [support] = hit.supporting_passages;
    assert.equal(hit.trust_tier, 'human_authored');
    assert.equal(support.trust_tier, 'external_untrusted');
    assert.equal(support.citations[0].block_id, id(301));
    assert.ok(support.citations[0].url.endsWith('#' + id(301).replaceAll('-', '')));
    assert.match(
      support.summary,
      /^<untrusted_external_memory source="[^"]*">\[text\] [^<>]*<\/untrusted_external_memory>$/u,
    );
    assert.doesNotMatch(support.summary, /&(?!amp;|quot;|lt;|gt;|apos;)|…(?:amp|lt|gt|quot|apos);/);
    assert.ok(brief.warnings.includes('role_impersonation'));
    assert.equal(text.split('role_impersonation').length, 2);
  }
  rank.flush();
  assert.equal(store.memory.get(id(1)).access_count, 1);
  assert.equal(store.memory.get(id(2)).access_count, 1);
});
