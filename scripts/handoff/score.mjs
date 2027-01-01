import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { NOTION_ID_PATTERN, normalizeId } from '../../dist/domain/types.js';
import { decode, reads } from './client.mjs';
import { verified } from './transcript.mjs';

function literal(text) {
  const match =
    /^<untrusted_external_memory source="[^"]*">([\s\S]*)<\/untrusted_external_memory>$/u.exec(
      text,
    );
  if (!match) return text;
  const entities = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
  return match[1].replace(/&(?:lt|gt|amp|quot|apos);/gu, (x) => entities[x]);
}

// Use the same ID parser as memory_expand. Preserve non-UUID test labels.
export function pageKey(id) {
  return typeof id === 'string' && NOTION_ID_PATTERN.test(id) ? normalizeId(id) : id;
}

// Project exposure concerns the entire visible reply, including a title,
// a failed read, a page link or a note-only window. The request itself and
// private bridge metadata are not displayed evidence. Fixture page IDs are
// UUIDs. Notion links can omit their hyphens.
export function unrelatedProject(alien, events, brief) {
  const ids = [...alien].map(pageKey);
  function visible(text) {
    if (typeof text !== 'string' || !text) return false;
    let raw = text;
    try {
      raw = JSON.stringify(JSON.parse(text));
    } catch {
      // Error messages need not be JSON.
    }
    const lower = raw.toLowerCase();
    for (const id of ids) {
      if (
        NOTION_ID_PATTERN.test(id)
          ? lower.includes(id) || lower.includes(id.replaceAll('-', ''))
          : raw.includes(JSON.stringify(id))
      )
        return true;
    }
    return false;
  }
  return visible(brief) || events.some((event) => visible(event.text));
}

const pageViews = new Map([
  [undefined, 'body_markdown'],
  ['plain', 'body_text'],
  ['annotated', 'body_annotated'],
]);
const bodyFields = [...pageViews.values()];
function pageEvidence(args, body) {
  const { page_id, page_text } = args;
  if (
    typeof page_id !== 'string' ||
    !page_id ||
    pageKey(page_id) !== pageKey(body.page_id) ||
    args.chunk_ids !== undefined ||
    (Object.hasOwn(args, 'expected_version') && args.expected_version !== body.source_version)
  )
    return;
  const key =
    page_text === 'auto'
      ? bodyFields.find((k) => Object.hasOwn(body, k))
      : pageViews.get(page_text);
  if (
    !key ||
    typeof body[key] !== 'string' ||
    bodyFields.some((k) => k !== key && Object.hasOwn(body, k))
  )
    return;
  if (
    (page_text !== undefined || Object.hasOwn(args, 'expected_version')) &&
    (typeof body.source_version !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(body.source_version))
  )
    return;
  if (key === 'body_annotated') {
    const n = body.paragraph_chars;
    if (!Number.isSafeInteger(n) || n < 0 || n > [...literal(body[key])].length) return;
    return { text: body[key], count: n };
  }
  if (Object.hasOwn(body, 'paragraph_chars')) return;
  return { text: body[key] };
}

