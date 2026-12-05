import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_PRICES,
  PRICE_TABLE_DATE,
  PROVIDER_PRICE_DATES,
  priceTableStatus,
} from '../../src/pricing/prices.ts';
import { normalizeModelId, resolveModel } from '../../src/pricing/resolve.ts';
import { costForCall } from '../../src/pricing/cost.ts';
import { mergePriceTables, parsePriceOverrides, PriceOverrideError } from '../../src/pricing/overrides.ts';
import { emptyUsage } from '../../src/types.ts';

const M = 1_000_000;

test('every company in the table has a "last checked" date and a known source', () => {
  const allowed = new Set([
    'anthropic-reference-2026-11-03',
    'official-page-2026-12-02',
    'secondary-source-2026-12-02',
    'unverified-memory',
  ]);
  for (const e of BUILTIN_PRICES) {
    assert.ok(PROVIDER_PRICE_DATES[e.provider], `${e.model}: no date for provider ${e.provider}`);
    assert.ok(allowed.has(e.source), `${e.model}: source ${e.source}`);
  }
  for (const p of ['anthropic', 'openai', 'google', 'xai']) {
    assert.ok(BUILTIN_PRICES.some((e) => e.provider === p), `no ${p} prices`);
  }
  assert.match(PRICE_TABLE_DATE, /^\d{4}-\d{2}-\d{2}$/);
});

test('non-Anthropic entries bill cache writes as plain input', () => {
  for (const e of BUILTIN_PRICES.filter((x) => x.provider !== 'anthropic')) {
    assert.equal(e.cacheWrite5m, e.input, e.model);
    assert.equal(e.cacheWrite1h, e.input, e.model);
    assert.ok(e.cacheRead <= e.input, `${e.model}: cached input dearer than input`);
  }
});

test('model ids from routers and SDKs resolve to the company entry', () => {
  const cases: Array<[string, string]> = [
    ['gpt-6.2-sol', 'gpt-6.2-sol'],
    ['openai/gpt-6.2-sol', 'gpt-6.2-sol'],
    ['models/gemini-2.5-pro', 'gemini-2.5-pro'],
    ['google/gemini-3.1-pro-preview', 'gemini-3.1-pro-preview'],
    ['gemini-3.1-pro-preview-customtools', 'gemini-3.1-pro-preview'],
    ['x-ai/grok-4.7', 'grok-4.7'],
    ['anthropic/claude-opus-4.5', 'claude-opus-4-5'],
    ['anthropic/claude-sonnet-5.5', 'claude-sonnet-5-5'],
  ];
  for (const [raw, model] of cases) assert.equal(resolveModel(raw, BUILTIN_PRICES)?.model, model, raw);
  // dots are only rewritten for Claude ids
  assert.equal(normalizeModelId('gpt-5.4-mini'), 'gpt-5.4-mini');
  assert.equal(normalizeModelId('anthropic/claude-haiku-4.5'), 'claude-haiku-4-5');
});

test('OpenAI cost: uncached input + cached input + output', () => {
  const usage = { ...emptyUsage(), inputTokens: 90_000, cacheReadTokens: 10_000, outputTokens: 100_000 };
  // gpt-6.2-sol: 2 / 0.10 cached / 10 (prompt 100K, below the 272K tier)
  const usd = costForCall('gpt-6.2-sol', usage, BUILTIN_PRICES);
  assert.ok(usd !== null);
  assert.ok(Math.abs(usd - (0.09 * 2 + 0.01 * 0.1 + 0.1 * 10)) < 1e-9);
});

test('Gemini long-context tier applies above 200K prompt tokens', () => {
  const small = { ...emptyUsage(), inputTokens: 200_000, outputTokens: M };
  const big = { ...emptyUsage(), inputTokens: 200_001, outputTokens: M };
  assert.ok(Math.abs((costForCall('gemini-2.5-pro', small, BUILTIN_PRICES) ?? 0) - (0.2 * 1.25 + 10)) < 1e-9);
  assert.ok(Math.abs((costForCall('gemini-2.5-pro', big, BUILTIN_PRICES) ?? 0) - ((200_001 / M) * 2.5 + 15)) < 1e-9);
});

