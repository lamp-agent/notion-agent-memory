import assert from 'node:assert/strict';
import { scoringCopy } from './bench-pins.mjs';
import { buildStore, observe, options, runnerDigest, sha } from './evidence-utils.mjs';

// Use the production compact response for both scoring and byte accounting.
// Only the non-enumerable block locators needed by the scorer are reconstructed.
async function observeCompact({ engine, positions }, query) {
  const request = { query, ...options, pin_sources: 'compact' };
  const start = performance.now();
  const response = await engine.recall(request);
  const ms = performance.now() - start;
  const wire = JSON.stringify(response);
  const replay = {
    async recall(input) {
      assert.deepEqual(input, { query, ...options });
      return scoringCopy(wire, 'compact');
    },
  };
  const result = await observe({ engine: replay, positions }, query);
  assert.equal(result.responseSha256, sha(wire));
  return { ...result, ms };
}

export function evidenceFormat(flags) {
  if (flags.length === 0) return { buildStore, observe, options };
  if (flags.length !== 1 || flags[0] !== '--compact')
    throw new Error('Expected only an optional --compact after the input files');
  return {
    buildStore,
    observe: observeCompact,
    options: Object.freeze({ ...options, pin_sources: 'compact' }),
  };
}

export function evidenceDigest(entry) {
  const sources = [entry, import.meta.url, new URL('./bench-pins.mjs', import.meta.url)];
  return sha(JSON.stringify(sources.map(runnerDigest)));
}
