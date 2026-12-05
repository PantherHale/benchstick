/**
 * Fake P4 grades, replay tasks and replay runs for P5 tests. No real model
 * output: every number is chosen by the test.
 */
import type { JudgePair, RunGrade, Winner } from '../../src/grade/types.ts';
import type { ReplayRun, ReplayTask, RunnerId, SetupSpec } from '../../src/replay/types.ts';
import { emptyUsage } from '../../src/types.ts';

export function spec(id: string, o: Partial<SetupSpec> = {}): SetupSpec {
  const parts = id.split(':');
  const runner = parts[0] as RunnerId;
  return {
    id,
    runner,
    provider: o.provider ?? (runner === 'agent' ? parts[1]! : runner === 'codex' ? 'openai' : runner === 'gemini-cli' ? 'google' : 'anthropic'),
    model: o.model ?? parts.at(-1)!,
    company: o.company ?? (runner === 'agent' ? parts[1]! : runner === 'codex' ? 'openai' : runner === 'gemini-cli' ? 'google' : 'anthropic'),
    level: o.level ?? (runner === 'agent' ? 'model' : 'setup'),
    local: o.local ?? false,
  };
}

export function grade(taskId: string, s: SetupSpec, o: Omit<Partial<RunGrade>, 'exec'> & { exec?: number | null; cost?: number | null } = {}): RunGrade {
  const { exec, cost, ...rest } = o;
  return {
    runId: `${taskId}/${s.id}/${o.runIndex ?? 1}`,
    batchId: 'b1',
    taskId,
    setup: s.id,
    company: s.company,
    level: s.level,
    runIndex: 1,
    gradedAt: '2026-12-02T10:00:00Z',
    runStatus: 'completed',
    applied: true,
    exec: exec === null ? null : { checks: [], score: exec ?? 1, futureTests: null, note: null },
    acceptance: null,
    visual: null,
    rules: { hits: [], violations: 0, coverage: [] },
    efficiency: { costUsd: cost === undefined ? 0.5 : cost, costSource: 'price-table', durationMs: 60_000, turns: 5, costRatio: null, timeRatio: null, vsOriginalCost: null },
    judgeWinRate: null,
    notes: [],
    ...rest,
  };
}

export function replayTask(id: string, project: string, taskType: string): ReplayTask {
  return {
    id,
    sessionId: id.split('#')[0]!,
    harvestedAt: '2026-12-01T00:00:00Z',
    taskStartedAt: '2026-11-01T00:00:00Z',
    projectPath: project,
    repoRoot: project,
    trunkRef: 'refs/heads/main',
    baseSha: 'a'.repeat(40),
    acceptedSha: 'b'.repeat(40),
    acceptedAt: '2026-11-02T00:00:00Z',
    interveningCommits: 0,
    files: ['src/x.ts'],
    request: 'fix the thing',
    followUps: [],
    originalTool: 'claude-code',
    originalModel: 'claude-opus-5-5',
    originalUsage: emptyUsage(),
    originalTurns: 3,
    originalCostUsd: 1,
    taskType,
    band: 'small',
    startCheck: { checked: 1, matched: 1, skipped: 0 },
    issues: [],
    replayable: true,
  };
}

export function replayRun(taskId: string, s: SetupSpec, runIndex = 1): ReplayRun {
  return {
    id: `${taskId}/${s.id}/${runIndex}`,
    batchId: 'b1',
    taskId,
    setup: s,
    runIndex,
    startedAt: '2026-12-02T09:00:00Z',
    endedAt: '2026-12-02T09:01:00Z',
    durationMs: 60_000,
    status: 'completed',
    exitCode: 0,
    costUsd: 0.5,
    costSource: 'price-table',
    usage: null,
    turns: 5,
    reportedModels: [],
    patch: null,
    committed: false,
    blockedHosts: [],
    isolation: 'unshare-net',
    userConfig: false,
    outputTail: '',
    agentRunId: null,
    warnings: [],
    error: null,
  };
}

export function judgePair(taskId: string, a: SetupSpec, b: SetupSpec, final: Winner | null, runIndex = 1): JudgePair {
  const [x, y] = a.id < b.id ? [a, b] : [b, a];
  const fin = a.id < b.id ? final : final === 'a' ? 'b' : final === 'b' ? 'a' : final;
  return {
    id: `${taskId}|${x.id}|${y.id}|${runIndex}`,
    batchId: 'b1',
    taskId,
    a: { setup: x.id, company: x.company, runId: `${taskId}/${x.id}/${runIndex}` },
    b: { setup: y.id, company: y.company, runId: `${taskId}/${y.id}/${runIndex}` },
    runIndex,
    votes: [],
    excluded: [],
    swapConsistency: 1,
    panel: fin,
    agreement: 1,
    override: null,
    final: fin,
    flags: [],
    rubricVersion: null,
  };
}

/**
 * A scenario: for each task, each setup's exec score (and optional cost).
 * Returns everything rank/answers need.
 */
export function scenario(
  project: string,
  taskType: string,
  tasks: number,
  setups: Array<{ s: SetupSpec; exec: (task: number) => number; cost?: number | null }>,
  prefix = 't',
): { grades: RunGrade[]; replayTasks: ReplayTask[]; replayRuns: ReplayRun[] } {
  const grades: RunGrade[] = [];
  const replayTasks: ReplayTask[] = [];
  const replayRuns: ReplayRun[] = [];
  for (let i = 0; i < tasks; i++) {
    const id = `${prefix}${i}#0`;
    replayTasks.push(replayTask(id, project, taskType));
    for (const { s, exec, cost } of setups) {
      grades.push(grade(id, s, { exec: exec(i), cost: cost === undefined ? 0.5 : cost }));
      replayRuns.push(replayRun(id, s));
    }
  }
  return { grades, replayTasks, replayRuns };
}
