/**
 * Ranking cells: Bradley-Terry per project x task type x level, with 95%
 * task-level bootstrap intervals.
 *
 * A "cell" is one question the report answers, e.g. "UI build tasks in
 * acme-shop, real-tool level". Every cell is ranked separately:
 *  - per project, per task type, and "all types" per project;
 *  - across all projects per task type (used by the company scoreboard);
 *  - never mixing the neutral arena (level "model": every model inside
 *    Benchstick's own agent) with real tools (level "setup"). The two answer
 *    different questions and their runs are not comparable.
 *
 * Thin data is the normal case for a personal benchmark, so the limits are
 * explicit:
 *  - MIN_RANK_TASKS: below this many compared tasks a cell gets no ranking,
 *    only "not enough data".
 *  - THIN_TASKS: below this the ranking is shown but labelled "early".
 *  - Setups not connected by any comparison cannot be placed on one scale;
 *    only the largest connected group is ranked and the rest are named.
 */
import type { JudgePair, RunGrade } from '../grade/types.ts';
import type { ReplayRun, ReplayTask, RunnerId } from '../replay/types.ts';
import { bootstrapBT, components, elo, type BootstrapBT } from '../stats/bradley-terry.ts';
import { buildComparisons, type Layer } from './outcomes.ts';

export const MIN_RANK_TASKS = 5;
export const THIN_TASKS = 10;
export const ALL = '*';

export type Level = 'model' | 'setup';

export const LEVEL_LABELS: Record<Level, string> = {
  model: 'neutral arena (same agent, only the model changes)',
  setup: 'real tool (each model in its own coding tool)',
};

export interface SetupInfo {
  id: string;
  company: string;
  runner: RunnerId | 'unknown';
  provider: string;
  model: string;
  local: boolean;
  level: Level;
  runs: number;
  /** Median cost per run over runs with a known cost; null when none known. */
  medianCostUsd: number | null;
  costKnownRuns: number;
  medianDurationMs: number | null;
}

export interface RankRow extends SetupInfo {
  rank: number;
  logStrength: number;
  logStrengthLow: number;
  logStrengthHigh: number;
  /** Expected share of wins vs the other setups in the cell, with 95% interval. */
  winRate: number;
  winRateLow: number;
  winRateHigh: number;
  elo: number;
}

export type CellStatus = 'ranked' | 'not-enough-data' | 'single-setup';

export interface RankCell {
  /** Project key (path) or ALL. */
  project: string;
  projectLabel: string;
  /** Task type or ALL. */
  taskType: string;
  level: Level;
  layer: Layer;
  status: CellStatus;
  /** Distinct tasks with at least one comparison. */
  tasks: number;
  comparisons: number;
  early: boolean;
  rows: RankRow[];
  /** Setups seen in the cell but not rankable (no comparisons, or outside the connected group). */
  unranked: SetupInfo[];
  /** Raw fit with pairwise intervals (absent when not ranked). */
  fit: BootstrapBT | null;
  decidedBy: Record<string, number>;
  notes: string[];
}

export interface RankInput {
  grades: readonly RunGrade[];
  pairs: readonly JudgePair[];
  replayTasks: readonly ReplayTask[];
  replayRuns: readonly ReplayRun[];
}

export const projectLabel = (p: string): string => (p === ALL ? 'all projects' : p.split(/[\\/]/).filter(Boolean).pop() ?? p);

