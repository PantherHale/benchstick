import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PRICES } from '../../src/pricing/prices.ts';
import { loadPriceOverrides, mergePriceTables, PriceOverrideError, defaultOverridesPath } from '../../src/pricing/overrides.ts';
import { resolveModel } from '../../src/pricing/resolve.ts';
import { costForCall } from '../../src/pricing/cost.ts';
import { emptyUsage } from '../../src/types.ts';

const dir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'fixtures', 'pricing');
const fx = (name: string) => join(dir, name);

test('missing file -> []', () => {
  assert.deepEqual(loadPriceOverrides(fx('does-not-exist.json')), []);
});

test('default path is ~/.benchstick/prices.json', () => {
  assert.match(defaultOverridesPath(), /\.benchstick[\\/]prices\.json$/);
});

test('valid file loads with source user-override', () => {
  const o = loadPriceOverrides(fx('valid-overrides.json'));
  assert.equal(o.length, 2);
  assert.ok(o.every((e) => e.source === 'user-override' && e.provider === 'anthropic'));
  assert.equal(o[1]?.tiers?.[0]?.cacheRead, 7);
});

test('wrapped { models: [...] } form loads', () => {
  const o = loadPriceOverrides(fx('wrapped-overrides.json'));
  assert.equal(o[0]?.model, 'claude-sonnet-5-5');
});

test('overrides win by model id; others kept', () => {
  const merged = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(fx('valid-overrides.json')));
  assert.equal(merged.length, BUILTIN_PRICES.length + 1);
  const opus = resolveModel('us.anthropic.claude-opus-5-5', merged);
  assert.equal(opus?.source, 'user-override');
  assert.equal(costForCall('claude-opus-5-5', { ...emptyUsage(), inputTokens: 1_000_000 }, merged), 1);
  // untouched built-in still there
  assert.equal(resolveModel('claude-sonnet-5-5', merged)?.source, 'anthropic-reference-2026-11-03');
  // new model + alias
  assert.equal(resolveModel('example-model-alias', merged)?.model, 'claude-example-9');
  // builtin table not mutated
  assert.equal(resolveModel('claude-opus-5-5', BUILTIN_PRICES)?.input, 4);
});

test('invalid override files throw clear errors', () => {
  const cases: Array<[string, RegExp]> = [
    ['invalid-negative.json', /models\[0\]\.input must be a non-negative finite number/],
    ['invalid-unknown-key.json', /unknown field "cache_read"/],
    ['invalid-string-price.json', /models\[0\]\.input must be a non-negative finite number \(got "1"\)/],
    ['invalid-missing-field.json', /models\[0\]\.cacheWrite5m must be/],
    ['invalid-tier.json', /models\[0\]\.tiers\[0\]\.input must be a non-negative finite number/],
    ['invalid-shape.json', /expected a JSON array/],
    ['invalid-json.json', /not valid JSON/],
  ];
  for (const [file, re] of cases) {
    assert.throws(
      () => loadPriceOverrides(fx(file)),
      (err: unknown) => err instanceof PriceOverrideError && re.test(err.message) && err.message.includes(file),
      file,
    );
  }
});
