import { z } from 'zod';
import { canonicalHash, normalizeId, NOTION_ID_PATTERN } from '../domain/types.js';
import { aliasCue } from '../search/alias-cues.js';
import { subjectTerms, withoutLabel } from '../search/context-terms.js';
import { questionTopics } from '../search/mention-rank.js';
import { paragraphMatcher, paragraphPattern } from '../search/paragraph-match.js';
import { untrustedEnvelope } from '../security/memory-trust.js';
import { nativeId, pinnedBlocks } from './pinned-selector.js';
import { aroundRequest, compatibleWindows, type AroundRequest } from './read-around.js';
import { linkRequest, type LinkRequest } from './read-links.js';
import { conversation } from './transcript-turns.js';

const preview = z.object({
  detail_level: z.enum(['l0', 'l1', 'l2']),
  excerpt: z.string().min(1),
  warnings: z.array(z.string()).optional(),
  has_more: z.boolean().optional(),
  asset_id: z.string().nullish(),
  block_id: z.string().optional(),
  trust_tier: z.string().optional(),
});
const section = preview.extend({
  page_id: z.string().optional(),
  expand: pinnedBlocks,
  grouped_passages: z.array(preview).max(15).optional(),
});
const views = z.object({ hits: z.array(z.unknown()) });
const supporting = z.object({ supporting_passages: z.array(z.unknown()) });
type View = z.infer<typeof preview>;
type Selector = z.infer<typeof pinnedBlocks>;
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// An envelope belongs to a single excerpt. Never treat its URL or an escaped
// inner tag as evidence. Group members may inherit the primary's trust tier.
export function visibleText(part: View) {
  let text = part.excerpt;
  const wrapped =
    /^<untrusted_external_memory source="[^"]+">([^<>]*)<\/untrusted_external_memory>$/u.exec(text);
  if (part.trust_tier === 'external_untrusted' && !wrapped) return;
  if (wrapped) {
    if (part.trust_tier && part.trust_tier !== 'external_untrusted') return;
    text = wrapped[1]!.replace(/&(amp|lt|gt|quot|apos);/gu, (_, name: string) => entities[name]!);
  }
  if (part.detail_level !== 'l2') {
    if (!text.startsWith('[text] ')) return;
    text = text.slice(7);
    if (part.detail_level === 'l1') text = text.replace(/\n#[0-9a-f-]{36}$/u, '');
  }
  return text;
}

function inspect(part: View) {
  if (part.asset_id || part.block_id || part.warnings?.length) return;
  const text = visibleText(part);
  if (!text?.trim() || untrustedEnvelope(text, '').warnings.length) return;
  if (part.detail_level === 'l2') return { text, clipped: !!part.has_more };
  // Cached summaries can end without an ellipsis. Allow for a trimmed space
  // at the boundary. A heading or a flattened line is not a reliable quote.
  const wide = Buffer.byteLength(text) > text.length * 1.6;
  const limit = part.detail_level === 'l0' ? (wide ? 24 : 88) : wide ? 158 : 620;
  // Width was measured before cropping. A narrow prefix can belong to
  // a mixed-language note cropped at the smaller of the two limits.
  const length = [...text].length;
  const shortLimit = part.detail_level === 'l0' ? 24 : 158;
  const clipped =
    !!part.has_more ||
    /^…|…$/u.test(text.trim()) ||
    /[\r\n]/u.test(text) ||
    length >= limit - 1 ||
    length === shortLimit ||
    length === shortLimit - 1;
  return { text, clipped };
}

function parts(main: z.infer<typeof section>) {
  const group = [main, ...(main.grouped_passages ?? [])];
  const ids = main.expand.chunk_ids;
  if (group.length !== ids.length || !ids.every((id) => nativeId.safeParse(id).success)) return;
  return group.map((part, i) => ({
    id: ids[i]!,
    level: part.detail_level,
    tier: part.trust_tier ?? main.trust_tier,
    full: part.detail_level === 'l2',
    overview:
      part.detail_level === 'l1' &&
      part.excerpt.endsWith(
        '\n#' +
          ids[i]!.slice(6) +
          (main.trust_tier === 'external_untrusted' ? '</untrusted_external_memory>' : ''),
      ),
    view: inspect({ ...part, trust_tier: main.trust_tier }),
  }));
}

