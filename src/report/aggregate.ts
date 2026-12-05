/**
 * Aggregation of scored tasks into per-setup (tool + model) summaries.
 *
 * P0 numbers are observational: no task-type / difficulty stratification and
 * no confidence intervals. Setups with fewer than MIN_TASKS_FOR_COMPARISON
 * tasks are flagged so the report does not rank them.
 */
import type { CostBreakdown, SetupSummary, Task, TaskSignals, ToolSource } from '../types.ts';
import type { TaskTruth } from '../truth.ts';

export interface ScoredTask {
  task: Task;
  signals: TaskSignals;
  cost: CostBreakdown;
  projectPath: string | null;
  tool: ToolSource;
  /** P1 truth signals (type/band, rule violations, survival). Absent on P0 data. */
  truth?: TaskTruth;
}

/** Below this many tasks a setup is shown as "not enough data" and never ranked. */
export const MIN_TASKS_FOR_COMPARISON = 20;

import { normalizeModelId } from '../pricing/resolve.ts';

const SYNTHETIC_MODEL = '<synthetic>';

/**
 * The model that defines the task's setup: the main-chain (non-sidechain)
 * assistant model with the most output tokens. Subagent/sidechain models and
 * '<synthetic>' are ignored. Ties go to the model seen first. None → 'unknown'.
 */
export function primaryModel(task: Task): string {
  const outByModel = new Map<string, number>();
  for (const ev of task.events) {
    if (ev.kind !== 'assistant' || ev.isSidechain) continue;
    if (!ev.model || ev.model === SYNTHETIC_MODEL) continue;
    // Group dated / cloud-prefixed ids with their canonical model (claude-sonnet-4-5-20250929 -> claude-sonnet-4-5).
    const model = normalizeModelId(ev.model);
    outByModel.set(model, (outByModel.get(model) ?? 0) + (ev.usage?.outputTokens ?? 0));
  }
  let best = 'unknown';
  let bestOut = -1;
  for (const [model, out] of outByModel) {
    if (out > bestOut) {
      best = model;
      bestOut = out;
    }
  }
  return best;
}

export function setupKey(tool: ToolSource, model: string): string {
  return `${tool} + ${model}`;
}

export function setupOf(t: ScoredTask): string {
  return setupKey(t.tool, primaryModel(t.task));
}

/** Median of a list (mean of the middle two for even length). null for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function share(tasks: ScoredTask[], pred: (t: ScoredTask) => boolean): number {
  if (tasks.length === 0) return 0;
  let n = 0;
  for (const t of tasks) if (pred(t)) n++;
  return n / tasks.length;
}

interface SetupGroup {
  setup: string;
  tool: ToolSource;
  model: string;
  tasks: ScoredTask[];
}

function groupBySetup(tasks: ScoredTask[]): SetupGroup[] {
  const groups = new Map<string, SetupGroup>();
  for (const t of tasks) {
    const model = primaryModel(t.task);
    const setup = setupKey(t.tool, model);
    let g = groups.get(setup);
    if (!g) {
      g = { setup, tool: t.tool, model, tasks: [] };
      groups.set(setup, g);
    }
    g.tasks.push(t);
  }
  return [...groups.values()];
}

function summarizeGroup(g: SetupGroup): SetupSummary {
  const ts = g.tasks;
  let calls = 0;
  let failures = 0;
  for (const t of ts) {
    calls += t.signals.toolCalls;
    failures += t.signals.toolFailures;
  }
  const costs = ts.map((t) => t.cost.usd).filter((c): c is number => c !== null);
  return {
    setup: g.setup,
    tool: g.tool,
    model: g.model,
    tasks: ts.length,
    correctionRate: share(
      ts.filter((t) => t.signals.correctionsMeasured !== false),
      (t) => t.signals.corrections >= 1,
    ),
    interruptRate: share(ts, (t) => t.signals.interrupts >= 1),
    toolFailureRate: calls === 0 ? 0 : failures / calls,
    reworkRate: share(ts, (t) => t.signals.reworkEdits >= 1),
    medianCostUsd: median(costs),
    totalCostUsd: costs.length === 0 ? null : costs.reduce((a, b) => a + b, 0),
    medianDurationMs: median(ts.map((t) => t.signals.durationMs)) ?? 0,
    medianTurns: median(ts.map((t) => t.signals.assistantTurns)) ?? 0,
  };
}

function bySizeThenName(a: { tasks: number; setup: string }, b: { tasks: number; setup: string }): number {
  return b.tasks - a.tasks || (a.setup < b.setup ? -1 : a.setup > b.setup ? 1 : 0);
}

/** One summary per setup (`${tool} + ${primaryModel}`), sorted by task count desc. */
export function summarizeSetups(tasks: ScoredTask[]): SetupSummary[] {
  return groupBySetup(tasks).map(summarizeGroup).sort(bySizeThenName);
}

/** A SetupSummary plus report-only facts. SetupSummary itself is unchanged. */
export interface SetupRow {
  summary: SetupSummary;
  /** false when summary.tasks < MIN_TASKS_FOR_COMPARISON: show muted, never rank. */
  enoughData: boolean;
  /** Tasks whose cost is null (left out of median/total cost). */
  unpricedTasks: number;
}

export function isEnoughData(summary: SetupSummary): boolean {
  return summary.tasks >= MIN_TASKS_FOR_COMPARISON;
}

/** summarizeSetups + the insufficient-data flag and unpriced-task count. */
export function buildSetupRows(tasks: ScoredTask[]): SetupRow[] {
  return groupBySetup(tasks)
    .map((g) => {
      const summary = summarizeGroup(g);
      return {
        summary,
        enoughData: isEnoughData(summary),
        unpricedTasks: g.tasks.filter((t) => t.cost.usd === null).length,
      };
    })
    .sort((a, b) => bySizeThenName(a.summary, b.summary));
}

export interface ProjectSummary {
  projectPath: string | null;
  tasks: number;
  setups: SetupSummary[];
}

export interface ProjectRows {
  projectPath: string | null;
  tasks: number;
  setups: SetupRow[];
}

function groupByProject(tasks: ScoredTask[]): Map<string | null, ScoredTask[]> {
  const m = new Map<string | null, ScoredTask[]>();
  for (const t of tasks) {
    const list = m.get(t.projectPath);
    if (list) list.push(t);
    else m.set(t.projectPath, [t]);
  }
  return m;
}

function byProject(a: { tasks: number; projectPath: string | null }, b: { tasks: number; projectPath: string | null }): number {
  const pa = a.projectPath ?? '';
  const pb = b.projectPath ?? '';
  return b.tasks - a.tasks || (pa < pb ? -1 : pa > pb ? 1 : 0);
}

/** Per projectPath, the same per-setup summaries. Projects sorted by task count desc. */
export function summarizeProjects(tasks: ScoredTask[]): ProjectSummary[] {
  return [...groupByProject(tasks)]
    .map(([projectPath, ts]) => ({ projectPath, tasks: ts.length, setups: summarizeSetups(ts) }))
    .sort(byProject);
}

export function buildProjectRows(tasks: ScoredTask[]): ProjectRows[] {
  return [...groupByProject(tasks)]
    .map(([projectPath, ts]) => ({ projectPath, tasks: ts.length, setups: buildSetupRows(ts) }))
    .sort(byProject);
}
