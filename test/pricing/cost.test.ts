import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRICES, PRICE_TABLE_DATE, type PriceEntry } from '../../src/pricing/prices.ts';
import { costForCall, costForCallDetailed, costForTask } from '../../src/pricing/cost.ts';
import type { AssistantEvent, SessionEvent, Task, Usage } from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';

const M = 1_000_000;
const T = BUILTIN_PRICES;

function u(p: Partial<Usage>): Usage {
  return { ...emptyUsage(), ...p };
}

function close(actual: number | null, expected: number, msg?: string): void {
  assert.ok(actual !== null, msg ?? 'expected a number, got null');
  assert.ok(Math.abs(actual - expected) < 1e-9, `${msg ?? ''} expected ${expected}, got ${actual}`);
}

test('each price component, 1M tokens each, claude-opus-5-5 (4/20/5/8/0.20)', () => {
  close(costForCall('claude-opus-5-5', u({ inputTokens: M }), T), 4, 'input');
  close(costForCall('claude-opus-5-5', u({ outputTokens: M }), T), 20, 'output');
  close(costForCall('claude-opus-5-5', u({ cacheWriteTokens: M, cacheWrite5mTokens: M }), T), 5, 'cw5m');
  close(costForCall('claude-opus-5-5', u({ cacheWriteTokens: M, cacheWrite1hTokens: M }), T), 8, 'cw1h');
  close(costForCall('claude-opus-5-5', u({ cacheReadTokens: M }), T), 0.2, 'read');
});

test('fable 5.2 explicit cache-write prices and a combined call', () => {
  // 1000 in * 8 + 2000 out * 40 + 500 cw5m * 10 + 500 cw1h * 16 + 10000 read * 0.2, per 1M
  const usage = u({
    inputTokens: 1000,
    outputTokens: 2000,
    cacheWriteTokens: 1000,
    cacheWrite5mTokens: 500,
    cacheWrite1hTokens: 500,
    cacheReadTokens: 10_000,
  });
  const expected = (8000 + 80_000 + 5000 + 8000 + 2000) / M;
  close(costForCall('claude-fable-5-2', usage, T), expected);
  close(costForCall('claude-mythos-5-2', usage, T), expected);
});

test('spot-check table values', () => {
  const one = (model: string, p: Partial<Usage>) => costForCall(model, u(p), T);
  close(one('claude-fable-5-1', { cacheReadTokens: M }), 0.25);
  close(one('claude-fable-5', { cacheReadTokens: M }), 1);
  close(one('claude-fable-5-1', { cacheWriteTokens: M, cacheWrite1hTokens: M }), 20);
  close(one('claude-sonnet-5-5', { cacheReadTokens: M }), 0.1);
  close(one('claude-sonnet-5', { cacheReadTokens: M }), 0.2);
  close(one('claude-sonnet-4-6', { inputTokens: M, outputTokens: M }), 18);
  close(one('claude-haiku-4-5', { inputTokens: M, cacheWriteTokens: M, cacheWrite5mTokens: M }), 2.25);
  close(one('claude-opus-4-1-20250805', { outputTokens: M }), 75);
  close(one('claude-3-5-haiku-20241022', { inputTokens: M }), 0.8);
});

test('haiku 5.5 tier boundary at 100,000 prompt tokens (inclusive base band)', () => {
  // exactly 100,000 prompt tokens -> base band: 100k*0.10 + 1M out * 0.50
  close(costForCall('claude-haiku-5-5', u({ inputTokens: 100_000, outputTokens: M }), T), 0.01 + 0.5);
  // 100,001 -> upper band applies to the whole call, output included
  close(costForCall('claude-haiku-5-5', u({ inputTokens: 100_001, outputTokens: M }), T), (100_001 * 0.5) / M + 2.5);
  // prompt size counts cache reads and writes too: 50k in + 50,001 read crosses the line
  close(
    costForCall('claude-haiku-5-5', u({ inputTokens: 50_000, cacheReadTokens: 50_001 }), T),
    (50_000 * 0.5 + 50_001 * 0.05) / M,
  );
  close(
    costForCall('claude-haiku-5-5', u({ inputTokens: 50_000, cacheReadTokens: 50_000 }), T),
    (50_000 * 0.1 + 50_000 * 0.01) / M,
  );
});

