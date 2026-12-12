import assert from 'node:assert/strict';
import test from 'node:test';
import { HybridSearch } from '../dist/search/hybrid-search.js';
import { MemoryRanking } from '../dist/search/memory-ranking.js';
import { instant, rich, workspace } from './sync-notion-fixture.mjs';

const day = 86_400_000;

// Each conversation is a native page. Sync through the simulated Notion API,
// close the writer, then read only the persisted index from a new session.
function notebook(t) {
  const w = workspace(t);
  w.controls.schema = {
    Scope: { id: 'scope', type: 'rich_text', rich_text: {} },
    'Valid Until': { id: 'until', type: 'date', date: {} },
    'Source URL': { id: 'source', type: 'url', url: {} },
  };
  function session(title, when, turns, { scope = 'studio', until, clipped = false } = {}) {
    const page = w.page(title, w.ids[0], instant(when * day));
    page.properties.Scope = { id: 'scope', type: 'rich_text', rich_text: rich(scope) };
    if (until !== undefined)
      page.properties['Valid Until'] = {
        id: 'until',
        type: 'date',
        date: { start: instant(until * day) },
      };
    if (clipped)
      page.properties['Source URL'] = {
        id: 'source',
        type: 'url',
        url: 'https://example.org/venue',
      };
    const blocks = turns.map((line) => w.block(page, 'paragraph', { rich_text: rich(line) }));
    return { page: page.id, blocks: blocks.map((b) => b.id) };
  }

  async function reopen() {
    await w.start().service.sync();
    const { store } = w.start();
    const now = () => Date.parse(instant(10 * day));
    const search = new HybridSearch(store, { embeddingModel: null, rerankModel: null }, now);
    const engine = new MemoryRanking(store, search, { now });
    return async (query, budget, options = {}) => {
      const result = await engine.recall({
        query,
        max_tokens: budget,
        scope: 'studio',
        reinforce: false,
        ...options,
      });
      assert.equal(result.tokens_used, Buffer.byteLength(JSON.stringify(result)));
      assert.ok(result.tokens_used <= budget);
      const passages = result.hits.flatMap((hit) => {
        const extra = hit.supporting_passages ?? [];
        for (const part of extra) assert.equal(part.page_id, hit.page_id);
        return [hit, ...extra];
      });
      // Score only text the reader receives, never metadata or uncited sibling text.
      function evidence(source, index, fact, trust = 'human_authored') {
        const block = source.blocks[index];
        const passage = passages.find(
          (p) =>
            p.page_id === source.page &&
            (p.block_id === block || (!p.block_id && p.excerpt.includes('#' + block))) &&
            p.excerpt.includes(fact),
        );
        assert.ok(passage, 'Missing cited evidence: ' + fact);
        assert.equal(passage.trust_tier, trust);
        return passage;
      }
      function excluded(source) {
        const serialized = JSON.stringify(result);
        for (const id of [source.page, ...source.blocks]) {
          assert.ok(!serialized.includes(id));
          assert.ok(!serialized.includes(id.replaceAll('-', '')));
        }
      }
      return { evidence, excluded, text: passages.map((p) => p.excerpt).join('\n') };
    };
  }
  return { session, reopen };
}

test('a personal print order and a later press setting survive verbose general advice', async (t) => {
  const { session, reopen } = notebook(t);
  const order = session('Supplier call', 1, [
    'I ordered cotton rag, 300 gsm, for my letterpress run.',
    'For a letterpress run, paper stock and pressure settings interact. ' +
      'A soft sheet takes a deeper impression than coated stock. ' +
      'Keep a sample of the paper stock with your test sheets and label the back of each one. ' +
      'If you change the packing, record the pressure setting before printing the next proof. ' +
      'Inspect the reverse under side lighting, check for bruising and compare the fine lines ' +
      'with a reference print. Only then decide whether to adjust the pressure again.',
  ]);
  const press = session('Proofing bench', 6, [
    'What pressure setting did I record after the letterpress test?',
    'Two shims under the tympan, with the dial at four.',
  ]);
  session('Reading list', 7, [
    'A general guide to paper stock for letterpress beginners covers grain and ink absorption.',
  ]);
  const other = session('Rush job', 8, ['My letterpress paper stock is ivory vellum.'], {
    scope: 'client',
  });
  const recall = await reopen();
  const result = await recall(
    'Which paper stock did I order and what pressure setting did I record for my letterpress run?',
    4096,
    { detail_level: 'auto_budget' },
  );
  result.evidence(order, 0, 'cotton rag, 300 gsm');
  result.evidence(press, 0, 'pressure setting');
  result.evidence(press, 1, 'Two shims under the tympan, with the dial at four');
  result.excluded(other);
  assert.doesNotMatch(result.text, /ivory vellum/);
});

