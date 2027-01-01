import type { DatabaseSync, StatementSync } from 'node:sqlite';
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

function scopeLabel(scope: string, external: boolean, id?: string) {
  // An empty scope is the personal selector, with no external text to quote.
  if (scope === '') return '';
  if (external)
    return untrustedEnvelope(
      scope,
      id ? 'https://www.notion.so/' + id.replaceAll('-', '') : 'project scope',
    ).text;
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
    scope: scopeLabel(String(row.project), row.prior_trust === 'external_untrusted'),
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

const allowed =
  decisionPair +
  `
      AND old.data_source_id IN (SELECT data_source_id FROM active_data_sources)
      AND (? IS NULL OR old.scope=?)`;
const queries = {
  // Keep older rows in SQLite on long pages. Pass later and unparseable
  // candidates to the same millisecond comparison as page metadata.
  blockEdits: `SELECT last_edited_time FROM blocks WHERE page_id=?
      AND (julianday(last_edited_time)<=julianday(?)) IS NOT TRUE`,
  prior: `SELECT 1 FROM sources WHERE scope=? AND status='active'
       AND epistemic_status='superseded' LIMIT 1`,
  byPage:
    allowed +
    ` AND old.page_id IN (
      SELECT value FROM json_each(?)
      UNION SELECT page_id FROM sources WHERE superseded_by_page_id IN (SELECT value FROM json_each(?))
    ) ORDER BY old.page_id`,
  project: allowed + ' ORDER BY old.page_id',
  core:
    allowed +
    " AND (old.memory_tier='core' OR next.memory_tier='core') AND (old.valid_from<=? OR next.valid_from<=?) ORDER BY old.page_id",
  selected: `SELECT s.scope,s.trust_tier,s.synced_at,s.valid_from,s.valid_until,s.epistemic_status,
      s.last_edited_time,s.raw_properties_json FROM sources s
      JOIN active_data_sources d USING(data_source_id) WHERE s.page_id=? AND s.status='active'`,
};

// Consult only active, visible relationships in the caller's SQLite snapshot.
// A narrow read follows indexed IDs in both directions. Supplemental searches
// can instead request all exclusions within their selected project.
export class DecisionWindow {
  private readonly prepared = new Map<keyof typeof queries, StatementSync>();
  constructor(private readonly db: DatabaseSync) {}

  private statement(key: keyof typeof queries) {
    let stmt = this.prepared.get(key);
    if (!stmt) {
      stmt = this.db.prepare(queries[key]);
      this.prepared.set(key, stmt);
    }
    return stmt;
  }

  // Only a negative result is conclusive. This is a superset of both
  // decisionPair and the historical or scheduled replacement searches.
  // Cache the statement, never the answer across snapshots.
  hasPrior(scope: string) {
    return !!this.statement('prior').get(scope);
  }

  review(filter: MemoryFilter, at: string, ids?: readonly string[], coreOnly = false) {
    const checks = new Map<string, DecisionCheck>();
    if (ids && !ids.length) return checks;
    const scope = filter.scope ?? null;
    const tiers = new Set<string>(filter.tiers);
    const args = [scope, scope];
    const list = JSON.stringify(ids);
    const pairs = ids
      ? this.statement('byPage').iterate(...args, list, list)
      : coreOnly
        ? this.statement('core').iterate(...args, at, at)
        : this.statement('project').iterate(...args);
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
    const row = this.statement('selected').get(id);
    if (!row) throw new Error('Memory changed during the project check');
    return String(row.scope);
  }

  // Only for a visible page in the current read snapshot. Page metadata and
  // child blocks can come from different moments in a paginated sync. Compare
  // instants rather than ordering strings with different UTC offsets.
  editedAfter(id: string, edited: string, at: string) {
    const limit = Date.parse(at);
    if (Date.parse(edited) > limit) return true;
    for (const row of this.statement('blockEdits').iterate(id, new Date(limit).toISOString())) {
      if (Date.parse(String(row.last_edited_time)) > limit) return true;
    }
    return false;
  }

  // Called only after the normal permission, tier and time filters.
  describe(id: string, at: string) {
    const page = this.statement('selected').get(id);
    if (!page) throw new Error('Memory changed during the decision check');
    const raw = decisionFields(page.raw_properties_json);
    const scope = String(page.scope);
    const edited = this.editedAfter(id, String(page.last_edited_time), at);
    // Supersession records the relation immediately, even for a future
    // switch. Describe only this visible edition's interval. A missing or
    // stale declaration must never turn an indexed date into confirmation.
    const withinPriorWindow =
      !edited &&
      page.epistemic_status === 'superseded' &&
      raw.epistemic_status === 'superseded' &&
      typeof page.valid_from === 'string' &&
      raw.valid_from === page.valid_from &&
      page.valid_from <= at &&
      typeof page.valid_until === 'string' &&
      raw.valid_until === page.valid_until &&
      at < page.valid_until;
    return {
      scope: scopeLabel(scope, page.trust_tier === 'external_untrusted', id),
      as_of_iso: at,
      valid_from: String(page.valid_from),
      valid_until: page.valid_until === null ? null : String(page.valid_until),
      ...(withinPriorWindow ? { within_prior_window: true } : {}),
      start_basis: raw.valid_from === page.valid_from ? 'explicit' : 'indexed',
      synced_at: String(page.synced_at),
      ...(typeof page.valid_until === 'string' && at >= page.valid_until
        ? { historical_only: true }
        : {}),
      ...(edited ? { edited_after_as_of: true, historical_wording: 'unverified' } : {}),
    };
  }
}
export type DecisionContext = ReturnType<DecisionWindow['describe']>;
