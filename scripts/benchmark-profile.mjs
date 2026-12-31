// Keep the historical direct-ranking experiment and the scoped client
// path distinct. Never infer a profile from the pins under test or the
// operator's real project configuration.
import assert from 'node:assert/strict';
import { MemoryExpansion } from '../dist/service/memory-expansion.js';

export const direct = Object.freeze({
  filters: Object.freeze({}),
  reader: (engine) => new MemoryExpansion(engine.store, {}, 1024),
});

export async function benchmarkProfile(flag) {
  if (flag === '--personal-legacy') return { ...direct, filters: Object.freeze({ scope: '' }) };
  if (flag !== '--personal') return direct;
  // Only load the current policy when testing it. The other profiles can
  // also run against an earlier build without project-selection modules.
  const { projectRead, readProjectPolicy } = await import('../dist/project-policy.js');
  const { projectExpansion } = await import('../dist/mcp/project-reads.js');
  const { evidenceClock } = await import('./evidence-utils.mjs');
  const policy = readProjectPolicy({});
  assert.equal(policy.mode, 'explicit');
  const { options } = projectRead(policy, { scope: '' });
  assert.deepEqual(options, { scope: '', decision_context: true });
  return {
    filters: Object.freeze(options),
    reader(engine) {
      // Freeze the same instant as recall before any audit. This keeps
      // complete decision windows and raw replay receipts comparable.
      const reader = new MemoryExpansion(engine.store, {}, 1024, {}, evidenceClock);
      return {
        expand(input) {
          const selected = projectExpansion(policy, input);
          assert.deepEqual(selected.options, input, 'An expansion lost its personal selection');
          return reader.expand(selected.options);
        },
      };
    },
  };
}

// Use the freshly opened page as the authority for each window, including
// references. A locator cannot donate its own page ID to another hit.
export function checkDecision(hits, index, expanded) {
  const hit = hits[index];
  let decision = hit.decision;
  if (hit.same_decision_as !== undefined) {
    const ref = hit.same_decision_as;
    assert.equal(decision, undefined);
    assert.ok(Number.isSafeInteger(ref) && ref >= 0 && ref < index);
    const owner = hits[ref];
    assert.equal(owner.same_decision_as, undefined);
    assert.equal(owner.trust_tier, hit.trust_tier);
    assert.notEqual(owner.page_id, hit.page_id);
    decision = owner.decision;
  }
  assert.equal(decision.scope, '');
  assert.ok(decision.synced_at && decision.valid_from && decision.as_of_iso);
  assert.deepEqual(expanded.decisions, [{ ...decision, page_id: hit.page_id }]);
}
