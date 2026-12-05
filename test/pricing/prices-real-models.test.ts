import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRICES } from '../../src/pricing/prices.ts';
import { resolveModel } from '../../src/pricing/resolve.ts';

test('gpt-5.6-sol (seen in real Codex logs) is priced from the official page, with the >272K tier', () => {
  const e = resolveModel('gpt-5.6-sol', BUILTIN_PRICES);
  assert.ok(e, 'priced');
  assert.equal(e.input, 5);
  assert.equal(e.output, 30);
  assert.equal(e.cacheRead, 0.5);
  assert.deepEqual(e.tiers?.map((t) => [t.aboveInputTokens, t.input, t.output]), [[272_000, 10, 45]]);
});
