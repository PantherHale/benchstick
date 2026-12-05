import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_TASKS_FOR_COMPARISON,
  buildProjectRows,
  buildSetupRows,
  median,
  primaryModel,
  summarizeProjects,
  summarizeSetups,
} from '../../src/report/aggregate.ts';
import { assistantEvent, many, promptEvent, scored, task } from '../helpers/scored-task.ts';

test('primaryModel: main-chain model with most output tokens wins', () => {
  const t = task({
    events: [
      promptEvent('do it'),
      assistantEvent('claude-sonnet-4-5', 300),
      assistantEvent('claude-haiku-4-5', 200),
      assistantEvent('claude-haiku-4-5', 200), // haiku total 400 > sonnet 300
    ],
  });
  assert.equal(primaryModel(t), 'claude-haiku-4-5');
});

test('primaryModel: sidechain (subagent) models do not define the setup', () => {
  const t = task({
    events: [
      promptEvent('do it'),
      assistantEvent('claude-opus-4-5', 50),
      assistantEvent('claude-haiku-4-5', 5000, { sidechain: true }),
      assistantEvent('claude-haiku-4-5', 5000, { sidechain: true }),
    ],
  });
  assert.equal(primaryModel(t), 'claude-opus-4-5');
});

test('primaryModel: <synthetic> ignored; none → unknown', () => {
  assert.equal(primaryModel(task({ events: [promptEvent('x'), assistantEvent('<synthetic>', 999), assistantEvent('m1', 0)] })), 'm1');
  assert.equal(primaryModel(task({ events: [promptEvent('x'), assistantEvent('<synthetic>', 999)] })), 'unknown');
  assert.equal(primaryModel(task({ events: [promptEvent('x')] })), 'unknown');
  assert.equal(primaryModel(task({ events: [promptEvent('x'), assistantEvent('m-side', 10, { sidechain: true })] })), 'unknown');
});

test('median: odd, even, empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test('summarizeSetups: per-task rates, failure ratio, medians, totals', () => {
  const tasks = [
    scored({ model: 'model-a', usd: 1, signals: { corrections: 2, interrupts: 0, toolCalls: 10, toolFailures: 1, reworkEdits: 0, durationMs: 1000, assistantTurns: 3 } }),
    scored({ model: 'model-a', usd: 3, signals: { corrections: 0, interrupts: 1, toolCalls: 0, toolFailures: 0, reworkEdits: 3, durationMs: 3000, assistantTurns: 5 } }),
    scored({ model: 'model-a', usd: null, signals: { corrections: 1, interrupts: 1, toolCalls: 10, toolFailures: 4, reworkEdits: 0, durationMs: 2000, assistantTurns: 4 } }),
    scored({ model: 'model-a', usd: 2, signals: { corrections: 0, interrupts: 0, toolCalls: 0, toolFailures: 0, reworkEdits: 0, durationMs: 4000, assistantTurns: 6 } }),
    scored({ model: 'model-b', usd: 0.5 }),
  ];
  const [a, b] = summarizeSetups(tasks);
  assert.ok(a && b);
  assert.equal(a.setup, 'claude-code + model-a');
  assert.equal(a.tool, 'claude-code');
  assert.equal(a.model, 'model-a');
  assert.equal(a.tasks, 4);
  assert.equal(a.correctionRate, 0.5); // 2 of 4 tasks with >=1 correction (not 3/4 corrections count)
  assert.equal(a.interruptRate, 0.5);
  assert.equal(a.toolFailureRate, 5 / 20); // total failures / total calls
  assert.equal(a.reworkRate, 0.25);
  assert.equal(a.medianCostUsd, 2); // null-cost task ignored: median of 1,3,2
  assert.equal(a.totalCostUsd, 6);
  assert.equal(a.medianDurationMs, 2500);
  assert.equal(a.medianTurns, 4.5);
  assert.equal(b.setup, 'claude-code + model-b');
  assert.equal(b.tasks, 1);
  assert.equal(b.toolFailureRate, 0); // no calls → 0
});

test('summarizeSetups: all-null cost → null median and total', () => {
  const [s] = summarizeSetups([scored({ model: 'X', usd: null }), scored({ model: 'X', usd: null })]);
  assert.equal(s?.medianCostUsd, null);
  assert.equal(s?.totalCostUsd, null);
});

test('summarizeSetups: zero-cost tasks are priced, not null', () => {
  const [s] = summarizeSetups([scored({ model: 'X', usd: 0 })]);
  assert.equal(s?.medianCostUsd, 0);
  assert.equal(s?.totalCostUsd, 0);
});

test('summarizeSetups: sorted by tasks desc; setup = tool + primary model (subagent ignored)', () => {
  const tasks = [
    ...many(2, { model: 'small' }),
    ...many(5, { model: 'big' }),
    scored({ events: [promptEvent('x'), assistantEvent('big', 10), assistantEvent('small', 10_000, { sidechain: true })] }),
  ];
  const out = summarizeSetups(tasks);
  assert.deepEqual(out.map((s) => [s.setup, s.tasks]), [
    ['claude-code + big', 6],
    ['claude-code + small', 2],
  ]);
  assert.deepEqual(summarizeSetups([]), []);
});

test('20-task threshold: 19 insufficient, 20 enough', () => {
  assert.equal(MIN_TASKS_FOR_COMPARISON, 20);
  const rows = buildSetupRows([...many(19, { model: 'few' }), ...many(20, { model: 'enough' })]);
  const byModel = Object.fromEntries(rows.map((r) => [r.summary.model, r]));
  assert.equal(byModel['few']?.enoughData, false);
  assert.equal(byModel['enough']?.enoughData, true);
});

test('buildSetupRows counts unpriced tasks', () => {
  const rows = buildSetupRows([scored({ model: 'm', usd: null }), scored({ model: 'm', usd: 1 })]);
  assert.equal(rows[0]?.unpricedTasks, 1);
  assert.equal(rows[0]?.summary.totalCostUsd, 1);
});

test('summarizeProjects: per project, per setup; null project kept', () => {
  const tasks = [
    ...many(3, { model: 'model-a', projectPath: '/p/one' }),
    scored({ model: 'model-b', projectPath: '/p/one' }),
    scored({ model: 'model-a', projectPath: '/p/two' }),
    scored({ model: 'model-a', projectPath: null }),
  ];
  const out = summarizeProjects(tasks);
  assert.equal(out[0]?.projectPath, '/p/one');
  assert.equal(out[0]?.tasks, 4);
  assert.deepEqual(out[0]?.setups.map((s) => [s.model, s.tasks]), [['model-a', 3], ['model-b', 1]]);
  assert.ok(out.some((p) => p.projectPath === null && p.tasks === 1));
  assert.equal(out.length, 3);
  // Threshold applies inside a project too.
  const rows = buildProjectRows([...many(25, { model: 'model-a', projectPath: '/p/one' }), ...many(5, { model: 'model-a', projectPath: '/p/two' })]);
  assert.equal(rows.find((p) => p.projectPath === '/p/one')?.setups[0]?.enoughData, true);
  assert.equal(rows.find((p) => p.projectPath === '/p/two')?.setups[0]?.enoughData, false);
});

test('primaryModel groups dated and cloud-prefixed ids under the canonical model', () => {
  const dated = scored({ model: 'claude-sonnet-4-5-20250929' });
  const bedrock = scored({ model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' });
  assert.equal(primaryModel(dated.task), 'claude-sonnet-4-5');
  assert.equal(primaryModel(bedrock.task), 'claude-sonnet-4-5');
});
