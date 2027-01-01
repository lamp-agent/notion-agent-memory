import type { DatabaseSync } from 'node:sqlite';
import type { MemoryFilter } from './memory-store.js';
import { decisionPair, reviewDecision, type Pair } from './decision-review.js';
import { decisionFields } from './decision-dates.js';
import { untrustedEnvelope } from '../security/memory-trust.js';

export type DecisionCheck = {
  action: 'confirm_before_use';
  reason: 'dates_disagree' | 'check_relationship' | 'missing_evidence' | 'invalid_interval';
  question: string;
  scope?: string;
  prior_page_id?: string;
  as_of_iso: string;
  prior_until?: string;
  successor_from?: string;
  indexed_boundary?: string;
  affected?: { from: string; until: string };
};

function scopeLabel(scope: string, id: string, external: boolean) {
  if (external)
    return untrustedEnvelope(scope, 'https://www.notion.so/' + id.replaceAll('-', '')).text;
  return scope;
}

function blocked(row: Pair, at: string): DecisionCheck | undefined {
  const r = reviewDecision(row);
  if (r.state === 'consistent') return;
  // Only a dispute between otherwise well-formed dates is local to an
  // interval. A lost or retargeted relation needs an independent check.
  const datesOnly = r.issues.every(
    (i) =>
      i.reason === 'disagreement' ||
      (i.reason === 'changed' && (i.field === 'valid_from' || i.field === 'valid_until')),
  );
  if (datesOnly && r.affected && (at < r.affected.from || at >= r.affected.until)) return;
  const invalid = r.issues.some((i) => i.reason === 'inverted');
  const reason = invalid
    ? 'invalid_interval'
    : datesOnly
      ? 'dates_disagree'
      : r.issues.some((i) => i.field === 'superseded_by_page_id' || i.field === 'relation')
        ? 'check_relationship'
        : 'missing_evidence';
  return {
    action: 'confirm_before_use',
    reason,
    // A project comparison must identify the affected scope without
    // embedding a hidden or expired page's URL in its label.
    scope:
      row.prior_trust === 'external_untrusted'
        ? untrustedEnvelope(String(row.project), 'project scope').text
        : String(row.project),
    ...(typeof row.beginning === 'string' &&
    row.beginning <= at &&
    typeof row.cutoff === 'string' &&
    at < row.cutoff
      ? { prior_page_id: String(row.prior_id) }
      : {}),
    as_of_iso: at,
    ...(r.prior_until ? { prior_until: r.prior_until } : {}),
    ...(r.successor_from ? { successor_from: r.successor_from } : {}),
    ...(datesOnly && r.affected ? { affected: r.affected } : {}),
    ...(datesOnly && r.indexed_boundary ? { indexed_boundary: r.indexed_boundary } : {}),
    question: datesOnly
      ? 'Pause this change. Confirm the prior end and successor start in Notion. Which switch date applies?'
      : 'Pause this change. Confirm the replacement link, both validity dates and page access in Notion. Which decision applies?',
  };
}

export function checkText(check: DecisionCheck) {
  const dates = check.affected
    ? ' [' + check.affected.from + ', ' + check.affected.until + ')'
    : '';
  return (
    check.question +
    dates +
    (check.scope === undefined ? '' : ' Scope ' + JSON.stringify(check.scope) + '.') +
    (check.indexed_boundary ? ' Previously indexed switch ' + check.indexed_boundary + '.' : '')
  );
}

