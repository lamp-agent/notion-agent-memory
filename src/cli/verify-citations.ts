import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { loadCacheConfig } from '../cache-config.js';
import { sourceVersion } from '../service/evidence.js';
import { native } from '../service/native-paragraph.js';
import { decisionFields } from '../storage/decision-dates.js';
import { DisclosureStore } from '../storage/disclosure-store.js';
import { memoryWhere } from '../storage/memory-store.js';
import { offlineSnapshot, unchecked } from '../storage/offline-snapshot.js';
import { RetrievalStore } from '../storage/retrieval.js';
import type { Citation } from './citation-input.js';

type Cache = ReturnType<typeof loadCacheConfig>;

function inventory(db: DatabaseSync, config: Cache) {
  const primary = db.prepare("SELECT value FROM sync_state WHERE key='data_source_id'").get();
  if (primary?.value !== config.dataSourceId) return;
  const source = db.prepare(`SELECT d.role, t.value AS synced FROM active_data_sources d
    JOIN sync_state t ON t.key='last_content_sync_at:'||d.data_source_id
    WHERE d.data_source_id=?`);
  const times = [];
  for (const id of [config.dataSourceId, ...config.extraDataSourceIds]) {
    const row = source.get(id);
    if (row?.role !== (config.extraDataSourceRoles[id] ?? 'sources')) return;
    const time = row.synced;
    if (
      typeof time !== 'string' ||
      !Number.isFinite(Date.parse(time)) ||
      new Date(time).toISOString() !== time
    )
      return;
    times.push(time);
  }
  return times.sort()[0];
}

// One operator-chosen project and instant for the whole file. A selector
// narrows this choice. It is never authority to broaden it or read history.
function checker(db: DatabaseSync, scope: string, at: string, asOf?: string) {
  const disclosure = new DisclosureStore(db);
  const retrieval = new RetrievalStore(db);
  const time = z.iso.datetime({ offset: true });
  const instant = Date.parse(at);
  function knownBy(value: unknown) {
    return (
      typeof value === 'string' && time.safeParse(value).success && Date.parse(value) <= instant
    );
  }
  const exact =
    db.prepare(`SELECT last_edited_time FROM blocks WHERE page_id=? AND block_type='paragraph'
    AND (? IS NULL OR block_id=?) AND instr(plain_text,?)>0`);
  return ({ page_id: id, expand, chunk_id, quote }: Citation) => {
    if (expand.scope !== scope) return 'scope_mismatch';
    const selectedTime = expand.as_of_iso && new Date(expand.as_of_iso).toISOString();
    if (selectedTime !== asOf) return 'time_mismatch';
    if (!expand.decision_context || expand.include_history) return 'decision_pin_required';
    const filter = { scope, as_of_iso: at, ...(expand.tiers ? { tiers: expand.tiers } : {}) };
    const visible = memoryWhere(filter);
    const page = db
      .prepare(
        `SELECT s.last_edited_time,s.raw_properties_json FROM sources s
      JOIN active_data_sources d USING(data_source_id)
      WHERE s.page_id=? AND s.status='active' ${visible.sql}`,
      )
      .get(id, ...visible.params);
    if (!page) return 'unavailable';
    // Older caches can retain the prior cutoff after a withdrawal. The
    // declared interval may veto a match, never make a hidden row visible.
    const declared = decisionFields(page.raw_properties_json);
    if (
      (declared.valid_from && declared.valid_from > at) ||
      (declared.valid_until && declared.valid_until <= at)
    )
      return 'confirm_decision';
    if (disclosure.decisionWindow.review(filter, at, [id]).has(id)) return 'confirm_decision';
    let block: string | null = null;
    if ('page_id' in expand) {
      if (expand.page_id !== id || chunk_id !== undefined) return 'target_mismatch';
    } else {
      const ids = expand.chunk_ids;
      const target = chunk_id ?? (ids.length === 1 ? ids[0] : undefined);
      if (!target || !ids.includes(target)) return 'target_mismatch';
      const rows = retrieval.expansionRows(
        { pageId: id, chunkIds: ids, limit: ids.length, offset: 0, textOffset: 0, textLimit: 0 },
        filter,
      );
      // A grouped pin can also contain a heading or list item. Reopen the
      // entire ordered selection, but match text only in the cited paragraph.
      if (rows.length !== ids.length || !rows.every((r, i) => r.chunk_id === ids[i]))
        return 'unavailable';
      const selected = rows[ids.indexOf(target)];
      if (!selected || !native(selected)) return 'unavailable';
      block = selected.block_id;
    }
    if (sourceVersion(expand, [disclosure.sourceEdition(id)]) !== expand.expected_version)
      return 'stale_pin';
    // Page and block timestamps can differ. A page-wide citation may have
    // several identical occurrences. A targeted block cannot borrow another.
    let found = false;
    for (const row of exact.iterate(id, block, block, quote)) {
      found = true;
      if (!knownBy(page.last_edited_time) || !knownBy(row.last_edited_time)) continue;
      // A literal match in one paragraph does not establish that the rest of
      // the page read the same way. Keep that distinction in dated reports.
      if (asOf && disclosure.decisionWindow.editedAfter(id, String(page.last_edited_time), at))
        return { status: 'matched', edited_after_as_of: true } as const;
      return 'matched';
    }
    return found ? 'edition_unconfirmed' : 'quote_missing';
  };
}

export function verifyCitations(
  config: Cache,
  citations: Citation[],
  scope: string,
  asOf?: string,
) {
  return offlineSnapshot(
    config.cachePath,
    (db) => {
      const oldest_sync_at = inventory(db, config);
      if (!oldest_sync_at)
        return unchecked(
          'incomplete_sync',
          'Check the source profile and sync every selected source.',
        );
      const as_of_iso = asOf ?? new Date().toISOString();
      const check = checker(db, scope, as_of_iso, asOf);
      const items = citations.map((item, i) => {
        const result = check(item);
        return { index: i + 1, ...(typeof result === 'string' ? { status: result } : result) };
      });
      const ok = items.length > 0 && items.every((item) => item.status === 'matched');
      return {
        ok,
        status: ok ? 'matched' : 'review_required',
        as_of_iso,
        oldest_sync_at,
        checked: items.length,
        items,
        advice: ok
          ? 'Local text matches only. Review the conclusion and any later changes in Notion.'
          : 'Pause affected decisions. Confirm the project, effective date and current source before citing it.',
      };
    },
    [config.dataSourceId, ...config.extraDataSourceIds],
  );
}
