/**
 * Compact, JSON-safe digest of the scanned tasks (Mode A), for machines:
 * `benchstick scan --json`, `benchstick compare --json` and the MCP tools
 * benchstick_scan / benchstick_compare.
 *
 * Offline and pure: it only reshapes what the report already computes
 * (buildTruthRows / buildStrata / findingsFor), so the agent sees the same
 * numbers, intervals and "not enough data" flags as the HTML report, and the
 * same caveat: these numbers are observational, not a controlled comparison.
 */
import { MIN_TASKS_FOR_COMPARISON, setupOf, type ScoredTask } from './aggregate.ts';
import { buildStrata, buildTruthRows, classificationOf, findingsFor, type TruthRow } from './truth.ts';
import { TASK_TYPES, type TaskType } from '../tasks/classify.ts';
import type { Interval } from '../stats/ci.ts';
import { sameProject } from '../paths.ts';

export const OBSERVATIONAL_CAVEAT =
  'Observational numbers from your own logs: people give harder tasks to stronger models, so a setup with more corrections is not ' +
  'necessarily worse. Only "findings" (95% intervals that do not overlap, both setups with ' +
  `${MIN_TASKS_FOR_COMPARISON}+ tasks) are differences worth acting on; for a controlled comparison use replay (Mode B).`;

export interface DigestFilter {
  /** Project folder name or full path. */
  project?: string;
  /** Task type (ui, bugfix, ...). */
  taskType?: string;
  /** Only these setups ("tool + model" as shown in the report; case-insensitive substring match). */
  setups?: readonly string[];
}

export interface DigestInterval {
  value: number;
  low: number;
  high: number;
  n: number;
}

export interface DigestSetup {
  setup: string;
  tasks: number;
  enoughData: boolean;
  correctionRate: DigestInterval | null;
  interruptRate: DigestInterval | null;
  ruleViolationRate: DigestInterval | null;
  survival7: DigestInterval | null;
  survival30: DigestInterval | null;
  medianCostUsd: DigestInterval | null;
  medianDurationMs: DigestInterval | null;
}

export interface ScanDigest {
  filter: DigestFilter;
  tasks: number;
  projects: Array<{ name: string; path: string | null; tasks: number }>;
  taskTypes: Partial<Record<TaskType, number>>;
  setups: DigestSetup[];
  /** Differences across ALL tasks in scope (mixes easy and hard tasks). */
  findings: string[];
  /** Differences inside one task type + difficulty band (fairer). */
  stratifiedFindings: Array<{ stratum: string; tasks: number; finding: string }>;
  caveat: string;
}

const round = (x: number): number => Math.round(x * 10_000) / 10_000;

function iv(i: Interval | null): DigestInterval | null {
  return i ? { value: round(i.value), low: round(i.low), high: round(i.high), n: i.n } : null;
}

export function projectName(path: string | null): string {
  if (!path) return '(unknown project)';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function matchesProject(t: ScoredTask, project: string): boolean {
  return sameProject(t.projectPath, project);
}

export function isTaskType(x: string): x is TaskType {
  return (TASK_TYPES as readonly string[]).includes(x);
}

export function filterTasks(tasks: readonly ScoredTask[], f: DigestFilter): ScoredTask[] {
  if (f.taskType !== undefined && !isTaskType(f.taskType)) throw new Error(`Unknown task type "${f.taskType}". Known: ${TASK_TYPES.join(', ')}.`);
  const wanted = (f.setups ?? []).map((s) => s.toLowerCase()).filter(Boolean);
  return tasks.filter(
    (t) =>
      (f.project === undefined || matchesProject(t, f.project)) &&
      (f.taskType === undefined || classificationOf(t).type === f.taskType) &&
      (wanted.length === 0 || wanted.some((w) => setupOf(t).toLowerCase().includes(w))),
  );
}

function setupJson(r: TruthRow): DigestSetup {
  return {
    setup: r.setup,
    tasks: r.tasks,
    enoughData: r.enoughData,
    correctionRate: iv(r.correction),
    interruptRate: iv(r.interrupt),
    ruleViolationRate: iv(r.violation),
    survival7: iv(r.survival7),
    survival30: iv(r.survival30),
    medianCostUsd: iv(r.medianCost),
    medianDurationMs: iv(r.medianDuration),
  };
}

export function scanDigest(all: readonly ScoredTask[], filter: DigestFilter = {}): ScanDigest {
  const tasks = filterTasks(all, filter);
  const byProject = new Map<string | null, number>();
  const types: Partial<Record<TaskType, number>> = {};
  for (const t of tasks) {
    byProject.set(t.projectPath, (byProject.get(t.projectPath) ?? 0) + 1);
    const ty = classificationOf(t).type;
    types[ty] = (types[ty] ?? 0) + 1;
  }
  const rows = buildTruthRows(tasks);
  const stratified = buildStrata(tasks).flatMap((s) => s.findings.map((finding) => ({ stratum: s.label, tasks: s.tasks, finding })));
  return {
    filter: { ...filter },
    tasks: tasks.length,
    projects: [...byProject].map(([path, n]) => ({ name: projectName(path), path, tasks: n })).sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name)),
    taskTypes: types,
    setups: rows.map(setupJson),
    findings: findingsFor(rows),
    stratifiedFindings: stratified,
    caveat: OBSERVATIONAL_CAVEAT,
  };
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;
const ivText = (i: DigestInterval | null, f: (x: number) => string): string => (i ? `${f(i.value)} (${f(i.low)}–${f(i.high)})` : '—');
const usd = (x: number): string => (x === 0 ? '$0' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);

/** Plain-text version for terminals and MCP text content. */
export function formatDigest(d: ScanDigest): string {
  const lines: string[] = [];
  const scope = [d.filter.project && `project ${d.filter.project}`, d.filter.taskType && `type ${d.filter.taskType}`, d.filter.setups?.length && `setups ${d.filter.setups.join(', ')}`].filter(Boolean);
  lines.push(`${d.tasks} task(s)${scope.length ? ` (${scope.join(', ')})` : ''} across ${d.projects.length} project(s).`);
  if (d.setups.length === 0) return lines.join('\n') + '\n';
  lines.push('');
  for (const s of d.setups) {
    lines.push(
      `${s.setup}: ${s.tasks} task(s)${s.enoughData ? '' : ' [not enough data]'} · corrections ${ivText(s.correctionRate, pct)} · ` +
        `30-day survival ${ivText(s.survival30, pct)} · median cost ${ivText(s.medianCostUsd, usd)}`,
    );
  }
  lines.push('');
  if (d.findings.length || d.stratifiedFindings.length) {
    lines.push('Findings (95% intervals do not overlap):');
    for (const f of d.stratifiedFindings) lines.push(`  ${f.stratum}: ${f.finding}`);
    for (const f of d.findings) lines.push(`  all tasks (mixed difficulty): ${f}`);
  } else {
    lines.push('No clear differences yet: every pair of intervals overlaps, or a setup has too few tasks.');
  }
  lines.push('', `Note: ${d.caveat}`);
  return lines.join('\n') + '\n';
}
