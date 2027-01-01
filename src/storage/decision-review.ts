import { memoryVisibility } from './memory-store.js';
import type { SQLOutputValue } from 'node:sqlite';
import {
  memoryColumns,
  readMemoryProperties,
  sourceOccurrence,
} from '../notion/memory-properties.js';
import { type MemoryFields, NOTION_ID_PATTERN } from '../domain/types.js';

// Join inside the allowed source and project. Even a changed raw relation is
// evidence about the old page, never authority to look up the new destination.
export const decisionPair = `
 SELECT old.scope AS project, old.trust_tier AS prior_trust,
        old.memory_tier AS prior_tier, next.memory_tier AS next_tier,
        old.page_id AS prior_id, old.valid_from AS beginning, old.valid_until AS cutoff,
        old.superseded_by_page_id AS linked, old.raw_properties_json AS prior_properties,
        next.page_id AS next_id, next.valid_from AS starts, next.valid_until AS ends,
        next.raw_properties_json AS next_properties,
        EXISTS(SELECT 1 FROM knowledge_edges e WHERE e.to_page_id=old.page_id
          AND e.from_page_id=next.page_id AND e.edge_type='supersedes') AS has_edge,
        EXISTS(SELECT 1 FROM sources sibling WHERE sibling.superseded_by_page_id=next.page_id
          AND sibling.page_id<>old.page_id AND sibling.scope=old.scope
          AND sibling.data_source_id=old.data_source_id AND sibling.status='active'
          AND sibling.epistemic_status='superseded' AND ${memoryVisibility('sibling')}) AS multiple
 FROM sources old
 LEFT JOIN sources next ON next.page_id=old.superseded_by_page_id
   AND old.scope=next.scope AND old.data_source_id=next.data_source_id
   AND next.status='active' AND next.epistemic_status<>'archived' AND ${memoryVisibility('next')}
 WHERE old.status='active' AND old.epistemic_status='superseded' AND ${memoryVisibility('old')}`;

export type Pair = Record<string, SQLOutputValue>;
type Field = 'valid_from' | 'valid_until' | 'epistemic_status' | 'superseded_by_page_id';
type Issue = {
  side: 'prior' | 'successor' | 'pair';
  field: Field | 'snapshot' | 'interval' | 'relation';
  reason:
    | 'missing_column'
    | 'missing_value'
    | 'ambiguous'
    | 'invalid_snapshot'
    | 'unavailable'
    | 'changed'
    | 'inverted'
    | 'disagreement'
    | 'multiple_predecessors'
    | 'unconfirmed';
};
function inspect(raw: unknown, side: 'prior' | 'successor', issues: Issue[]): MemoryFields {
  try {
    const data = JSON.parse(String(raw));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    const columns = memoryColumns(data);
    const result = readMemoryProperties(data, columns);
    const required: Field[] =
      side === 'prior'
        ? ['valid_from', 'valid_until', 'epistemic_status', 'superseded_by_page_id']
        : ['valid_from'];
    for (const field of required) {
      const column = columns[field];
      if (field === 'valid_until') {
        const endNames = Object.keys(data).filter((n) => n.toLowerCase() === 'valid until');
        if (endNames.length > 1 || (endNames.length && !column)) {
          issues.push({ side, field, reason: 'ambiguous' });
          delete result[field];
          continue;
        }
      }
      if (!column) {
        issues.push({ side, field, reason: 'missing_column' });
        continue;
      }
      const property = data[column.name],
        value = property[column.type];
      const empty =
        value === null ||
        (column.type === 'relation' && Array.isArray(value) && value.length === 0);
      // Range dates and truncated relations do not identify one instant or one page.
      if (
        (column.type === 'date' &&
          !empty &&
          (value?.end != null ||
            /[.]\d{3}\d*[1-9]\d*(?:Z|[+-])/i.test(String(value?.start)) ||
            !sourceOccurrence(value?.start, result[field]))) ||
        (column.type === 'relation' && property.has_more === true) ||
        (result[field] == null && !empty)
      ) {
        issues.push({ side, field, reason: 'ambiguous' });
        delete result[field];
      } else if (empty) issues.push({ side, field, reason: 'missing_value' });
    }
    return result;
  } catch {
    issues.push({ side, field: 'snapshot', reason: 'invalid_snapshot' });
    return {};
  }
}

