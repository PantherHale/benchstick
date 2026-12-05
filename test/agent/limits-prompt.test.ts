import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  AGENT_PROMPT_VERSION,
  LimitsError,
  NEUTRAL_LIMITS,
  NEUTRAL_SYSTEM_PROMPT,
  limitsHash,
  promptHash,
  withLimitOverrides,
} from '../../src/agent/index.ts';

test('prompt is fixed, versioned, hashed and vendor-neutral', () => {
  assert.match(AGENT_PROMPT_VERSION, /\S/);
  assert.equal(promptHash(), createHash('sha256').update(NEUTRAL_SYSTEM_PROMPT).digest('hex'));
  assert.match(promptHash(), /^[0-9a-f]{64}$/);
  for (const vendor of ['claude', 'anthropic', 'openai', 'gpt', 'gemini', 'google', 'llama', 'meta', 'mistral', 'grok', 'xai', 'deepseek', 'qwen', 'ollama']) {
    assert.ok(!new RegExp(`\\b${vendor}\\b`, 'i').test(NEUTRAL_SYSTEM_PROMPT), `prompt mentions ${vendor}`);
  }
  for (const tool of ['read_file', 'edit_file', 'bash', 'search']) assert.ok(NEUTRAL_SYSTEM_PROMPT.includes(tool));
});

test('NEUTRAL_LIMITS defaults are frozen', () => {
  assert.equal(NEUTRAL_LIMITS.maxTurns, 50);
  assert.equal(NEUTRAL_LIMITS.maxCostUsd, 5);
  assert.equal(NEUTRAL_LIMITS.wallTimeMs, 30 * 60 * 1000);
  assert.ok(Object.isFrozen(NEUTRAL_LIMITS));
});

test('withLimitOverrides merges and validates', () => {
  const l = withLimitOverrides({ maxTurns: 10, maxCostUsd: 0.5 });
  assert.equal(l.maxTurns, 10);
  assert.equal(l.maxCostUsd, 0.5);
  assert.equal(l.readMaxLines, NEUTRAL_LIMITS.readMaxLines);
  assert.ok(Object.isFrozen(l));
  assert.deepEqual(withLimitOverrides(), { ...NEUTRAL_LIMITS });
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => withLimitOverrides({ maxCostUsd: bad }), LimitsError);
  }
  assert.throws(() => withLimitOverrides({ maxTurns: 2.5 }), /whole number/);
  assert.throws(() => withLimitOverrides({ maxTurns: '5' as unknown as number }), LimitsError);
  assert.throws(() => withLimitOverrides({ bogus: 1 } as never), /Unknown agent limit/);
});

test('limitsHash depends on values, not key order', () => {
  const a = limitsHash(NEUTRAL_LIMITS);
  const reordered = Object.fromEntries(Object.entries(NEUTRAL_LIMITS).reverse()) as typeof NEUTRAL_LIMITS;
  assert.equal(limitsHash(reordered), a);
  assert.notEqual(limitsHash(withLimitOverrides({ maxTurns: 49 })), a);
});
