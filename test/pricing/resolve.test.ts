import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRICES } from '../../src/pricing/prices.ts';
import { normalizeModelId, resolveModel } from '../../src/pricing/resolve.ts';

const cases: Array<[string, string]> = [
  ['claude-opus-5-5', 'claude-opus-5-5'],
  ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5'],
  ['claude-opus-4-1-20250805', 'claude-opus-4-1'],
  ['anthropic.claude-opus-5-5', 'claude-opus-5-5'],
  ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5'],
  ['eu.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'],
  ['global.anthropic.claude-fable-5-2', 'claude-fable-5-2'],
  ['apac.anthropic.claude-sonnet-4-20250514-v1:0', 'claude-sonnet-4'],
  ['anthropic.claude-3-5-haiku-20241022-v1:0', 'claude-3-5-haiku'],
  ['claude-opus-4-5@20251101', 'claude-opus-4-5'],
  ['claude-3-7-sonnet@20250219', 'claude-3-7-sonnet'],
  ['claude-opus-5-5[1m]', 'claude-opus-5-5'],
  ['claude-sonnet-4-5-20250929[1m]', 'claude-sonnet-4-5'],
  ['  Claude-Opus-5-5  ', 'claude-opus-5-5'],
  ['claude-3-7-sonnet-latest', 'claude-3-7-sonnet'],
  ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-1-20250805-v1:0', 'claude-opus-4-1'],
  ['projects/example/locations/global/publishers/anthropic/models/claude-opus-4-5@20251101', 'claude-opus-4-5'],
];

test('normalizeModelId strips packaging (table-driven)', () => {
  for (const [raw, want] of cases) {
    assert.equal(normalizeModelId(raw), want, raw);
  }
});

test('resolveModel finds the right entry for every real-log form', () => {
  for (const [raw, want] of cases) {
    const e = resolveModel(raw, BUILTIN_PRICES);
    assert.ok(e, `no entry for ${raw}`);
    assert.equal(e.model, want, raw);
  }
});

test('aliases resolve', () => {
  assert.equal(resolveModel('claude-opus-4-0', BUILTIN_PRICES)?.model, 'claude-opus-4');
  assert.equal(resolveModel('claude-sonnet-4-0', BUILTIN_PRICES)?.model, 'claude-sonnet-4');
});

test('no cross-family or prefix guessing: unknown models return null', () => {
  for (const id of [
    'claude-opus-9-9',
    'claude-sonnet-4-7',
    'claude-opus-5-5-fast',
    'claude-3-5-sonnet-20241022',
    'claude-instant-1',
    'claude',
    'gpt-7', // P2 prices gpt-5; an unknown future id must still be null
    'gpt-6.2',
    'gemini-3',
    'opus',
    '',
    '<synthetic>',
  ]) {
    assert.equal(resolveModel(id, BUILTIN_PRICES), null, id);
  }
});

test('claude-opus-4 does not swallow claude-opus-4-1 and vice versa', () => {
  assert.equal(resolveModel('claude-opus-4-20250514', BUILTIN_PRICES)?.model, 'claude-opus-4');
  assert.equal(resolveModel('claude-opus-4-1', BUILTIN_PRICES)?.model, 'claude-opus-4-1');
});

test('table entries are internally sane', () => {
  const ids = new Set<string>();
  for (const e of BUILTIN_PRICES) {
    assert.ok(!ids.has(e.model), `duplicate ${e.model}`);
    ids.add(e.model);
    assert.equal(normalizeModelId(e.model), e.model, 'canonical ids are already normalized');
    for (const v of [e.input, e.output, e.cacheWrite5m, e.cacheWrite1h, e.cacheRead]) {
      assert.ok(Number.isFinite(v) && v >= 0);
    }
    if (e.source === 'unverified-memory') assert.match(e.note ?? '', /verify/);
  }
});
