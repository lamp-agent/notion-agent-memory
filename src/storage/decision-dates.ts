import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  canonicalHash,
  normalizeId,
  type MemoryFields,
  type PageSnapshot,
} from '../domain/types.js';
import { readMemoryProperties } from '../notion/memory-properties.js';
import { decisionEdition } from './decision-review.js';

// A JSON parse error can quote private property values. A damaged snapshot
// provides no evidence for a correction, just as in offline diagnostics.
export function decisionFields(raw: unknown): MemoryFields {
  if (typeof raw !== 'string') return {};
  try {
    return readMemoryProperties(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** Pair human edits to the same cutover, even across separate syncs or restarts.
 * Only the validity interval is derived here. The link and write receipts stay immutable. */
export class DecisionDates {
  private readonly pairs;
  private readonly successor;
  private readonly retired;
  private readonly standalone;
  private readonly witness;
  private readonly remember;
  private readonly forget;
  private readonly start;
  private readonly end;
  private readonly unsettled;

  constructor(db: DatabaseSync) {
    // Bound both directions by the touched page, even on a large full sync.
    // In the ambiguity check, visit outgoing edges first. A scope can
    // contain many unrelated pages, including every page in a notebook.
    this.pairs = db.prepare(`
      SELECT old.page_id AS predecessor, old.valid_until AS cutoff, old.valid_from AS beginning,
        old.raw_properties_json AS prior_fields, old.content_hash AS prior_hash,
        old.last_edited_time AS prior_edited, new.page_id AS successor,
        new.raw_properties_json AS next_fields, new.content_hash AS next_hash,
        new.last_edited_time AS next_edited, new.valid_from AS starts, new.valid_until AS ends,
        old.scope, old.data_source_id,
        EXISTS (SELECT 1 FROM knowledge_edges k CROSS JOIN sources p ON p.page_id=k.to_page_id
          WHERE k.from_page_id=new.page_id AND k.edge_type='supersedes' AND k.to_page_id<>old.page_id
          AND p.status='active' AND p.epistemic_status='superseded'
          AND p.scope=new.scope AND p.data_source_id=new.data_source_id) AS ambiguous
      FROM sources old JOIN sources new ON new.page_id=old.superseded_by_page_id
        AND new.scope=old.scope AND new.data_source_id=old.data_source_id
      JOIN knowledge_edges e ON e.to_page_id=old.page_id AND e.from_page_id=new.page_id
        AND e.edge_type='supersedes'
      WHERE old.page_id IN (SELECT ? UNION SELECT page_id FROM sources WHERE superseded_by_page_id=?)
        AND old.status='active' AND new.status='active'
        AND old.epistemic_status='superseded' AND new.epistemic_status<>'archived'
        AND old.valid_until IS NOT NULL`);
    // A full sync reads the active pages before retiring absent ones. A
    // successor's new start can still be held at the old cutoff in that
    // window. Only the last predecessor in this scope can release it.
    const withdrawal = `
      FROM sources old JOIN sources new ON new.page_id=old.superseded_by_page_id
        AND new.scope=old.scope AND new.data_source_id=old.data_source_id
      JOIN knowledge_edges e ON e.to_page_id=old.page_id AND e.from_page_id=new.page_id
        AND e.edge_type='supersedes'
      WHERE (old.status='archived' OR old.epistemic_status='archived')
        AND new.status='active' AND new.epistemic_status<>'archived'`;
    this.successor = db.prepare(`SELECT new.page_id ${withdrawal} AND old.page_id=?`);
    this.retired = db.prepare(
      `SELECT old.page_id, old.valid_until ${withdrawal} AND new.page_id=?`,
    );
    this.standalone = db.prepare(`
      SELECT new.data_source_id, new.scope, new.content_hash, new.last_edited_time,
        new.raw_properties_json, new.valid_from, new.valid_until
      FROM sources new WHERE new.page_id=? AND new.status='active'
        AND new.epistemic_status<>'archived'
        AND NOT EXISTS (SELECT 1 FROM sources p WHERE p.superseded_by_page_id=new.page_id
          AND p.data_source_id=new.data_source_id AND p.scope=new.scope
          AND p.status='active' AND p.epistemic_status='superseded')`);
    this.witness = db.prepare('SELECT value FROM sync_state WHERE key=?');
    this.remember = db.prepare(`INSERT INTO sync_state(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`);
    this.forget = db.prepare('DELETE FROM sync_state WHERE key=?');
    this.start = db.prepare('UPDATE sources SET valid_from=? WHERE page_id=?');
    this.end = db.prepare('UPDATE sources SET valid_until=? WHERE page_id=?');
    this.unsettled = db.prepare(`
      SELECT 1 FROM memory_operations WHERE target_page_id IN (?,?)
        AND state='pending' AND action IN ('MERGE_UPDATE','SUPERSEDE')
      UNION ALL
      SELECT 1 FROM write_operations w JOIN memory_operations o ON w.operation_id=o.create_id
        WHERE w.target_page_id IN (?,?) AND w.action='create' AND o.state IN ('pending','review')
      LIMIT 1`);
  }

  private forgetEdition(id: string) {
    this.forget.run('decision_edition:' + id);
  }

  /** Called in the same transaction as the inventory or status change. */
  withdraw(id: string) {
    this.forgetEdition(id);
    this.forget.run('decision_held:' + id);
    const next = this.successor.get(id)?.page_id;
    if (typeof next === 'string') this.settle(next);
  }

  private hasPendingPredecessor(id: string, retired = this.retired.all(id)) {
    return retired.some(({ page_id }) =>
      this.unsettled.get(String(page_id), id, String(page_id), id),
    );
  }

  private release(id: string) {
    const row = this.standalone.get(id);
    if (!row || typeof row.valid_from !== 'string') return;
    const past = this.retired.all(id);
    if (!past.length) return;
    const edition = [row.data_source_id, row.scope, row.content_hash, row.last_edited_time];
    const fields = decisionEdition(row.raw_properties_json, 'successor');
    const start = fields?.valid_from;
    if (
      !start ||
      start === row.valid_from ||
      (typeof row.valid_until === 'string' && start > row.valid_until) ||
      (fields.valid_until && start > fields.valid_until)
    )
      return;
    // Older indexes have no hold fingerprint. A matching previous cutoff
    // can only narrow visibility. To advance a start, reread the edition
    // rather than treating a coincident local correction as confirmation.
    const held =
      this.witness.get('decision_held:' + id)?.value ===
      canonicalHash([...edition, row.valid_from]);
    if (
      start < row.valid_from
        ? !held || !this.verified(id, ...edition) || this.hasPendingPredecessor(id, past)
        : !held && !past.some((prior) => prior.valid_until === row.valid_from)
    )
      return;
    // Update only the active edition. Keep the archived cutoff, lineage,
    // write receipts and sync revision (used by the same inventory sweep).
    this.start.run(start, id);
    this.forget.run('decision_held:' + id);
  }

  /** Called inside the page transaction after verifying the active data source. */
  observe(id: string, page: PageSnapshot, previousStart?: string) {
    const { source, authorship } = page;
    if (source.status === 'archived' || source.epistemic_status === 'archived') {
      // A hidden edition must not replace the last visible start on restore.
      if (previousStart) this.start.run(previousStart, id);
      this.withdraw(id);
      return;
    }
    // The first page can arrive before the relation exists. Retain only a
    // fingerprint of a verified, explicitly dated edition across syncs.
    // Editor identity is independent of the content's original trust tier.
    const verified =
      source.status === 'active' &&
      source.valid_from &&
      authorship?.verifiedEdition &&
      authorship.editor === 'person';
    const edition = [
      normalizeId(source.data_source_id),
      source.scope,
      source.content_hash,
      source.last_edited_time,
    ];
    if (verified) {
      this.remember.run('decision_edition:' + id, canonicalHash(edition));
    } else this.forgetEdition(id);
    if (!previousStart) return;
    // Hold the last coherent boundary before checking either side of a
    // middle page. Its new start could otherwise justify an inverted end.
    let rows = this.pairs.all(id, id);
    // A restored predecessor may have a different end. Never let that
    // mismatch bypass the checks for an advance or invert the middle page.
    const held = rows.some(
      (r) =>
        r.successor === id &&
        r.starts !== previousStart &&
        (r.cutoff === previousStart ||
          (typeof r.starts === 'string' &&
            (r.starts < previousStart || (typeof r.ends === 'string' && r.starts > r.ends)))),
    );
    // A later edit may clear the date or change an already postponed start.
    // Compare to the last visible start, even if it no longer equals the cutoff.
    const retired = !held && source.valid_from !== previousStart && this.retired.get(id);
    if (held || retired) {
      this.start.run(previousStart, id);
      this.remember.run('decision_held:' + id, canonicalHash([...edition, previousStart]));
      if (retired) this.release(id);
      rows = this.pairs.all(id, id);
    }
    if (verified) this.settle(id, rows);
  }

  private settle(id: string, first?: Record<string, SQLOutputValue>[]) {
    // Moving a boundary can unblock the adjacent edit in a chain. Only
    // revisit changed pages. Each pair can adopt its raw timestamp once.
    const changed = [id];
    while (changed.length) {
      const touched = changed.pop()!;
      if (!first) this.release(touched);
      const rows = first ?? this.pairs.all(touched, touched);
      first = undefined;
      for (const row of rows) {
        if (this.reconcile(row)) {
          changed.push(String(row.predecessor), String(row.successor));
          break; // An adjacent interval in this result may now be stale.
        }
      }
    }
  }

  private reconcile(row: Record<string, SQLOutputValue>) {
    if (row.ambiguous) return false;
    const oldId = String(row.predecessor);
    const nextId = String(row.successor);
    const old = decisionEdition(row.prior_fields, 'prior');
    const next = decisionEdition(row.next_fields, 'successor');
    if (!old || !next) return false;
    const proposed = old.valid_until;
    if (
      !proposed ||
      (proposed === row.cutoff && row.starts === row.cutoff) ||
      old.superseded_by_page_id !== nextId ||
      old.epistemic_status !== 'superseded' ||
      !old.valid_from ||
      // A neighbouring correction may still be pending. Both the local
      // interval and the proposed interval must stay in chronological order.
      typeof row.beginning !== 'string' ||
      row.beginning > proposed ||
      old.valid_from > proposed ||
      next.valid_from !== proposed ||
      (typeof row.ends === 'string' && proposed > row.ends)
    )
      return false;
    if (
      !this.verified(oldId, row.data_source_id, row.scope, row.prior_hash, row.prior_edited) ||
      !this.verified(nextId, row.data_source_id, row.scope, row.next_hash, row.next_edited) ||
      this.unsettled.get(oldId, nextId, oldId, nextId) ||
      this.hasPendingPredecessor(nextId)
    )
      return false;
    this.end.run(proposed, oldId);
    this.start.run(proposed, nextId);
    this.forget.run('decision_held:' + nextId);
    return true;
  }

  private verified(id: string, ...edition: unknown[]) {
    return this.witness.get('decision_edition:' + id)?.value === canonicalHash(edition);
  }
}