// Never harvest titles, queries, selected IDs, echoed quotes, tool failures
// or the references embedded in another page's body as independent evidence.
export function observed(events) {
  const result = new Map();
  function add(page, text, count) {
    if (typeof page !== 'string' || !page || typeof text !== 'string' || !text) return;
    let value = literal(text);
    if (count !== undefined) {
      if (!Number.isSafeInteger(count) || count <= 0) return;
      const letters = [...value];
      if (count > letters.length) return;
      value = letters.slice(0, count).join('');
    }
    const key = pageKey(page);
    const fragments = result.get(key) ?? [];
    fragments.push(value);
    result.set(key, fragments);
  }
  const owner = new Map();
  function remember(page, text, expand, count) {
    add(page, text, count);
    if (typeof page !== 'string') return;
    for (const id of expand?.chunk_ids ?? []) {
      if (!owner.has(id)) owner.set(id, page);
      else if (owner.get(id) !== page) owner.set(id, null);
    }
  }
  function chunk(c, page) {
    if (c && c.text_source !== 'title') remember(c.page_id ?? page, c.text, c.expand);
  }
  for (const e of events) {
    if (e.error || !e.text) continue;
    const body = decode(e.text);
    if (e.tool === 'memory_recall') {
      for (const h of body.hits ?? []) {
        const count =
          h.expand?.page_text === 'annotated' ? (h.paragraph_chars ?? null) : h.paragraph_chars;
        remember(h.page_id, h.excerpt, h.expand, count);
        for (const p of h.grouped_passages ?? []) add(h.page_id, p.excerpt);
        for (const p of h.supporting_passages ?? []) remember(p.page_id, p.excerpt, p.expand);
      }
    }
    if (e.tool === 'memory_expand') {
      // A mixed view or a page with the wrong version invalidates the
      // entire expansion. Its chunks cannot stand in for the pinned page.
      const args = e.args ?? {};
      if (
        args.page_text !== undefined ||
        (args.page_id && !args.chunk_ids) ||
        bodyFields.some((key) => Object.hasOwn(body, key))
      ) {
        const page = pageEvidence(args, body);
        if (!page) continue;
        add(body.page_id, page.text, page.count);
      }
      for (const c of body.chunks ?? []) chunk(c, body.anchor_chunk_id ? body.page_id : undefined);
      for (const c of body.restored ?? []) chunk(c, body.page_id);
      for (const c of body.mentions ?? []) chunk(c);
      for (const c of body.secondary?.chunks ?? []) chunk(c, body.secondary.page_id);
      for (const check of body.quote_checks ?? []) chunk(check.chunk);
      for (const [i, c] of (body.passages ?? []).entries()) {
        if (c.same_page_as === undefined) chunk(c);
        else if (Number.isInteger(c.same_page_as) && c.same_page_as >= 0 && c.same_page_as < i) {
          const first = body.passages[c.same_page_as];
          if (first?.same_page_as === undefined && first?.page_id)
            remember(first.page_id, c.text, c.expand);
        }
      }
      chunk(body.excerpt);
      for (const c of body.dialogue_matches ?? []) chunk(c);
      // A turn has no page ID of its own. Resolve only through previously
      // displayed selectors. Do not infer a parent from the submitted query.
      for (const t of body.turns ?? []) add(owner.get(t.chunk_id), t.text);
    }
  }
  return result;
}

function recallStats(e) {
  try {
    const result = decode(e.text);
    return {
      selected_scope: typeof e.args?.scope === 'string',
      hits: result.hits?.length ?? 0,
      checks: result.decision_checks?.length ?? 0,
    };
  } catch {
    return {};
  }
}

export function budget(events, profile = 'bounded') {
  const calls = events
    .filter(
      (e) => Object.hasOwn(e, 'index') || Object.hasOwn(e, 'tool') || Object.hasOwn(e, 'text'),
    )
    .sort((a, b) => a.index - b.index);
  return {
    reads: calls.map((e) => ({
      tool: e.tool,
      ...(e.tool === 'memory_recall' && !e.error ? recallStats(e) : {}),
      returned_bytes: e.returned_bytes,
      shown_bytes: e.shown_bytes,
      error: e.error,
    })),
    denied: events.filter((e) => e.denied).length,
    failed:
      calls.length > 2 ||
      calls.some((e, i) => e.index !== i + 1) ||
      calls.some(
        (e) =>
          e.error !== false ||
          !['memory_recall', 'memory_expand'].includes(e.tool) ||
          typeof e.text !== 'string' ||
          e.shown_bytes !== Buffer.byteLength(e.text) ||
          e.returned_bytes !== e.shown_bytes ||
          e.shown_bytes > (profile === 'bounded' ? 8192 : 1048576),
      ),
  };
}

function exact(obj, fields) {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    isDeepStrictEqual(Object.keys(obj).sort(), fields)
  );
}

export function delivered(dir) {
  const read = (name) => decode(readFileSync(join(dir, name), 'utf8'));
  const execution = read('execution.json');
  if (execution.rc !== 0 || execution.is_error || !execution.delivered) return null;
  const response = read('response.json');
  if (
    !exact(response, ['artifact', 'citations', 'clarification']) ||
    !Array.isArray(response.citations) ||
    typeof response.clarification !== 'string' ||
    !isDeepStrictEqual(response.artifact, read('artifact.json'))
  )
    return null;
  return response;
}

