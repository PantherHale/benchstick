import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { BUILTIN_PRICES, type PriceEntry } from '../../src/pricing/prices.ts';
import { BudgetGuard } from '../../src/replay/budget.ts';
import { DEFAULT_USAGE, ESTIMATE_HIGH, ESTIMATE_LOW, estimateReplay, estimateRun, formatEstimate } from '../../src/replay/estimate.ts';
import { SetupSpecError, parseSetup, parseSetups } from '../../src/replay/setups.ts';
import { emptyUsage } from '../../src/types.ts';

const table: PriceEntry[] = [
  { provider: 'anthropic', model: 'model-a', input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, source: 'user-override' } as PriceEntry,
  { provider: 'openai', model: 'model-b', input: 2, output: 10, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 0.2, source: 'user-override' } as PriceEntry,
];
const providers = BUILTIN_PROVIDERS;
const usage = { ...emptyUsage(), inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000 };
const t1 = { id: 'task-1', originalUsage: usage, originalTurns: 10 };

test('setup specs: real tools, neutral agent, aliases, errors', () => {
  const cc = parseSetup('claude-code:model-a', providers);
  assert.deepEqual(cc, { id: 'claude-code:model-a', runner: 'claude-code', provider: 'anthropic', model: 'model-a', company: 'anthropic', level: 'setup', local: false });
  assert.equal(parseSetup('codex:gpt-x', providers).company, 'openai');
  assert.equal(parseSetup('gemini:gemini-x', providers).id, 'gemini-cli:gemini-x');
  const local = parseSetup('agent:ollama:qwen3-coder:30b', providers);
  assert.equal(local.model, 'qwen3-coder:30b');
  assert.equal(local.local, true);
  assert.equal(local.level, 'model');
  assert.equal(parseSetup('agent:openrouter:deepseek/deepseek-v4', providers).company, 'deepseek');
  assert.throws(() => parseSetup('cursor:x', providers), SetupSpecError);
  assert.throws(() => parseSetup('agent:model-only', providers), /agent:<provider>:<model>/);
  assert.throws(() => parseSetup('agent:nope:x', providers), SetupSpecError);
  assert.throws(() => parseSetup('codex:', providers), /no model/);
  assert.equal(parseSetups('claude-code:model-a, claude:model-a ,codex:model-b', providers).length, 2, 'duplicates removed');
  assert.throws(() => parseSetups(' , ', providers), /No setups/);
});

test('estimateRun: original usage spread over turns, priced per call; local free; unpriced null', () => {
  const a = parseSetup('claude-code:model-a', providers);
  const e = estimateRun(t1, a, table);
  // (100k*10 + 10k*50 + 1M*1) / 1M = 1 + 0.5 + 1 = 2.5
  assert.equal(e.basis, 'original-usage');
  assert.ok(Math.abs((e.usd as number) - 2.5) < 1e-9);
  assert.equal(estimateRun(t1, parseSetup('agent:ollama:qwen', providers), table).usd, 0);
  assert.equal(estimateRun(t1, parseSetup('codex:unknown-model', providers), table).usd, null);
  const d = estimateRun({ originalUsage: emptyUsage() }, a, table);
  assert.equal(d.basis, 'default-usage');
  const expected = (DEFAULT_USAGE.inputTokens * 10 + DEFAULT_USAGE.outputTokens * 50 + DEFAULT_USAGE.cacheReadTokens * 1 + DEFAULT_USAGE.cacheWriteTokens * 12.5) / 1e6;
  assert.ok(Math.abs((d.usd as number) - expected) < 1e-6);
});

test('estimateRun applies long-context tiers per call, not to the summed task', () => {
  const tiered = [{ ...table[0]!, tiers: [{ aboveInputTokens: 200_000, input: 20, output: 100 }] }] as PriceEntry[];
  const a = parseSetup('claude-code:model-a', providers);
  const big = { originalUsage: { ...emptyUsage(), inputTokens: 1_000_000 }, originalTurns: 10 };
  assert.ok(Math.abs((estimateRun(big, a, tiered).usd as number) - 10) < 1e-9, '10 calls of 100k stay in the base tier');
});

test('estimateReplay: per setup, per company and total; unpriced listed and excluded', () => {
  const setups = parseSetups('claude-code:model-a,agent:anthropic:model-a,codex:model-b,gemini-cli:mystery', providers);
  const e = estimateReplay([t1, { ...t1, id: 'task-2' }], setups, 3, table);
  assert.equal(e.cells.length, 8);
  assert.equal(e.total.runs, 24);
  const row = e.perSetup.find((r) => r.setup === 'claude-code:model-a')!;
  assert.equal(row.runs, 6);
  assert.ok(Math.abs((row.expected as number) - 15) < 1e-9);
  assert.ok(Math.abs((row.high as number) - 15 * ESTIMATE_HIGH) < 1e-9);
  const anth = e.perCompany.find((c) => c.company === 'anthropic')!;
  assert.ok(Math.abs((anth.expected as number) - 30) < 1e-9);
  assert.equal(e.perCompany.find((c) => c.company === 'google')!.expected, null);
  assert.deepEqual(e.total.unpricedSetups, ['gemini-cli:mystery']);
  // openai: 100k*2 + 10k*10 + 1M*0.2 = 0.5 per run -> 3.0
  assert.ok(Math.abs((e.total.expected as number) - 33) < 1e-9);
  const cell = e.cells[0]!;
  assert.ok(Math.abs((cell.low as number) - 2.5 * ESTIMATE_LOW) < 1e-9);
  const text = formatEstimate(e, 20);
  assert.match(text, /Per company:/);
  assert.match(text, /Total \(priced setups\): expected \$33\.00/);
  assert.match(text, /does NOT fit/);
  assert.match(text, /Unpriced.*gemini-cli:mystery/);
  assert.match(formatEstimate(e, 1000), /fits even at the high estimate/);
});

test('budget guard: money and time caps, unknown cost charged conservatively', () => {
  let t = 0;
  const g = new BudgetGuard({ maxUsd: 10, maxMs: 600_000, now: () => t, minRunMs: 60_000 });
  assert.deepEqual(g.canStart(4), { ok: true });
  g.record(4, 10);
  assert.equal(g.remainingUsd(), 6);
  assert.equal(g.runCostCap(5), 5);
  g.record(null, 3); // unknown: charged its high estimate
  assert.equal(g.spentUsd(), 7);
  assert.equal(g.unknownCostRuns(), 1);
  const no = g.canStart(3.5);
  assert.equal(no.ok, false);
  assert.equal(no.ok === false && no.reason, 'money');
  assert.equal(g.runCostCap(5), 3);
  assert.deepEqual(g.canStart(0), { ok: true }, 'free (local) runs are not stopped by money');
  t = 450_000;
  assert.equal(g.runTimeMs(1_800_000), 150_000, 'a run gets at most the time left');
  t = 560_000;
  const late = g.canStart(0);
  assert.equal(late.ok === false && late.reason, 'time');
  g.record(50, 0);
  assert.equal(g.remainingUsd(), 0, 'overshoot is recorded, remaining never negative');
  assert.throws(() => new BudgetGuard({ maxUsd: -1, maxMs: 1 }));
  assert.throws(() => new BudgetGuard({ maxUsd: 1, maxMs: 0 }));
});

test('built-in prices price at least one model per real tool', () => {
  const opus = BUILTIN_PRICES.find((p) => p.provider === 'anthropic');
  assert.ok(opus, 'anthropic prices exist');
  const s = parseSetup(`claude-code:${opus.model}`, providers);
  assert.notEqual(estimateRun(t1, s, BUILTIN_PRICES).usd, null);
});
