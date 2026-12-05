/** Add-on impact (observational + controlled), variants and author badges. Fake data only. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runImpactCommand, type ImpactIo } from '../../src/commands/impact.ts';
import { addonsOfTask, controlledImpact, observationalImpact, renderImpact } from '../../src/recommend/impact.ts';
import { parseSetup, SetupSpecError } from '../../src/replay/setups.ts';
import { parseVariants, splitVariant, VariantError } from '../../src/replay/variants.ts';
import { badgeSvg, buildBadge, BadgeRefused } from '../../src/share/badge.ts';
import { Store } from '../../src/store/db.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import type { AssistantEvent, ToolCall } from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';
import { assistantEvent, promptEvent, task } from '../helpers/scored-task.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';

const call = (name: string, input: Record<string, unknown> = {}): ToolCall => ({ id: `c-${name}`, name, input, filesWritten: [] });

function withCalls(calls: ToolCall[], opts: { corrections?: number; slash?: string } = {}): ScoredTask {
  const a: AssistantEvent = { ...assistantEvent('claude-sonnet-4-5', 100), toolCalls: calls };
  const p = promptEvent(opts.slash ?? 'fix the bug in the parser');
  if (opts.slash) p.slashCommand = opts.slash.split(' ')[0]!;
  const t = task({ events: [p, a] });
  return {
    task: t,
    signals: {
      taskId: t.id, corrections: opts.corrections ?? 0, followUps: 0, interrupts: 0, toolRejections: 0, toolCalls: calls.length, toolFailures: 0, retries: 0,
      reworkEdits: 0, filesTouched: 0, assistantTurns: 1, durationMs: 1, usage: emptyUsage(), peakContextTokens: calls.length ? 40_000 : 30_000, correctionsMeasured: true,
    },
    cost: { usd: calls.length ? 0.4 : 0.3, unpricedModels: [], priceTableDate: 'x' },
    projectPath: '/p',
    tool: 'claude-code',
  };
}

test('addonsOfTask finds skills, subagents, MCP servers and plugins', () => {
  const t = withCalls([
    call('Skill', { skill: 'code-review' }),
    call('activate_skill', { name: 'frontend-design' }),
    call('Task', { subagent_type: 'test-runner' }),
    call('Task', { subagent_type: 'general-purpose' }),
    call('mcp__github__create_issue'),
    call('mcp__plugin_benchstick_benchstick__benchstick_scan'),
  ]).task;
  const keys = addonsOfTask(t).map((a) => `${a.kind}:${a.name}`).sort();
  assert.deepEqual(keys, ['agent:test-runner', 'mcp:github', 'plugin:benchstick', 'skill:code-review', 'skill:frontend-design']);
  const s = withCalls([], { slash: '/superpowers:brainstorm now' }).task;
  assert.deepEqual(addonsOfTask(s), [{ kind: 'plugin', name: 'superpowers' }]);
});

test('observational impact compares only inside the same setup/type/band and needs 20+ each side', () => {
  const tasks = [
    ...Array.from({ length: 25 }, () => withCalls([call('Skill', { skill: 'tdd' })], { corrections: 0 })),
    ...Array.from({ length: 25 }, (_, i) => withCalls([], { corrections: i < 15 ? 1 : 0 })),
  ];
  const [r] = observationalImpact(tasks);
  assert.equal(r?.addon.name, 'tdd');
  assert.equal(r?.matchedWith, 25);
  assert.equal(r?.matchedWithout, 25);
  assert.equal(r?.enoughData, true);
  assert.ok(r?.findings.some((f) => f.startsWith('Corrections')));
  assert.equal(r?.medianContextWith, 40_000);
  const few = observationalImpact(tasks.slice(0, 30));
  assert.equal(few[0]?.enoughData, false);
  assert.deepEqual(few[0]?.findings, []);
  assert.match(renderImpact([], few), /not proof/);
});

function variantScenario(n: number, variantExec: (i: number) => number, baseExec: (i: number) => number = () => 0) {
  const base = spec('claude-code:claude-opus-5-5');
  const withV = { ...spec('claude-code:claude-opus-5-5+rev'), model: 'claude-opus-5-5', variant: { name: 'rev', addon: { kind: 'skill' as const, name: 'code-review' }, copy: [], args: [] } };
  const sc = scenario('/home/dev/acme', 'bugfix', n, [{ s: base, exec: baseExec }, { s: withV, exec: variantExec, cost: 0.6 }]);
  return sc;
}

test('controlled impact: variant vs base on the same tasks gives P(with beats without) and a verdict', () => {
  const sc = variantScenario(12, (i) => (i < 11 ? 1 : 0));
  const [c] = controlledImpact(sc.grades, sc.replayRuns, [], { resamples: 300 });
  assert.equal(c?.variant, 'rev');
  assert.deepEqual(c?.addon, { kind: 'skill', name: 'code-review' });
  assert.deepEqual(c?.bases, ['claude-code:claude-opus-5-5']);
  assert.equal(c?.tasks, 12);
  assert.equal(c?.wins, 11);
  assert.equal(c?.ties, 1);
  assert.equal(c?.verdict, 'helps');
  assert.ok((c?.pLow ?? 0) > 0.5);
  assert.equal(c?.costRatio, 1.2);

  const small = controlledImpact(variantScenario(6, () => 1).grades, [], [], { resamples: 100 });
  assert.equal(small[0]?.verdict, 'not enough data');
  const mixed = controlledImpact(variantScenario(12, (i) => (i % 2 ? 1 : 0), (i) => (i % 2 ? 0 : 1)).grades, [], [], { resamples: 300 });
  assert.equal(mixed[0]?.verdict, 'no clear effect');
});

test('badges only from controlled evidence with enough tasks; wording follows the interval', () => {
  const [c] = controlledImpact(variantScenario(12, () => 1).grades, variantScenario(12, () => 1).replayRuns, [], { resamples: 300 });
  const b = buildBadge(c!, { version: '0.1.0', now: new Date('2026-12-03T00:00:00Z') });
  assert.match(b.svg, /^<svg/);
  assert.match(b.svg, /helps: wins \d+%/);
  assert.equal(b.evidence['tasks'], 12);
  assert.match(String(b.evidence['caveat']), /own tasks/);
  const [few] = controlledImpact(variantScenario(4, () => 1).grades, [], [], { resamples: 100 });
  assert.throws(() => buildBadge(few!, { version: 'x' }), BadgeRefused);
  assert.match(badgeSvg('a<b', 'c&d', '#000'), /a&lt;b.*c&amp;d/);
});

test('benchstick badge / impact commands', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cal-impact-'));
  const sc = variantScenario(12, () => 1);
  const store = new Store(join(home, 'benchstick.db'));
  store.saveReplayTasks(sc.replayTasks);
  for (const r of sc.replayRuns) store.saveReplayRun(r);
  for (const g of sc.grades) store.saveRunGrade(g);
  store.close();
  const out: string[] = [];
  const err: string[] = [];
  const io: ImpactIo = { out: (s) => out.push(s), err: (s) => err.push(s), home, skipOfflineGuard: true, resamples: 200, now: new Date('2026-12-03T00:00:00Z') };
  assert.equal(await runImpactCommand(['impact'], io), 0);
  assert.match(out.join(''), /skill "code-review".*HELPS/);
  assert.equal(await runImpactCommand(['badge', 'rev', '--out', join(home, 'b')], io), 0, err.join(''));
  assert.match(readFileSync(join(home, 'b', 'rev.svg'), 'utf8'), /helps/);
  assert.equal(JSON.parse(readFileSync(join(home, 'b', 'rev.evidence.json'), 'utf8')).verdict, 'helps');
  assert.equal(await runImpactCommand(['badge', 'nope'], io), 1);
});

test('variants: parsing, setup ids and refusals', () => {
  const v = parseVariants({ rev: { addon: { kind: 'skill', name: 'code-review' }, copy: [{ from: '/abs/skill', to: '.claude/skills/rev' }], args: ['--x', '{home}/y'] } });
  assert.equal(v.get('rev')?.copy[0]?.to, '.claude/skills/rev');
  assert.throws(() => parseVariants({ Bad: { addon: { kind: 'skill', name: 'x' } } }), VariantError);
  assert.throws(() => parseVariants({ a: { addon: { kind: 'skill', name: 'x' }, copy: [{ from: '/a', to: '../../etc' }] } }), /inside the run HOME/);
  assert.throws(() => parseVariants({ a: { addon: { kind: 'skill', name: 'x' }, copy: [{ from: 'rel', to: 'x' }] } }), /absolute/);
  assert.throws(() => parseVariants({ a: { addon: { kind: 'magic', name: 'x' } } }), /addon/);
  assert.deepEqual(splitVariant('claude-code:m+rev'), { base: 'claude-code:m', variant: 'rev' });
  assert.deepEqual(splitVariant('agent:openrouter:x'), { base: 'agent:openrouter:x', variant: null });
  const s = parseSetup('claude-code:claude-opus-5-5+rev', BUILTIN_PROVIDERS, v);
  assert.equal(s.id, 'claude-code:claude-opus-5-5+rev');
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.variant?.addon.name, 'code-review');
  assert.throws(() => parseSetup('claude-code:claude-opus-5-5+missing', BUILTIN_PROVIDERS, v), SetupSpecError);
  assert.throws(() => parseSetup('agent:anthropic:claude-opus-5-5+rev', BUILTIN_PROVIDERS, v), /neutral agent/);
});