/** Never derive a boundary from a range, a truncated relation or a rounded instant. */
export function decisionEdition(raw: unknown, side: 'prior' | 'successor') {
  const issues: Issue[] = [];
  const fields = inspect(raw, side, issues);
  return issues.length ? undefined : fields;
}

export function reviewDecision(row: Pair) {
  const issues: Issue[] = [];
  const old = inspect(row.prior_properties, 'prior', issues);
  const visible = typeof row.next_id === 'string' && NOTION_ID_PATTERN.test(row.next_id);
  const next: MemoryFields = visible ? inspect(row.next_properties, 'successor', issues) : {};
  if (!visible) issues.push({ side: 'successor', field: 'snapshot', reason: 'unavailable' });
  else if (!row.has_edge) issues.push({ side: 'pair', field: 'relation', reason: 'unconfirmed' });
  if (row.multiple)
    issues.push({ side: 'pair', field: 'relation', reason: 'multiple_predecessors' });
  if (
    row.prior_id === row.linked ||
    (old.superseded_by_page_id && old.superseded_by_page_id !== row.linked)
  )
    issues.push({ side: 'prior', field: 'superseded_by_page_id', reason: 'changed' });
  if (old.epistemic_status && old.epistemic_status !== 'superseded')
    issues.push({ side: 'prior', field: 'epistemic_status', reason: 'changed' });
  if (old.valid_from && old.valid_until && old.valid_from > old.valid_until)
    issues.push({ side: 'prior', field: 'interval', reason: 'inverted' });
  if (next.valid_from && next.valid_until && next.valid_from > next.valid_until)
    issues.push({ side: 'successor', field: 'interval', reason: 'inverted' });
  if (old.valid_from && next.valid_from && old.valid_from > next.valid_from)
    issues.push({ side: 'pair', field: 'interval', reason: 'inverted' });
  if (old.valid_until && next.valid_from && old.valid_until !== next.valid_from)
    issues.push({ side: 'pair', field: 'interval', reason: 'disagreement' });
  if (old.valid_until && old.valid_until !== row.cutoff)
    issues.push({ side: 'prior', field: 'valid_until', reason: 'changed' });
  if (next.valid_from && next.valid_from !== row.starts)
    issues.push({ side: 'successor', field: 'valid_from', reason: 'changed' });
  const conflict = issues.some((i) =>
    ['inverted', 'disagreement', 'changed', 'multiple_predecessors'].includes(i.reason),
  );
  const dates = [old.valid_until, next.valid_from].filter((v): v is string => !!v);
  // Only expose an indexed boundary if both ends agreed on it. Creation
  // dates used as local fallbacks are not a business decision.
  const previous =
    visible &&
    typeof row.cutoff === 'string' &&
    row.cutoff === row.starts &&
    // Two different proposals may both have moved away from the indexed
    // pair. Its boundary remains relevant to which page this index returns.
    Number.isFinite(Date.parse(row.cutoff)) &&
    new Date(row.cutoff).toISOString() === row.cutoff &&
    (row.cutoff === old.valid_until ||
      row.starts === next.valid_from ||
      (row.has_edge && old.valid_until && next.valid_from))
      ? row.cutoff
      : undefined;
  const boundaries = [...new Set(dates.concat(previous ?? []))].sort();
  const affected =
    boundaries.length > 1 ? { from: boundaries[0]!, until: boundaries.at(-1)! } : undefined;
  const missingEnd =
    issues.length === 1 &&
    issues[0]!.field === 'valid_until' &&
    (issues[0]!.reason === 'missing_column' || issues[0]!.reason === 'missing_value');
  return {
    state: conflict ? 'conflicting' : issues.length ? 'incomplete' : 'consistent',
    issues,
    ...(old.valid_from ? { prior_from: old.valid_from } : {}),
    ...(old.valid_until ? { prior_until: old.valid_until } : {}),
    ...(next.valid_from ? { successor_from: next.valid_from } : {}),
    ...(affected ? { affected } : {}),
    ...(previous ? { indexed_boundary: previous } : {}),
    missingEnd,
  } as const;
}
