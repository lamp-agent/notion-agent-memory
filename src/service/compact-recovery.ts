import { untrustedEnvelope, type TrustTier } from '../security/memory-trust.js';
import type { DisclosureStore, DisclosureRow } from '../storage/disclosure-store.js';
import type { SearchHit } from '../storage/retrieval.js';
import type { Support } from '../search/supporting-passages.js';
import { recallQuery } from '../storage/recall-query.js';
import { tokenize } from '../storage/segmenter.js';
import { renderMemoryMarkdown } from '../notion/markdown-codec.js';

export function eligibleParagraph(h: SearchHit) {
  return (
    h.block_id &&
    h.chunk_id === 'block:' + h.block_id &&
    h.block_type === 'paragraph' &&
    h.chunk_kind === 'text_block' &&
    !h.asset_id &&
    !h.external_media &&
    !h.modality &&
    !h.heading_path.length
  );
}

type Preview = {
  detail_level: 'l0' | 'l1' | 'l2';
  excerpt: string;
  warnings: string[];
  trust_tier: TrustTier;
};

// The level changes between two-character labels. Only these other two
// fields can change size. Empty warnings are omitted in the compact format.
function variableBytes({ excerpt, warnings }: Pick<Preview, 'excerpt' | 'warnings'>) {
  return Buffer.byteLength(JSON.stringify({ excerpt, ...(warnings.length ? { warnings } : {}) }));
}

// Work exclusively on sources already selected and authorized in this
// snapshot. The caller owns the views. No changes are made until commit.
export function planRecovery(store: DisclosureStore, rows: Map<string, DisclosureRow>) {
  const exchanges: (() => void)[] = [];
  const extensions: { cost: number; apply: () => void }[] = [];
  let savings = 0;
  function consider(view: Preview, hit: SearchHit) {
    if (view.detail_level === 'l2' || !eligibleParagraph(hit)) return;
    const row = rows.get(hit.chunk_id);
    if (!row || row.external_media) return;
    const overview = view.detail_level === 'l1';
    const raw = overview ? row.l1_overview : row.l0_abstract;
    const suffix = overview ? '\n#' + hit.block_id : '';
    if (!raw.startsWith(row.badge) || !raw.endsWith(suffix)) return;
    const visible = raw.slice(row.badge.length, raw.length - suffix.length);
    if (!visible || (!overview && visible.length >= hit.excerpt.length)) return;
    // L2 may have different Markdown or whitespace. Require literal
    // containment even for a clipped preview, including any ellipsis.
    const body = store.full(hit, 1800, renderMemoryMarkdown);
    if (!body || !body.includes(visible)) return;
    const external = view.trust_tier === 'external_untrusted';
    if (view.excerpt !== (external ? untrustedEnvelope(raw, hit.url).text : raw)) return;
    // Removing a badge can expose a role label at the start of a line.
    const safe = external ? untrustedEnvelope(body, hit.url) : { text: body, warnings: [] };
    const replacement = {
      detail_level: 'l2' as const,
      excerpt: safe.text,
      warnings: [...new Set([...view.warnings, ...safe.warnings])],
    };
    const cost = variableBytes(replacement) - variableBytes(view);
    const apply = () => {
      Object.assign(view, replacement);
    };
    if (body === visible) {
      if (cost >= 0) return;
      savings -= cost;
      exchanges.push(apply);
    } else extensions.push({ cost, apply });
  }
  return {
    consider,
    get savings() {
      return savings;
    },
    commit(admit: (delta: number) => boolean, added: boolean) {
      for (const extension of extensions) {
        if (!admit(extension.cost)) continue;
        extension.apply();
        added = true;
      }
      if (added) for (const apply of exchanges) apply();
      return added;
    },
  };
}

type Missing = { index: number; source: Support };
export function prioritizeMissing(pending: Missing[], query: string) {
  if (pending.length < 2 || query.length > 1024) return pending;
  const terms = new Set(recallQuery(query).terms);
  // Keep pairs and preferred observations first. Compare distinct query
  // terms, retaining page and slot order on ties.
  const ranked = pending.map((item) => {
    const { source } = item;
    const fixed = !!(source.preferred || source.paired || source.via === 'adjacent');
    const matches = new Set(tokenize(source.hit.excerpt).filter((t) => terms.has(t)));
    return { item, fixed, matches: matches.size };
  });
  ranked.sort((a, b) => Number(b.fixed) - Number(a.fixed) || b.matches - a.matches);
  return ranked.map((r) => r.item);
}