test('sonnet 4.5 >200K tier, cache prices derived by ratio', () => {
  close(costForCall('claude-sonnet-4-5', u({ inputTokens: 200_000, outputTokens: M }), T), 0.6 + 15);
  // 200,001 tokens: input at 6, output at 22.50
  close(costForCall('claude-sonnet-4-5', u({ inputTokens: 200_001, outputTokens: M }), T), (200_001 * 6) / M + 22.5);
  // tier cache read derived: 0.30 * 6/3 = 0.60; cache write 5m 3.75 * 2 = 7.50
  close(
    costForCall('claude-sonnet-4-5', u({ inputTokens: 1, cacheReadTokens: M }), T),
    6 / M + 0.6,
  );
  close(
    costForCall('claude-sonnet-4-5', u({ cacheWriteTokens: M, cacheWrite5mTokens: M }), T),
    7.5,
  );
});

test('multiple tiers: highest threshold below prompt size wins', () => {
  const table: PriceEntry[] = [
    {
      provider: 'anthropic', model: 'claude-test-x', input: 1, output: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1,
      source: 'user-override',
      tiers: [
        { aboveInputTokens: 2000, input: 3, output: 3, cacheWrite5m: 3, cacheWrite1h: 3, cacheRead: 3 },
        { aboveInputTokens: 1000, input: 2, output: 2, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 2 },
      ],
    },
  ];
  close(costForCall('claude-test-x', u({ inputTokens: 1000 }), table), 1000 / M);
  close(costForCall('claude-test-x', u({ inputTokens: 1500 }), table), 3000 / M);
  close(costForCall('claude-test-x', u({ inputTokens: 2500 }), table), 7500 / M);
});

test('missing 5m/1h breakdown: all writes priced at 5m and flagged', () => {
  const r = costForCallDetailed('claude-opus-5-5', u({ cacheWriteTokens: M }), T);
  close(r.usd, 5);
  assert.equal(r.assumedWrite5m, true);
  const ok = costForCallDetailed('claude-opus-5-5', u({ cacheWriteTokens: M, cacheWrite1hTokens: M }), T);
  assert.equal(ok.assumedWrite5m, false);
});

test('partial breakdown: remainder at 5m, flagged inconsistent', () => {
  const r = costForCallDetailed(
    'claude-opus-5-5',
    u({ cacheWriteTokens: 2 * M, cacheWrite1hTokens: M }),
    T,
  );
  close(r.usd, 8 + 5);
  assert.equal(r.inconsistentWriteBreakdown, true);
});

test('unknown model -> null; synthetic -> 0', () => {
  assert.equal(costForCall('claude-opus-9-9', u({ inputTokens: M }), T), null);
  assert.equal(costForCall('<synthetic>', u({ inputTokens: M, outputTokens: M }), T), 0);
});

let n = 0;
function asst(model: string, usage: Usage, isSidechain = false): AssistantEvent {
  n++;
  return {
    kind: 'assistant', uuid: `u${n}`, parentUuid: null, timestamp: '2026-01-01T00:00:00.000Z', isSidechain,
    messageId: `msg_${n}`, model, text: '', toolCalls: [], usage, stopReason: 'end_turn',
  };
}
function task(events: SessionEvent[]): Task {
  return {
    id: 's#0', sessionId: 's', index: 0, prompt: 'fake', startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z', models: [], boundary: 'session_start', events,
  };
}

test('costForTask sums every assistant call including sidechains and synthetic', () => {
  const t = task([
    { kind: 'user_prompt', uuid: 'p', parentUuid: null, timestamp: '2026-01-01T00:00:00.000Z', isSidechain: false, text: 'hi', slashCommand: null },
    asst('claude-opus-5-5', u({ inputTokens: M })), // 4
    asst('claude-haiku-4-5-20251001', u({ outputTokens: M }), true), // 5 (sidechain)
    asst('<synthetic>', u({ inputTokens: M })), // 0
  ]);
  const c = costForTask(t, T);
  close(c.usd, 9);
  assert.deepEqual(c.unpricedModels, []);
  assert.equal(c.priceTableDate, PRICE_TABLE_DATE);
  assert.deepEqual(c.notes, []);
});

test('costForTask: any unpriced model -> usd null, listed once', () => {
  const t = task([
    asst('claude-opus-5-5', u({ inputTokens: M })),
    asst('claude-mystery-1', u({ inputTokens: 10 })),
    asst('claude-mystery-1', u({ inputTokens: 10 })),
    asst('another-unknown', u({ outputTokens: 1 })),
  ]);
  const c = costForTask(t, T);
  assert.equal(c.usd, null);
  assert.deepEqual(c.unpricedModels, ['another-unknown', 'claude-mystery-1']);
});

test('costForTask notes the 5m fallback', () => {
  const c = costForTask(task([asst('claude-opus-5-5', u({ cacheWriteTokens: M }))]), T);
  close(c.usd, 5);
  assert.equal(c.notes.length, 1);
  assert.match(c.notes[0] ?? '', /5-minute/);
});
