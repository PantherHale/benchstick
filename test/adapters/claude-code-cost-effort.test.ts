import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeCodeLines } from '../../src/adapters/logs/claude-code.ts';
import type { AssistantEvent } from '../../src/types.ts';

const SID = 's-cost';
const line = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: SID, ...o });

const user = (uuid: string, ts: string, text: string): string =>
  line({ type: 'user', uuid, parentUuid: null, timestamp: ts, turnOrigin: 'human', message: { role: 'user', content: text } });
const reply = (id: string, ts: string, model = 'claude-opus-5-5'): string =>
  line({ type: 'assistant', uuid: `a-${id}`, parentUuid: null, timestamp: ts, message: { id, role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } } });
const apiRequest = (ts: string, effort: string, agentId?: string): string =>
  line({ type: 'api-request', id: `r-${ts}`, timestamp: ts, querySource: agentId ? 'agent:builtin:Explore' : 'sdk', ...(agentId && { agentId }), params: { model: 'claude-opus-5-5', output_config: { effort } } });
const costState = (total: number, startTime: number, unknown = false): string =>
  line({ type: 'cost-state', totalCostUSD: total, startTime, modelUsage: {}, hasUnknownModelCost: unknown });

test('the tool\'s own total is one window per run: from the run\'s start to the last entry before its latest total', () => {
  const run1 = Date.parse('2026-12-01T09:59:00Z');
  const run2 = Date.parse('2026-12-01T11:00:00Z');
  const [s] = parseClaudeCodeLines(
    [
      user('u1', '2026-12-01T10:00:00Z', 'fix it'),
      reply('m1', '2026-12-01T10:00:05Z'),
      costState(0.2, run1),
      reply('m2', '2026-12-01T10:30:00Z'),
      costState(0.5, run1),
      reply('m3', '2026-12-01T10:45:00Z'),
      user('u2', '2026-12-01T11:01:00Z', 'more'),
      reply('m4', '2026-12-01T11:01:05Z'),
      costState(0.3, run2),
    ],
    '/p/s-cost.jsonl',
  );
  assert.ok(s);
  assert.deepEqual(s.toolCost, [
    { usd: 0.5, from: '2026-12-01T09:59:00.000Z', to: '2026-12-01T10:30:00Z' },
    { usd: 0.3, from: '2026-12-01T11:00:00.000Z', to: '2026-12-01T11:01:05Z' },
  ]);
  assert.deepEqual(s.warnings, [], 'cost-state and api-request stay silent bookkeeping');
});

test('a run that made no calls in its window (the session was only reopened) gives an empty window, not a $0 total for the whole session', () => {
  const [s] = parseClaudeCodeLines(
    [user('u1', '2026-12-01T10:00:00Z', 'x'), reply('m1', '2026-12-01T10:00:05Z'), costState(0, Date.parse('2026-12-05T00:00:00Z'))],
    '/p/d.jsonl',
  );
  assert.equal(s?.toolCost, undefined);
});

test('no tool cost when the tool itself did not know a model\'s price, or wrote no total', () => {
  const [unknown] = parseClaudeCodeLines([user('u1', '2026-12-01T10:00:00Z', 'x'), reply('m1', '2026-12-01T10:00:05Z'), costState(0.5, 1, true)], '/p/a.jsonl');
  const [none] = parseClaudeCodeLines([user('u1', '2026-12-01T10:00:00Z', 'x'), reply('m1', '2026-12-01T10:00:05Z')], '/p/b.jsonl');
  assert.equal(unknown?.toolCost, undefined);
  assert.equal(none?.toolCost, undefined);
});

test('each reply carries the effort of the main-thread request just before it; subagent requests do not count', () => {
  const [s] = parseClaudeCodeLines(
    [
      user('u1', '2026-12-01T10:00:00Z', 'plan it'),
      apiRequest('2026-12-01T10:00:01Z', 'high'),
      reply('m1', '2026-12-01T10:00:05Z'),
      apiRequest('2026-12-01T10:00:06Z', 'low', 'agent-1'),
      reply('m2', '2026-12-01T10:00:09Z'),
      apiRequest('2026-12-01T10:01:00Z', 'medium'),
      reply('m3', '2026-12-01T10:01:04Z'),
    ],
    '/p/s-cost.jsonl',
  );
  const efforts = (s?.events ?? []).filter((e): e is AssistantEvent => e.kind === 'assistant').map((e) => e.effort ?? null);
  assert.deepEqual(efforts, ['high', 'high', 'medium']);
});

test('replies before any logged request have no effort (older logs)', () => {
  const [s] = parseClaudeCodeLines([user('u1', '2026-12-01T10:00:00Z', 'x'), reply('m1', '2026-12-01T10:00:05Z')], '/p/c.jsonl');
  const a = s?.events.find((e): e is AssistantEvent => e.kind === 'assistant');
  assert.equal(a?.effort, undefined);
});