function exclude(result: z.infer<typeof views>, selected: ReadonlySet<string>) {
  const ids = new Set<string>();
  for (const hit of result.hits) {
    const related = supporting.safeParse(hit);
    for (const item of [hit, ...(related.success ? related.data.supporting_passages : [])]) {
      const main = section.safeParse(item);
      if (!main.success) continue;
      for (const { id, view, full } of parts(main.data) ?? []) {
        if (full && view && !view.clipped && !selected.has(id)) ids.add(id);
        if (ids.size === 64) return [...ids];
      }
    }
  }
  return [...ids];
}

export function seenBlocks(result: unknown, expand: Selector) {
  const parsed = views.safeParse(result);
  return parsed.success ? exclude(parsed.data, new Set(expand.chunk_ids)) : [];
}

// Prefer shared identifiers, then named subjects. Avoid spending the
// neighboring-reply budget on a common transcript speaker label.
function sharedName(question: string, text: string) {
  const body = withoutLabel(text).normalize('NFKC');
  const query = question.normalize('NFKC');
  const codes = query.match(/[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*/gu) ?? [];
  for (const code of codes.sort((a, b) => b.length - a.length)) {
    if (
      code.length <= 64 &&
      /[A-Za-z]/u.test(code) &&
      /[0-9]/u.test(code) &&
      paragraphMatcher(code)(body)
    )
      return code;
  }
  const words = [...subjectTerms(query, new Set())].sort((a, b) => b.length - a.length);
  for (const term of words) {
    const match = paragraphPattern(term).exec(body)?.[0];
    if (match && (/^\p{Lu}/u.test(match) || /\p{Script=Han}/u.test(match))) return match;
  }
}

// Keep the established full-group choice. When it is unavailable, an
// overview can point to a pinned neighborhood, never supply a quoted name.
// Prefer question subjects missing from the lead and rare across previews.
function secondaryPage(
  question: string,
  hits: unknown[],
  lead: z.infer<typeof section>,
  skip: string[],
  shown: string[],
) {
  if (!lead.page_id) return;
  const candidates: { hit: z.infer<typeof section>; texts: string[] }[] = [];
  for (const hit of hits.slice(1)) {
    const next = section.safeParse(hit).data;
    if (!next?.page_id || next.page_id === lead.page_id || next.trust_tier !== lead.trust_tier)
      continue;
    const group = parts(next);
    if (!group || (group.length === 1 && group[0]!.full)) continue;
    const texts: string[] = [];
    for (const { id, full, overview, view } of group) {
      if (!view || view.clipped || !(full ? skip.includes(id) : overview)) break;
      texts.push(view.text);
    }
    if (texts.length !== group.length || !compatibleWindows(lead.expand, next.expand)) continue;
    if (group.every((p) => p.full)) return next;
    candidates.push({ hit: next, texts });
  }
  if (!candidates.length) return;
  const body = (s: string) => withoutLabel(s.normalize('NFKC'));
  const primary = shown.map(body);
  const pages = candidates.map((c) => c.texts.map(body));
  const scores = pages.map(() => 0);
  for (const word of questionTopics(question)) {
    const pattern = paragraphPattern(word);
    if (primary.some((t) => pattern.test(t))) continue;
    const counts = pages.map((texts) => texts.filter((t) => pattern.test(t)).length);
    const frequency = counts.reduce((a, b) => a + b, 0);
    if (!frequency) continue;
    const weight = Math.min(8, [...word].length) / frequency;
    for (const [i, count] of counts.entries()) if (count) scores[i] = scores[i]! + weight;
  }
  const best = Math.max(...scores);
  if (best > 0) return candidates[scores.indexOf(best)]!.hit;
}

// Only the prompt's ordinary, visible first response may influence this
// single optional request. The expansion layer independently rechecks it.
export function planSupplement(question: string, result: unknown) {
  const parsed = views.safeParse(result);
  if (!parsed.success) return;
  const lead = section.safeParse(parsed.data.hits[0]).data;
  if (!lead || lead.expand.as_of_iso || lead.expand.include_history) return;
  const group = parts(lead);
  const first = group?.[0];
  if (!first?.view || !group || group.some((p) => !p.view)) return;
  const { expand } = lead;
  const skip = exclude(parsed.data, new Set(expand.chunk_ids));
  const secondary = secondaryPage(
    question,
    parsed.data.hits,
    lead,
    skip,
    group.map((p) => p.view!.text),
  );
  const restore = group.filter((p) => p.view?.clipped).map((p) => p.id);
  const sources = group.flatMap(({ id, full, view }) => {
    if (!view || !full || view.clipped) return [];
    const { text } = view;
    // The original and rendered form of a formatted note can differ.
    if (text.length > 1024 || /^…|…$/u.test(text.trim()) || /[\r\n\\`*_\[\]<>~$]/u.test(text))
      return [];
    return [{ id, text }];
  });
  const primary = sources.find((p) => p.id === first.id);
  const shared = primary && sharedName(question, primary.text);
  const alias = shared && /\d/u.test(shared) ? undefined : aliasCue(question, sources, first.id);
  const trace = alias
    ? {
        find: alias.find,
        context_query: question,
        anchor_quote: alias.anchor_quote,
        ...(alias.id !== first.id ? { from_chunk_id: alias.id } : {}),
      }
    : shared && primary
      ? { find: shared, context_query: question, anchor_quote: primary.text }
      : undefined;
  const choice = aroundRequest.safeParse({
    read_around: {
      expand,
      ...(secondary ? { secondary: secondary.expand } : {}),
      anchor_chunk_id: first.id,
      direction: 'both',
      max_bytes: 3072,
      ...(skip.length ? { skip_chunk_ids: skip } : {}),
      ...(restore.length ? { restore_chunk_ids: restore } : {}),
      ...(trace ? { trace } : {}),
    },
  });
  if (choice.success)
    return { request: choice.data, page: lead.page_id, secondaryPage: secondary?.page_id };
}

// Page IDs belong to the observed response, never to the expansion request.
export function planRead(question: string, result: unknown): AroundRequest | undefined {
  return planSupplement(question, result)?.request;
}

export function validDialogueBytes(value: number) {
  return Number.isSafeInteger(value) && value >= 3072 && value <= 8192;
}

// Anchor on the first hit. Keep each subsequent page's selector intact so
// that the expansion can validate every edition and the order of its blocks.
export function planLinkedSupplement(
  question: string,
  result: unknown,
  allowTurns = false,
  allowOverviews = false,
  dialogueBytes = 3072,
  searchDialogues = false,
) {
  if (!validDialogueBytes(dialogueBytes))
    throw new RangeError('Expected an integer dialogue budget between 3072 and 8192 bytes');
  const parsed = views.safeParse(result);
  if (!parsed.success) return;
  const lead = section.safeParse(parsed.data.hits[0]).data;
  if (!lead?.page_id || !lead.trust_tier || lead.expand.as_of_iso || lead.expand.include_history)
    return;
  const sources: Selector[] = [];
  const selected = new Set<string>();
  const pages = new Set<string>();
  const restore: string[] = [];
  const overviews: { chunk_id: string; digest: string }[] = [];
  const overviewPages = new Map<string, string>();
  const turnPages = new Map<string, string>();
  const turnPreviews: typeof overviews = [];
  let dialogue = false;
  let hasSingleOverview = false;
  for (const [index, hit] of parsed.data.hits.entries()) {
    if (sources.length === 10 || selected.size === 48) break;
    const item = index ? section.safeParse(hit).data : lead;
    if (!item?.page_id || item.trust_tier !== lead.trust_tier || pages.has(item.page_id)) continue;
    const { expand } = item;
    if (
      (index && !compatibleWindows(lead.expand, expand)) ||
      selected.size + expand.chunk_ids.length > 48 ||
      expand.chunk_ids.some((id) => selected.has(id))
    )
      continue;
    const group = parts(item);
    if (
      !group ||
      group.some((p) => !p.view || p.tier !== lead.trust_tier || (p.level === 'l1' && !p.overview))
    ) {
      if (!index) return;
      continue;
    }
    pages.add(item.page_id);
    sources.push(expand);
    for (const { id, view, overview, level } of group) {
      if (allowTurns && group.length === 1 && level !== 'l0' && view && conversation(view.text))
        dialogue = true;
      selected.add(id);
      if (!view?.clipped) continue;
      if (index === 0) restore.push(id);
      else if (allowTurns && group.length === 1 && level === 'l0') {
        turnPreviews.push({ chunk_id: id, digest: canonicalHash(view.text) });
        turnPages.set(id, item.page_id);
      }
      // Bind the decoded preview, including any visible ellipses. The page
      // association comes from recall and stays local to the prompt.
      if (
        overview &&
        overviews.length < 10 &&
        view.text.length <= 1242 &&
        [...view.text].length >= 140
      ) {
        overviews.push({ chunk_id: id, digest: canonicalHash(view.text) });
        overviewPages.set(id, item.page_id);
        if (allowTurns && allowOverviews && group.length === 1) {
          hasSingleOverview = true;
          turnPages.set(id, item.page_id);
        }
      }
    }
  }
  // Retain the strongest alternate conversation as the second anchor.
  // Keep each selector's member order, including the versioned lead.
  const preferred = planRead(question, result)?.read_around.secondary;
  const position = sources.findIndex(
    (s) =>
      s.chunk_ids[0] === preferred?.chunk_ids[0] &&
      s.expected_version === preferred?.expected_version,
  );
  if (position > 1) sources.splice(1, 0, ...sources.splice(position, 1));
  const skip = exclude(parsed.data, selected);
  // Raising the cap alone must never expand an ordinary linked read.
  const extend =
    dialogueBytes > 3072 &&
    allowTurns &&
    allowOverviews &&
    dialogue &&
    (hasSingleOverview || turnPreviews.length > 0);
  // The reader can exclude only the pages represented by the selected pins.
  // Keep the ordinary extension if any primary hit was skipped or ambiguous.
  const sourcePages =
    extend && searchDialogues === true
      ? new Set([...pages].filter((page) => NOTION_ID_PATTERN.test(page)).map(normalizeId))
      : undefined;
  const search = sourcePages?.size === parsed.data.hits.length;
  const choice = linkRequest.safeParse({
    read_links: {
      sources,
      question,
      share_page_metadata: true,
      max_bytes: extend ? dialogueBytes : 3072,
      ...(extend && { extend_dialogue: true }),
      ...(search && { search_dialogues: true }),
      ...(overviews.length ? { overviews } : {}),
      ...(dialogue && hasSingleOverview ? { dialogue_overviews: true } : {}),
      ...(dialogue && turnPreviews.length ? { turn_previews: turnPreviews } : {}),
      ...(restore.length ? { restore_chunk_ids: restore } : {}),
      ...(skip.length ? { skip_chunk_ids: skip } : {}),
    },
  });
  if (choice.success)
    return {
      request: choice.data,
      tier: lead.trust_tier,
      overviewPages,
      turnPages,
      // Page IDs stay local, outside the hashed selector sent to memory_expand.
      ...(search && { sourcePages }),
    };
}

export function planLinks(
  question: string,
  result: unknown,
  allowTurns = false,
  allowOverviews = false,
  dialogueBytes = 3072,
  searchDialogues = false,
): LinkRequest | undefined {
  return planLinkedSupplement(
    question,
    result,
    allowTurns,
    allowOverviews,
    dialogueBytes,
    searchDialogues,
  )?.request;
}