export function projectKeyOf(t: ReplayTask | undefined): string {
  return t?.repoRoot ?? t?.projectPath ?? '(unknown project)';
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function setupInfos(grades: readonly RunGrade[], runs: readonly ReplayRun[]): Map<string, SetupInfo> {
  const spec = new Map(runs.map((r) => [r.setup.id, r.setup]));
  const by = new Map<string, RunGrade[]>();
  for (const g of grades) by.set(g.setup, [...(by.get(g.setup) ?? []), g]);
  const out = new Map<string, SetupInfo>();
  for (const [id, gs] of by) {
    const s = spec.get(id);
    const costs = gs.map((g) => g.efficiency.costUsd).filter((c): c is number => c !== null);
    out.set(id, {
      id,
      company: s?.company ?? gs[0]!.company,
      runner: s?.runner ?? 'unknown',
      provider: s?.provider ?? 'unknown',
      model: s?.model ?? id.split(':').pop() ?? id,
      local: s?.local ?? false,
      level: gs[0]!.level,
      runs: gs.length,
      medianCostUsd: median(costs),
      costKnownRuns: costs.length,
      medianDurationMs: median(gs.filter((g) => g.runStatus === 'completed').map((g) => g.efficiency.durationMs)),
    });
  }
  return out;
}

/** Rank one set of grades (already filtered to one cell). */
export function rankCell(
  meta: { project: string; taskType: string; level: Level; layer: Layer },
  grades: readonly RunGrade[],
  pairs: readonly JudgePair[],
  runs: readonly ReplayRun[],
  opts: { resamples?: number } = {},
): RankCell {
  const infos = setupInfos(grades, runs);
  const { comparisons, decidedBy, skipped } = buildComparisons(grades, pairs, meta.layer);
  const tasks = new Set(comparisons.map((c) => c.cluster)).size;
  const notes: string[] = [];
  if (skipped > 0) notes.push(`${skipped} run pair(s) could not be compared on this layer (not measured for both).`);
  const base = {
    ...meta,
    projectLabel: projectLabel(meta.project),
    tasks,
    comparisons: comparisons.length,
    early: tasks < THIN_TASKS,
    decidedBy,
    notes,
  };
  const all = [...infos.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (infos.size < 2) {
    return { ...base, status: 'single-setup', rows: [], unranked: all, fit: null, notes: [...notes, 'Only one setup was graded here: nothing to compare it with.'] };
  }
  if (tasks < MIN_RANK_TASKS) {
    return {
      ...base,
      status: 'not-enough-data',
      rows: [],
      unranked: all,
      fit: null,
      notes: [...notes, `Not enough data: ${tasks} compared task(s), at least ${MIN_RANK_TASKS} needed before any ranking is shown.`],
    };
  }
  // Rank the connected group backed by the most tasks (ties: more setups, then name).
  const tasksIn = (g: string[]): number => {
    const set = new Set(g);
    return new Set(comparisons.filter((c) => set.has(c.a) && set.has(c.b)).map((c) => c.cluster)).size;
  };
  const groups = components(comparisons, all.map((s) => s.id)).sort((x, y) => tasksIn(y) - tasksIn(x) || y.length - x.length);
  const main = groups[0] ?? [];
  const mainSet = new Set(main);
  if (groups.length > 1) {
    notes.push(`Setups ${groups.slice(1).flat().join(', ')} were never compared with ${main.join(', ')} on the same task; they cannot be ranked on the same scale.`);
  }
  const inMain = comparisons.filter((c) => mainSet.has(c.a) && mainSet.has(c.b));
  const mainTasks = new Set(inMain.map((c) => c.cluster)).size;
  if (main.length < 2 || mainTasks < MIN_RANK_TASKS) {
    return { ...base, status: 'not-enough-data', rows: [], unranked: all, fit: null, notes: [...notes, `Not enough connected comparisons to rank (${mainTasks} task(s)).`] };
  }
  const fit = bootstrapBT(inMain, { players: main, ...(opts.resamples !== undefined && { resamples: opts.resamples }) });
  const elos = elo(inMain);
  const rows: RankRow[] = fit.players.map((p, i) => ({
    ...infos.get(p.player)!,
    rank: i + 1,
    logStrength: p.logStrength,
    logStrengthLow: p.logStrengthLow,
    logStrengthHigh: p.logStrengthHigh,
    winRate: p.winRate,
    winRateLow: p.winRateLow,
    winRateHigh: p.winRateHigh,
    elo: elos.get(p.player) ?? 1500,
  }));
  if (base.early) notes.push(`Early result: ${mainTasks} task(s). Intervals are wide; expect the order to change with more tasks.`);
  return { ...base, tasks: mainTasks, status: 'ranked', rows, unranked: all.filter((s) => !mainSet.has(s.id)), fit };
}

/**
 * Every cell: for each level, (project x type), (project x all types) and
 * (all projects x type). Cells with no grades are left out.
 */
export function buildCells(input: RankInput, opts: { layer?: Layer; project?: string; taskType?: string; level?: Level; resamples?: number } = {}): RankCell[] {
  const layer = opts.layer ?? 'quality';
  const taskById = new Map(input.replayTasks.map((t) => [t.id, t]));
  const groups = new Map<string, { project: string; taskType: string; level: Level; grades: RunGrade[] }>();
  const add = (project: string, taskType: string, level: Level, g: RunGrade): void => {
    const k = `${level}|${project}|${taskType}`;
    let e = groups.get(k);
    if (!e) groups.set(k, (e = { project, taskType, level, grades: [] }));
    e.grades.push(g);
  };
  for (const g of input.grades) {
    const t = taskById.get(g.taskId);
    const project = projectKeyOf(t);
    const type = t?.taskType ?? 'unclassified';
    add(project, type, g.level, g);
    add(project, ALL, g.level, g);
    add(ALL, type, g.level, g);
  }
  const matches = (e: { project: string; taskType: string; level: Level }): boolean =>
    (opts.project === undefined || e.project === opts.project || (e.project !== ALL && projectLabel(e.project) === opts.project)) &&
    (opts.taskType === undefined || e.taskType === opts.taskType) &&
    (opts.level === undefined || e.level === opts.level);
  const out: RankCell[] = [];
  for (const e of groups.values()) {
    if (!matches(e)) continue;
    const ids = new Set(e.grades.map((g) => g.batchId + '|' + g.taskId));
    const pairs = input.pairs.filter((p) => ids.has(p.batchId + '|' + p.taskId));
    out.push(rankCell({ project: e.project, taskType: e.taskType, level: e.level, layer }, e.grades, pairs, input.replayRuns, opts));
  }
  const order = (c: RankCell): string => `${c.level === 'setup' ? 0 : 1}|${c.project === ALL ? '~' : c.project}|${c.taskType === ALL ? '' : c.taskType}`;
  return out.sort((a, b) => order(a).localeCompare(order(b)));
}