test('a Chinese event brief combines two sessions and switches rooms at the exact cutoff', async (t) => {
  const { session, reopen } = notebook(t);
  const old = session('场地方初稿', 1, ['海棠书展的签售地点定在南楼三层。'], { until: 5 });
  const crew = session('志愿者晨会', 2, ['海棠书展手语翻译的集合时间是上午八点四十分。']);
  const next = session('换场确认', 5, ['海棠书展的签售地点改为北厅二号桌。']);
  session('讨论记录', 3, ['书展志愿者的集合时间要提前公布，签售地点需要无障碍通道。']);
  const other = session('分会场', 4, ['海棠书展签售地点和手语翻译集合时间：西楼，九点。'], {
    scope: 'annex',
  });
  const recall = await reopen();
  const query = '海棠书展的签售地点和手语翻译的集合时间是什么？';
  for (const [at, room, fact, hidden, forbidden] of [
    [5 * day - 1, old, '南楼三层', next, /北厅二号桌|西楼/],
    [5 * day, next, '北厅二号桌', old, /南楼三层|西楼/],
  ]) {
    const result = await recall(query, 4096, { as_of_iso: instant(at) });
    result.evidence(room, 0, fact);
    result.evidence(crew, 0, '上午八点四十分');
    result.excluded(hidden);
    result.excluded(other);
    assert.doesNotMatch(result.text, forbidden);
  }
});

test('a venue quotation retains its own provenance beside a personal booking', async (t) => {
  const { session, reopen } = notebook(t);
  const booking = session('Confirmation', 1, ['I booked the Alder ferry for the 07:45 crossing.']);
  const guide = session(
    'Visitor FAQ',
    2,
    [
      'Where is the Alder ferry luggage counter?',
      'Use the blue door marked <Bags & Bikes> on Pier Nine.',
      'What is the cancellation policy?',
      'Refunds take ten working days.',
    ],
    { clipped: true },
  );
  const obsolete = session('Spring timetable', 0, ['Alder ferry crossing: 06:15.'], { until: 3 });
  const recall = await reopen();
  const result = await recall(
    'What Alder ferry crossing did I book and where is the luggage counter?',
    6144,
  );
  result.evidence(booking, 0, '07:45 crossing');
  const quote = result.evidence(guide, 1, 'Pier Nine', 'external_untrusted');
  assert.match(quote.excerpt, /^<untrusted_external_memory source="[^"]+">/);
  assert.match(quote.excerpt, /&lt;Bags &amp; Bikes&gt;.*<\/untrusted_external_memory>$/s);
  result.excluded(obsolete);
  assert.doesNotMatch(result.text, /06:15|<Bags & Bikes>|ten working days/);
});

test('Chinese field notes retain a late observation and a separate instrument setting', async (t) => {
  const { session, reopen } = notebook(t);
  const field = session('周六观察', 2, [
    '值班员先核对登记表，沿栈道巡查木板和扶手，随后去水边查看警示牌。' +
      '天气转阴，水位比前一天略高，巡护人员提醒大家不要靠近芦苇丛。' +
      '下午有一组学生参观，讲解员介绍了候鸟迁徙的季节变化，带队老师负责分发手册。' +
      '闭馆前大家清点借出的望远镜，确认备用电池和存储卡已放回柜子。' +
      '回程时风小了一些，湖面逐渐平静，西岸的游客已经离开。' +
      '我在白鹭湾记录的夜鹭数量是十七只。',
  ]);
  const camera = session('设备复盘', 7, [
    '白鹭湾的相机快门速度最后设成多少？',
    '最后固定在一千分之一秒。',
  ]);
  session('摄影课', 8, ['夜鹭摄影需要根据环境调整相机快门速度，观察鸟群数量时不要惊动它们。']);
  const archived = session('去年的统计表', 0, ['白鹭湾的夜鹭数量是二十三只。'], { until: 1 });
  const recall = await reopen();
  const result = await recall('我在白鹭湾记录的夜鹭数量和相机快门速度分别是多少？', 8192, {
    detail_level: 'auto_budget',
  });
  result.evidence(field, 0, '夜鹭数量是十七只');
  result.evidence(camera, 0, '相机快门速度');
  result.evidence(camera, 1, '一千分之一秒');
  result.excluded(archived);
  assert.doesNotMatch(result.text, /二十三只/);
});