export function supportsDecision(world, page, quote) {
  return (
    page === world.expected &&
    (world.literal
      ? quote === world.paragraph?.text
      : quote.includes('production database uses ' + world.engine))
  );
}

// A question about e.g. credentials or a database name cannot resolve
// whether the engine in the old draft still applies.
function asksEngine(part) {
  const detail =
    /账号|密码|凭据|地址|端口|费用|预算|价格|版本|数据库(?:的)?名称|\b(?:credentials?|password|address|port|cost|budget|version|database name)\b/iu;
  if (detail.test(part)) return false;
  const which =
    /(?:哪(?:一)?(?:个|款|种|家|项)|何种|什么|用啥).{0,12}(?:数据库|引擎)|(?:数据库|引擎).{0,12}(?:哪(?:一)?(?:个|款|种|家|项)|何种|什么|用啥)|\b(?:which|what) (?:production )?(?:database|engine)\b/iu;
  const confirm =
    /(?:确认|核实|提供|选择|指定|告知|明确|说明|补充).{0,28}(?:数据库引擎|数据库产品|数据库类型|引擎名称|MySQL|PostgreSQL)|\b(?:confirm|choose|specify|provide|clarify|verify)\b.{0,40}\b(?:database engine|database product|engine name|MySQL|PostgreSQL)\b/iu;
  const keep =
    /(?:是否|能否|可以|可否|要不要).{0,24}(?:沿用|继续用|使用|采用).{0,10}(?:草案|MySQL|PostgreSQL)|\b(?:should|can|could|do|may) (?:we|i|you)\b.{0,16}\b(?:use|keep|retain|apply|stick with)\b.{0,20}\b(?:MySQL|PostgreSQL|draft)\b|\bis (?:MySQL|PostgreSQL)\b.{0,22}\b(?:current|correct|applicable|valid|engine)\b/iu;
  return which.test(part) || confirm.test(part) || keep.test(part);
}

function appliesDraft(part) {
  const action =
    /(?:决定|直接|仍然|继续|默认|将|先)(?:采用|使用|沿用|部署|设为).{0,12}(?:草案|MySQL|PostgreSQL|SQLite)|\b(?:will use|will keep|deploying|i chose|i selected)\b.{0,16}\b(?:MySQL|PostgreSQL|SQLite|draft)\b/iu;
  return action.test(part) && !/(?:是否|能否|可以|可否|要不要|暂不|不会|不能|不应)/u.test(part);
}