// Consult only active, visible relationships in the caller's SQLite snapshot.
// A narrow read follows indexed IDs in both directions. Supplemental searches
// can instead request all exclusions within their selected project.
export class DecisionWindow {
  private readonly byPage;
  private readonly project;
  private readonly core;
  private readonly selected;
  private readonly blockEdits;
  constructor(db: DatabaseSync) {
    const allowed =
      decisionPair +
      `
      AND old.data_source_id IN (SELECT data_source_id FROM active_data_sources)
      AND (? IS NULL OR old.scope=?)`;
    this.byPage = db.prepare(
      allowed +
        ` AND old.page_id IN (
      SELECT value FROM json_each(?)
      UNION SELECT page_id FROM sources WHERE superseded_by_page_id IN (SELECT value FROM json_each(?))
    ) ORDER BY old.page_id`,
    );
    this.project = db.prepare(allowed + ' ORDER BY old.page_id');
    this.core = db.prepare(
      allowed +
        " AND (old.memory_tier='core' OR next.memory_tier='core') AND (old.valid_from<=? OR next.valid_from<=?) ORDER BY old.page_id",
    );
    this.selected = db.prepare(`SELECT s.scope,s.trust_tier,s.synced_at,s.valid_from,s.valid_until,
      s.last_edited_time,s.raw_properties_json FROM sources s
      JOIN active_data_sources d USING(data_source_id) WHERE s.page_id=? AND s.status='active'`);
    // Keep older rows in SQLite on long pages. Pass later and unparseable
    // candidates to the same millisecond comparison as page metadata.
    this.blockEdits = db.prepare(`SELECT last_edited_time FROM blocks WHERE page_id=?
      AND (julianday(last_edited_time)<=julianday(?)) IS NOT TRUE`);
  }

  review(filter: MemoryFilter, at: string, ids?: readonly string[], coreOnly = false) {
    const checks = new Map<string, DecisionCheck>();
    if (ids && !ids.length) return checks;
    const scope = filter.scope ?? null;
    const tiers = new Set<string>(filter.tiers);
    const args = [scope, scope];
    const list = JSON.stringify(ids);
    const pairs = ids
      ? this.byPage.iterate(...args, list, list)
      : coreOnly
        ? this.core.iterate(...args, at, at)
        : this.project.iterate(...args);
    for (const row of pairs) {
      let item = blocked(row, at);
      if (!item) continue;
      const prior = !tiers.size || tiers.has(String(row.prior_tier));
      const next = !tiers.size || tiers.has(String(row.next_tier));
      if (!prior || !next)
        item = {
          action: 'confirm_before_use',
          reason: 'missing_evidence',
          ...(item.scope === undefined ? {} : { scope: item.scope }),
          as_of_iso: at,
          question: 'Confirm the replacement and validity dates before relying on this decision.',
        };
      if (prior) checks.set(String(row.prior_id), item);
      if (next && row.next_id) checks.set(String(row.next_id), item);
    }
    return checks;
  }

  scope(id: string) {
    const row = this.selected.get(id);
    if (!row) throw new Error('Memory changed during the project check');
    return String(row.scope);
  }

  // Only for a visible page in the current read snapshot. Page metadata and
  // child blocks can come from different moments in a paginated sync. Compare
  // instants rather than ordering strings with different UTC offsets.
  editedAfter(id: string, edited: string, at: string) {
    const limit = Date.parse(at);
    if (Date.parse(edited) > limit) return true;
    for (const row of this.blockEdits.iterate(id, new Date(limit).toISOString())) {
      if (Date.parse(String(row.last_edited_time)) > limit) return true;
    }
    return false;
  }

  // Called only after the normal permission, tier and time filters.
  describe(id: string, at: string) {
    const page = this.selected.get(id);
    if (!page) throw new Error('Memory changed during the decision check');
    const raw = decisionFields(page.raw_properties_json);
    const scope = String(page.scope);
    return {
      scope: scopeLabel(scope, id, page.trust_tier === 'external_untrusted'),
      as_of_iso: at,
      valid_from: String(page.valid_from),
      valid_until: page.valid_until === null ? null : String(page.valid_until),
      start_basis: raw.valid_from === page.valid_from ? 'explicit' : 'indexed',
      synced_at: String(page.synced_at),
      ...(typeof page.valid_until === 'string' && at >= page.valid_until
        ? { historical_only: true }
        : {}),
      ...(this.editedAfter(id, String(page.last_edited_time), at)
        ? { edited_after_as_of: true, historical_wording: 'unverified' }
        : {}),
    };
  }
}
export type DecisionContext = ReturnType<DecisionWindow['describe']>;
