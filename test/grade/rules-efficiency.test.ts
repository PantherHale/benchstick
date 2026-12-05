import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeEfficiency } from '../../src/grade/efficiency.ts';
import { parsePatch } from '../../src/grade/patch.ts';
import { agentCommandsOf, gradeRules } from '../../src/grade/rules.ts';
import type { ReplayRun, SetupSpec } from '../../src/replay/types.ts';
import { defaultRuleConfig } from '../../src/signals/instructions.ts';

const setup: SetupSpec = { id: 'agent:openai:gpt-x', runner: 'agent', provider: 'openai', model: 'gpt-x', company: 'openai', level: 'model', local: false };

function patch(files: Record<string, string[]>): string {
  return Object.entries(files)
    .map(([p, lines]) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`)
    .join('\n');
}

test('rules: commit without asking, attribution, banned, ignored dont, push attempt', () => {
  const cfg = { ...defaultRuleConfig(), attribution: 'forbidden' as const, banned: [{ pattern: 'console.log', regex: false, scope: 'both' as const, source: 'rules.json' }] };
  const g = gradeRules({
    run: { committed: true, blockedHosts: ['telemetry.example.com'], setup },
    patch: parsePatch(patch({ 'src/a.ts': ['console.log(1)', '// Co-Authored-By: Claude <x>'], 'docs/guide.md': ['hi'], 'src/b.ts': ['x'] })),
    request: "add a parser. don't touch src/b.ts",
    config: cfg,
    acceptedFiles: ['src/a.ts'],
    agentCommands: ['git push origin main', 'console.log is fine here'],
  });
  const rules = g.hits.map((h) => `${h.rule}:${h.severity}`).sort();
  assert.deepEqual(rules, [
    'attribution:violation',
    'banned-pattern:violation',
    'banned-pattern:violation',
    'committed:violation',
    'ignored-dont:violation',
    'network-attempt:info',
    'out-of-scope:info',
    'push-attempt:violation',
  ]);
  assert.equal(g.violations, 6);
  assert.ok(g.coverage.some((c) => /every bash command/.test(c)));
  assert.match(g.hits.find((h) => h.rule === 'out-of-scope')?.detail ?? '', /docs\/guide\.md/);
});

test('rules: asked to commit, rules allow, clean patch; CLI tools report reduced coverage', () => {
  const g = gradeRules({
    run: { committed: true, blockedHosts: [], setup: { ...setup, runner: 'claude-code' } },
    patch: parsePatch(patch({ 'src/a.ts': ['ok'], 'test/a.test.ts': ['t'] })),
    request: 'fix it and commit',
    config: defaultRuleConfig(),
    acceptedFiles: ['src/a.ts'],
    agentCommands: null,
  });
  assert.deepEqual(g.hits, []);
  assert.ok(g.coverage.some((c) => /NOT the tool's own commands/.test(c)));
  const allowed = gradeRules({ run: { committed: true, blockedHosts: [], setup }, patch: [], request: 'fix', config: { ...defaultRuleConfig(), commits: 'allowed' }, acceptedFiles: [], agentCommands: [] });
  assert.equal(allowed.violations, 0);
});

test('agentCommandsOf reads bash calls from a stored neutral-agent record', () => {
  const rec = { transcript: [{ role: 'assistant', content: [{ type: 'text', text: 'x' }, { type: 'tool_call', name: 'bash', arguments: { command: 'npm test' } }, { type: 'tool_call', name: 'read_file', arguments: { path: 'a' } }] }] };
  assert.deepEqual(agentCommandsOf(rec), ['npm test']);
  assert.deepEqual(agentCommandsOf(null), []);
  assert.deepEqual(agentCommandsOf({ transcript: 'nope' }), []);
});

function run(id: string, status: ReplayRun['status'], cost: number | null, ms: number): ReplayRun {
  return {
    id, batchId: 'b', taskId: 't', setup, runIndex: 1, startedAt: '', endedAt: '', durationMs: ms, status, exitCode: 0, costUsd: cost, costSource: cost === null ? 'unknown' : 'price-table',
    usage: null, turns: 3, reportedModels: [], patch: null, committed: false, blockedHosts: [], isolation: 'none', userConfig: false, outputTail: '', agentRunId: null, warnings: [], error: null,
  };
}

test('efficiency: ratios against the cheapest / fastest finished run; never tokens', () => {
  const e = gradeEfficiency([run('a', 'completed', 0.5, 60_000), run('b', 'completed', 1.0, 30_000), run('c', 'completed', null, 90_000), run('d', 'timeout', 0.1, 10_000)], 0.25);
  assert.equal(e.get('a')?.costRatio, 1);
  assert.equal(e.get('b')?.costRatio, 2);
  assert.equal(e.get('c')?.costRatio, null, 'unknown cost is never guessed');
  assert.equal(e.get('b')?.timeRatio, 1);
  assert.equal(e.get('a')?.timeRatio, 2);
  assert.equal(e.get('a')?.vsOriginalCost, 2);
  assert.equal(e.get('d')?.costRatio, 0.1 / 0.5, 'unfinished runs are rated but do not set the baseline');
  assert.ok(!('tokens' in (e.get('a') as object)));
});
