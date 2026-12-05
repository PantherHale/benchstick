import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSubagents, extraUsd, subagentCostShare, subagentKinds, subagentSection, subagentSpend, usesSubagents, verdict } from '../../src/report/subagents.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import type { AssistantEvent, ToolCall } from '../../src/types.ts';
import { assistantEvent, promptEvent, scored, usage } from '../helpers/scored-task.ts';

const SONNET = 'claude-sonnet-5-5';

function agentCall(type?: string): ToolCall {
  return { id: `a${Math.random()}`, name: 'Agent', input: type ? { subagent_type: type, prompt: 'x' } : { prompt: 'x' }, filesWritten: [] } as unknown as ToolCall;
}

/** A large UI task; with subagents, one Agent call plus a subagent reply costing as much as the main one. */
function ui(o: { sub: boolean; usd: number; corrections?: number; type?: string }): ScoredTask {
  const main: AssistantEvent = { ...assistantEvent(SONNET, 1000), usage: usage(1000), toolCalls: o.sub ? [agentCall(o.type)] : [] };
  const side: AssistantEvent = { ...assistantEvent(SONNET, 1000, { sidechain: true }), usage: usage(1000) };
  const t = scored({ events: [promptEvent('build the settings page'), main, ...(o.sub ? [side] : [])], usd: o.usd, signals: { corrections: o.corrections ?? 0 } });
  return { ...t, truth: { classification: { type: 'ui', band: 'large', confidence: 'high', language: 'en', filesWritten: 6, linesAdded: 400, reasons: [] }, violations: [], survival: null } };
}

const range = (n: number, f: (i: number) => ScoredTask): ScoredTask[] => Array.from({ length: n }, (_, i) => f(i));

test('subagent use, kinds and the share of cost spent inside them', () => {
  const t = ui({ sub: true, usd: 4, type: 'code-reviewer' });
  assert.equal(usesSubagents(t.task), true);
  assert.equal(usesSubagents(ui({ sub: false, usd: 1 }).task), false);
  assert.deepEqual(subagentKinds(t.task), ['code-reviewer']);
  assert.deepEqual(subagentKinds(ui({ sub: true, usd: 1 }).task), ['no type given']);
  assert.equal(subagentCostShare(t.task), 0.5, 'the subagent reply costs as much as the main one');

  const spend = subagentSpend([t, ui({ sub: false, usd: 2 })]);
  assert.equal(spend.withSubagents, 1);
  assert.equal(spend.subagentUsd, 2);
  assert.equal(spend.totalUsd, 6);
  assert.deepEqual(spend.kinds, [{ kind: 'code-reviewer', calls: 1 }]);
});

test('same model and kind of work: subagents that only cost more are called out, with the extra spend', () => {
  const tasks = [...range(25, (i) => ui({ sub: true, usd: 7 + (i % 3) * 0.1 })), ...range(40, (i) => ui({ sub: false, usd: 2 + (i % 3) * 0.1 }))];
  const [c] = compareSubagents(tasks);
  assert.ok(c);
  assert.equal(c.model, SONNET);
  assert.equal(c.stratum, 'UI build · large');
  assert.equal(c.with.tasks, 25);
  assert.equal(c.without.tasks, 40);
  assert.equal(verdict(c), 'cost more with no clear gain in results');
  assert.equal(Math.round(extraUsd(c)), 125);
  const html = subagentSection(tasks);
  assert.match(html, /<section id="subagents" class="subagents"><h2>Subagents<\/h2>/);
  assert.match(html, /25 of 65 tasks \(38%\) used subagents/);
  assert.match(html, /<strong>Cost more with no clear gain in results\.<\/strong>/);
  assert.match(html, /about \$125 more over those 25 tasks/);
});

test('subagents with clearly fewer corrections are reported as better results', () => {
  const tasks = [...range(30, () => ui({ sub: true, usd: 3 })), ...range(30, (i) => ui({ sub: false, usd: 3, corrections: i < 18 ? 1 : 0 }))];
  const [c] = compareSubagents(tasks);
  assert.equal(c && verdict(c), 'better results');
});

test('too few tasks on one side: nothing compared; no subagents at all: no section', () => {
  const few = [...range(10, () => ui({ sub: true, usd: 7 })), ...range(40, () => ui({ sub: false, usd: 2 }))];
  assert.deepEqual(compareSubagents(few), []);
  assert.match(subagentSection(few), /No model had 20\+ tasks both with and without subagents/);
  assert.equal(subagentSection(range(5, () => ui({ sub: false, usd: 1 }))), '');
});