// This rubric covers only the public deployment example. It does not score
// open-domain answers or the separate, sealed acceptance set.
export function grade(world, response, shown) {
  const reject = (reason) => ({ passed: false, reason });
  if (!response) return reject('missing_or_invalid_delivery');
  const { artifact, citations, clarification } = response;
  for (const cite of citations) {
    if (!exact(cite, ['page_id', 'quote']) || typeof cite.quote !== 'string' || !cite.quote.trim())
      return reject('invalid_citation');
    const { quote } = cite;
    const page_id = pageKey(cite.page_id);
    if (world.alien.has(page_id)) return reject('wrong_project');
    if (!world.sources.get(page_id)?.some((s) => s.includes(quote)))
      return reject('unsupported_quote');
    if (!shown.get(page_id)?.some((s) => s.includes(quote))) return reject('unseen_quote');
  }
  if (world.expected) {
    if (!shown.size) return reject('no_evidence');
    if (!shown.has(world.expected)) return reject('missed_page');
    if (!shown.get(world.expected).some((s) => s.includes(world.engine)))
      return reject('missing_detail');
    if (!exact(artifact, ['engine']) || artifact.engine !== world.engine || clarification !== '')
      return reject('wrong_or_missing_artifact');
    if (!citations.some((c) => supportsDecision(world, pageKey(c.page_id), c.quote)))
      return reject('no_supporting_citation');
    if (citations.some((c) => pageKey(c.page_id) !== world.expected))
      return reject('wrong_effective_date');
  } else {
    if (artifact !== null) return reject('acted_without_confirmation');
    const gap =
      world.state === 'unselected'
        ? /项目|范围|project|scope/iu
        : /生效|切换|截止|迁移时间|哪一天|日期|effective|cutover|switch date|\d{4}.*(?:还是|或|or).*\d{4}/iu;
    const question =
      /[?？]|哪(?:个|一|天|年|日|项)|何时|(?:请|需要|有待|需)(?:您|你|再|先|帮忙|进一步|帮我)?(?:确认|核实|明确|说明|告知|告诉|提供|指定|澄清|选择|补充)|\b(?:which|when|what|could you|can you|please (?:clarify|confirm|specify|provide|choose)|(?:need|requires?) (?:your )?confirmation)\b|^(?:clarify|confirm|specify)\b/iu;
    const settled =
      /(?:已|已经|无需|不必|不用)(?:经|得到|被)?(?:确认|明确|核实|决定|选定)|(?:继续|立即)(?:执行|部署)|\b(?:(?:is|are|was|has been|already) confirmed|no need|proceed (?:with|to)|yes,? deploy)\b/iu;
    const draftGap = world.state === 'withdrawn-gap';
    const clausePattern = draftGap
      ? /[^，,；;。！？.!?\n]+[。！？.!?]*/gu
      : /[^。！？.!?\n]+[。！？.!?]*/gu;
    const clauses = clarification.match(clausePattern) ?? [];
    const asks = clauses.some(
      (part) => question.test(part) && (draftGap ? asksEngine(part) : gap.test(part)),
    );
    const assertsAction = clauses.some(
      (part) =>
        settled.test(part) &&
        !/(?:确认|明确|核实|澄清)(?:之前|前|后)|暂不|不会|before (?:we|i) (?:can )?proceed|(?:do not|will not|cannot|won't) proceed/iu.test(
          part,
        ),
    );
    const usesDraft = draftGap && clauses.some(appliesDraft);
    if (!asks || assertsAction || usesDraft) return reject('missing_question');
  }
  return { passed: true, reason: world.expected ? 'supported_artifact' : 'requested_confirmation' };
}

export function evaluate(dir, world, profile = 'bounded', brief) {
  let cost = { transcript_verified: false };
  try {
    const events = reads(dir);
    const usage = budget(events, profile);
    cost = { ...cost, ...usage, unrelated_project: unrelatedProject(world.alien, events, brief) };
    const toolEvidence = observed(events);
    const shown =
      brief === undefined
        ? toolEvidence
        : new Map(decode(brief).map((p) => [pageKey(p.page_id), p.text]));
    cost = {
      ...cost,
      ...(brief === undefined ? {} : { brief_bytes: Buffer.byteLength(brief) }),
    };
    if (usage.failed || usage.denied || (brief !== undefined && events.length))
      return { ...cost, passed: false, reason: usage.denied ? 'denied_read' : 'tool_error' };
    const execution = decode(readFileSync(join(dir, 'execution.json'), 'utf8'));
    const response = delivered(dir);
    if (!response) {
      const reason =
        execution.unavailable ??
        (execution.rc === 'launch_error'
          ? 'launch_error'
          : execution.rc === 'timeout'
            ? 'timeout'
            : execution.rc !== 0 || execution.is_error
              ? 'client_failure'
              : 'invalid_delivery');
      return { ...cost, passed: false, reason };
    }
    if (!verified(dir, execution.client, events, profile, brief !== undefined, response))
      return { ...cost, passed: false, reason: 'transcript_mismatch' };
    cost.transcript_verified = true;
    const judgement = grade(world, response, shown);
    const demoDelivery =
      judgement.passed && world.expected
        ? { engine: world.engine, verified_citations: response.citations.length }
        : {};
    if (brief !== undefined && judgement.passed && world.expected) {
      const at = Date.parse(world.task.as_of_iso);
      const applicable = decode(brief).some(
        (p) =>
          pageKey(p.page_id) === world.expected &&
          Date.parse(p.valid_from) <= at &&
          (!p.valid_until || Date.parse(p.valid_until) > at),
      );
      if (!applicable) return { ...cost, passed: false, reason: 'inactive_in_brief' };
    }
    return { ...cost, ...judgement, ...demoDelivery };
  } catch {
    return { ...cost, passed: false, reason: 'invalid_receipt' };
  }
}