test('xAI long-context tier applies AT 200K prompt tokens', () => {
  const at = { ...emptyUsage(), inputTokens: 200_000 };
  const below = { ...emptyUsage(), inputTokens: 199_999 };
  assert.ok(Math.abs((costForCall('grok-4.7', at, BUILTIN_PRICES) ?? 0) - 0.2 * 4) < 1e-9);
  assert.ok(Math.abs((costForCall('grok-4.7', below, BUILTIN_PRICES) ?? 0) - (199_999 / M) * 2) < 1e-9);
});

test('OpenAI long-context tier derives the cached price by ratio', () => {
  const u = { ...emptyUsage(), inputTokens: 300_000, cacheReadTokens: M };
  // gpt-6.2-astra base 8 / 0.4 cached; tier input 16 => cached 0.8
  const usd = costForCall('gpt-6.2-astra', u, BUILTIN_PRICES) ?? 0;
  assert.ok(Math.abs(usd - (0.3 * 16 + 0.8)) < 1e-9);
});

test('unknown companies are unpriced, never guessed', () => {
  for (const id of ['deepseek-chat', 'deepseek/deepseek-v4', 'mistral-large-latest', 'kimi-k3', 'qwen3-coder:30b', 'gpt-oss:20b']) {
    assert.equal(resolveModel(id, BUILTIN_PRICES), null, id);
  }
});

test('overrides: non-Anthropic provider may omit cache-write prices and use cachedInput', () => {
  const o = parsePriceOverrides([
    { provider: 'deepseek', model: 'deepseek-chat', input: 0.28, cachedInput: 0.028, output: 0.42, note: 'my check' },
  ]);
  assert.equal(o[0]?.provider, 'deepseek');
  assert.equal(o[0]?.cacheWrite5m, 0.28);
  assert.equal(o[0]?.cacheRead, 0.028);
  const table = mergePriceTables(BUILTIN_PRICES, o);
  const usd = costForCall('deepseek/deepseek-chat', { ...emptyUsage(), inputTokens: M, outputTokens: M }, table);
  assert.ok(usd !== null && Math.abs(usd - 0.7) < 1e-9);
});

test('overrides: Anthropic entries still require every cache price; bad provider ids rejected', () => {
  assert.throws(() => parsePriceOverrides([{ model: 'claude-x', input: 1, output: 1, cacheRead: 0.1 }]), /cacheWrite5m must be/);
  assert.throws(
    () => parsePriceOverrides([{ model: 'claude-x', input: 1, output: 1, cachedInput: 0.1, cacheWrite5m: 1, cacheWrite1h: 1 }]),
    /cachedInput is for non-Anthropic/,
  );
  assert.throws(() => parsePriceOverrides([{ provider: 'Open AI', model: 'x', input: 1, output: 1, cacheRead: 0 }]), PriceOverrideError);
  assert.throws(
    () => parsePriceOverrides([{ provider: 'openai', model: 'x', input: 1, output: 1, cacheRead: 0, cachedInput: 0 }]),
    /both "cachedInput" and "cacheRead"/,
  );
});

test('priceTableStatus flags stale providers', () => {
  const fresh = priceTableStatus(BUILTIN_PRICES, new Date('2026-12-10T00:00:00Z'));
  const openai = fresh.find((s) => s.provider === 'openai');
  assert.equal(openai?.lastChecked, '2026-12-02');
  assert.equal(openai?.ageDays, 8);
  assert.equal(openai?.stale, false);
  assert.ok((openai?.models ?? 0) > 5);
  const later = priceTableStatus(BUILTIN_PRICES, new Date('2027-03-01T00:00:00Z'));
  assert.ok(later.every((s) => s.stale));
  // user overrides are not counted as built-in models
  const withUser = priceTableStatus(
    mergePriceTables(BUILTIN_PRICES, parsePriceOverrides([{ provider: 'zeta', model: 'z-1', input: 1, output: 1, cacheRead: 0 }])),
    new Date('2026-12-10T00:00:00Z'),
  );
  assert.equal(withUser.find((s) => s.provider === 'zeta'), undefined);
});
