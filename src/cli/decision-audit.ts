import type { DatabaseSync } from 'node:sqlite';
import { NOTION_ID_PATTERN } from '../domain/types.js';
import { memoryVisibility } from '../storage/memory-store.js';
import { decisionPair, reviewDecision } from '../storage/decision-review.js';
import { offlineSnapshot, unchecked } from '../storage/offline-snapshot.js';

function completedReplacements(db: DatabaseSync, source: string, scope: string) {
  const records = new Map<string, string | null>();
  const operations =
    db.prepare(`SELECT operation_id,target_page_id,result_json,state FROM memory_operations
    JOIN sources ON page_id=target_page_id WHERE action='SUPERSEDE' AND source_id=?
    AND sources.data_source_id=? AND scope=? AND sources.status='active' AND state<>'failed'`);
  for (const row of operations.iterate(source, source, scope)) {
    const old = String(row.target_page_id);
    // A receipt corroborates the relationship only. A duplicate, malformed or
    // unresolved operation is never the basis for suggesting a deadline.
    const duplicate = records.has(old);
    records.set(old, null);
    if (duplicate || row.state !== 'completed') continue;
    try {
      const result = JSON.parse(String(row.result_json));
      const r = result.receipt;
      if (
        result.scope === scope &&
        result.oldSource === source &&
        result.pageSource === source &&
        r.action === 'SUPERSEDE' &&
        r.operation_id === row.operation_id &&
        r.supersedes_page_id === old &&
        typeof r.page_id === 'string'
      )
        records.set(old, r.page_id);
    } catch {
      /* Do not copy parser errors or receipt contents into the report. */
    }
  }
  return records;
}

function page(id: unknown) {
  if (typeof id === 'string' && NOTION_ID_PATTERN.test(id))
    return 'https://www.notion.so/' + id.replaceAll('-', '');
}

function snapshotTime(input: unknown) {
  if (
    typeof input === 'string' &&
    Number.isFinite(Date.parse(input)) &&
    new Date(input).toISOString() === input
  )
    return input;
}

export function auditDecisions(path: string, source: string, scope: string, showPages: boolean) {
  return offlineSnapshot(path, (db) => {
    const selected = db
      .prepare(
        `SELECT s.value AS synced FROM data_sources d
      JOIN sync_state p ON p.key='data_source_id' AND p.value=d.data_source_id
      LEFT JOIN sync_state s ON s.key='last_content_sync_at:'||d.data_source_id
      WHERE d.data_source_id=? AND d.enabled=1`,
      )
      .get(source);
    if (!selected)
      return unchecked(
        'source_unavailable',
        'Check the configured primary source and local access.',
      );
    const snapshot_at = snapshotTime(selected.synced);
    if (!snapshot_at)
      return unchecked('not_synced', 'Complete a content sync before checking replacements.');
    if (
      !db
        .prepare(
          "SELECT 1 FROM sources s WHERE status='active' AND epistemic_status<>'archived' AND data_source_id=? AND scope=? AND " +
            memoryVisibility('s') +
            ' LIMIT 1',
        )
        .get(source, scope)
    )
      return {
        ...unchecked('empty_scope', 'Check the project name and access, then sync again.'),
        snapshot_at,
      };

    const receipts = completedReplacements(db, source, scope);
    const items = [];
    let checked = 0;
    for (const row of db
      .prepare(decisionPair + ' AND old.data_source_id=? AND old.scope=? ORDER BY old.page_id')
      .iterate(source, scope)) {
      checked++;
      const { missingEnd, ...review } = reviewDecision(row);
      if (review.state === 'consistent') continue;
      const prior = page(row.prior_id),
        successor = page(row.next_id);
      const suggest =
        missingEnd && prior && successor && receipts.get(String(row.prior_id)) === row.next_id;
      items.push({
        position: checked,
        ...review,
        ...(suggest
          ? {
              candidate: {
                field: 'valid_until',
                value: review.successor_from,
                source: 'successor.valid_from',
                relationship: 'completed_supersede',
              },
            }
          : {}),
        ...(showPages
          ? { pages: { ...(prior ? { prior } : {}), ...(successor ? { successor } : {}) } }
          : {}),
        advice: suggest
          ? 'Verify the successor start in Notion before entering the prior end.'
          : review.state === 'conflicting'
            ? 'Confirm both dates and the replacement target in Notion, then sync again.'
            : 'Check the indicated fields and page access in Notion, then sync again.',
      });
    }
    return {
      ok: !items.length,
      status: items.length ? 'review' : 'checked',
      snapshot_at,
      checked,
      items,
    } as const;
  });
}

export function auditText(report: ReturnType<typeof auditDecisions>) {
  const when = 'snapshot_at' in report ? ' · snapshot ' + report.snapshot_at : '';
  if ('advice' in report)
    return 'Not checked (' + report.status + ')' + when + ' · ' + report.advice;
  return [
    report.checked + ' replacements checked · ' + report.items.length + ' need review' + when,
    ...report.items.flatMap((i) => [
      '#' +
        i.position +
        ' ' +
        i.state +
        ' · ' +
        i.issues.map((x) => x.side + '.' + x.field + ' (' + x.reason + ')').join(', '),
      ...(i.prior_until ? ['Prior end ' + i.prior_until] : []),
      ...(i.successor_from ? ['Successor start ' + i.successor_from] : []),
      ...(i.affected ? ['Affected [' + i.affected.from + ', ' + i.affected.until + ')'] : []),
      ...(i.candidate
        ? [
            'Candidate end ' +
              i.candidate.value +
              ' from successor start (relationship confirmed by receipt)',
          ]
        : []),
      ...(i.pages?.prior ? ['Prior ' + i.pages.prior] : []),
      ...(i.pages?.successor ? ['Successor ' + i.pages.successor] : []),
      i.advice,
    ]),
  ].join('\n');
}
