import { NOTION_ID_PATTERN, normalizeId } from '../domain/types.js';
import { memoryColumns } from './memory-properties.js';

const expected = {
  'Valid From': 'Date',
  'Valid Until': 'Date',
  'Superseded By': 'Relation to this data source',
  Status: 'Select with fact and superseded options',
};
type Column = keyof typeof expected;
export interface DecisionSchemaReport {
  ready: boolean;
  missing: Column[];
  issues: string[];
}

/** Inspect the definitions used by the writer. No existing page values are inferred. */
export function inspectDecisionSchema(
  properties: Record<string, unknown>,
  dataSourceId: string,
): DecisionSchemaReport {
  const columns = memoryColumns(properties);
  const missing: Column[] = [];
  const issues: string[] = [];
  const names = Object.keys(properties).map((name) => name.toLowerCase());
  function unavailable(name: Column) {
    if (
      names.includes(name.toLowerCase()) ||
      (name === 'Status' && names.includes('epistemic status'))
    )
      issues.push(`Check ${name}. Expected one compatible ${expected[name]} property.`);
    else missing.push(name);
  }
  if (!columns.valid_from) unavailable('Valid From');
  if (!columns.valid_until) unavailable('Valid Until');
  const link = columns.superseded_by_page_id;
  if (!link) unavailable('Superseded By');
  else {
    const property = properties[link.name] as {
      relation?: { type?: unknown; data_source_id?: unknown };
    };
    const relation = property.relation;
    const target = relation?.data_source_id;
    if (typeof target !== 'string' || !NOTION_ID_PATTERN.test(target))
      issues.push('Cannot verify the Superseded By target. Check the integration permissions.');
    else if (normalizeId(target) !== normalizeId(dataSourceId))
      issues.push('Superseded By points to a different data source. Use a self-relation.');
    else if (relation?.type !== 'single_property' && relation?.type !== 'dual_property')
      issues.push('Cannot verify the Superseded By relation type.');
  }
  const status = columns.epistemic_status;
  if (!status) unavailable('Status');
  else if (status.type === 'status') {
    // Unlike Select, a native Notion Status requires existing options.
    const choices = status.options?.map((option) => option.toLowerCase());
    if (!choices?.includes('fact') || !choices.includes('superseded'))
      issues.push('Check that the native Status property offers both fact and superseded.');
  }
  return { ready: !missing.length && !issues.length, missing, issues };
}

export function decisionSchemaText(report: DecisionSchemaReport) {
  return [
    `Decision history columns  ${report.ready ? 'ready' : 'limited'} · existing values unchecked`,
    ...report.missing.map((name) => `  Add ${name} (${expected[name]}).`),
    ...report.issues.map((issue) => '  ' + issue),
    ...(report.ready ? [] : ['  A fresh index may lose effective dates or replacement links.']),
  ].join('\n');
}
