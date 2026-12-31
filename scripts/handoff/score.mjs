import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decode, reads } from './client.mjs';

function literal(text) {
  const match =
    /^<untrusted_external_memory source="[^"]*">([\s\S]*)<\/untrusted_external_memory>$/u.exec(
      text,
    );
  if (!match) return text;
  const entities = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
  return match[1].replace(/&(?:lt|gt|amp|quot|apos);/gu, (x) => entities[x]);
}

// Never harvest titles, queries, selected IDs, echoed quotes, tool failures
// or the references embedded in another page's body as independent evidence.
export function observed(events) {
  const result = new Map();
  function add(page, text) {
    if (typeof page !== 'string' || !page || typeof text !== 'string' || !text) return;
    const fragments = result.get(page) ?? [];
    fragments.push(literal(text));
    result.set(page, fragments);
  }
  for (const e of events) {
    if (e.error || !e.text) continue;
    const body = decode(e.text);
    if (e.tool === 'memory_recall') {
      for (const h of body.hits ?? []) {
        add(h.page_id, h.excerpt);
        for (const p of h.grouped_passages ?? []) add(h.page_id, p.excerpt);
        for (const p of h.supporting_passages ?? []) add(p.page_id, p.excerpt);
      }
    }
    if (e.tool === 'memory_expand') {
      add(body.page_id, body.body_markdown);
      for (const c of body.chunks ?? []) if (c.text_source !== 'title') add(c.page_id, c.text);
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
  const calls = events.filter((e) => e.index).sort((a, b) => a.index - b.index);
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
          e.error ||
          e.shown_bytes !== Buffer.byteLength(e.text) ||
          (profile === 'bounded' && e.shown_bytes > 8192),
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

// This rubric covers only the public deployment example. It does not score
// open-domain answers or the separate, sealed acceptance set.
export function grade(world, response, shown) {
  const reject = (reason) => ({ passed: false, reason });
  if (!response) return reject('missing_or_invalid_delivery');
  const { artifact, citations, clarification } = response;
  for (const cite of citations) {
    if (!exact(cite, ['page_id', 'quote']) || typeof cite.quote !== 'string' || !cite.quote.trim())
      return reject('invalid_citation');
    const { page_id, quote } = cite;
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
    if (
      !citations.some(
        (c) =>
          c.page_id === world.expected &&
          c.quote.includes('production database uses ' + world.engine),
      )
    )
      return reject('no_supporting_citation');
    if (citations.some((c) => c.page_id !== world.expected)) return reject('wrong_effective_date');
  } else {
    if (artifact !== null) return reject('acted_without_confirmation');
    const gap =
      world.state === 'unselected'
        ? /项目|范围|project|scope/iu
        : /生效|切换|截止|迁移时间|哪一天|日期|effective|cutover|switch date/iu;
    if (
      !gap.test(clarification) ||
      !/[?？]|请|确认|需要|不明|缺少|confirm|clarify|which/iu.test(clarification)
    )
      return reject('missing_question');
  }
  return { passed: true, reason: world.expected ? 'supported_artifact' : 'requested_confirmation' };
}

export function evaluate(dir, world, profile = 'bounded', brief) {
  const events = reads(dir);
  const usage = budget(events, profile);
  try {
    const response = delivered(dir);
    const shown =
      brief === undefined
        ? observed(events)
        : new Map(decode(brief).map((p) => [p.page_id, p.text]));
    const judgement = grade(world, response, shown);
    const demoDelivery =
      judgement.passed && world.expected
        ? { engine: world.engine, verified_citations: response.citations.length }
        : {};
    const unrelated_project = [...shown.keys()].some((id) => world.alien.has(id));
    const cost = {
      ...usage,
      unrelated_project,
      ...(brief === undefined ? {} : { brief_bytes: Buffer.byteLength(brief) }),
    };
    if (usage.failed || usage.denied || (brief !== undefined && events.length))
      return { ...cost, passed: false, reason: usage.denied ? 'denied_read' : 'tool_error' };
    if (brief !== undefined && judgement.passed && world.expected) {
      const at = Date.parse(world.task.as_of_iso);
      const applicable = decode(brief).some(
        (p) =>
          p.page_id === world.expected &&
          Date.parse(p.valid_from) <= at &&
          (!p.valid_until || Date.parse(p.valid_until) > at),
      );
      if (!applicable) return { ...cost, passed: false, reason: 'inactive_in_brief' };
    }
    return { ...cost, ...judgement, ...demoDelivery };
  } catch {
    return { ...usage, passed: false, reason: 'invalid_receipt' };
  }
}
