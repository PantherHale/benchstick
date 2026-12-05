/**
 * Mode A (scan) evidence for the recommendation cards, and which tools you
 * use in each project.
 *
 * These findings come from your logs, not from controlled replays: they are
 * OBSERVATIONAL and biased by which tasks you gave each setup. The cards
 * show them in their own labelled section and never use them to pick the
 * recommended setup. They reuse P1's rules unchanged: same task type +
 * difficulty band, 20+ tasks per setup, 95% intervals that do not overlap.
 */
import type { ScoredTask } from '../report/aggregate.ts';
import { buildStrata } from '../report/truth.ts';
import type { ObservationalFinding } from './answers.ts';
import { isUnder } from '../paths.ts';

function belongs(taskPath: string | null, project: string): boolean {
  return taskPath !== null && taskPath !== '' && isUnder(taskPath, project);
}

/** Tasks per project key: a task belongs to the most specific matching key. */
function assign(tasks: readonly ScoredTask[], projects: readonly string[]): Map<string, ScoredTask[]> {
  const sorted = [...projects].sort((a, b) => b.length - a.length);
  const out = new Map<string, ScoredTask[]>(projects.map((p) => [p, []]));
  for (const t of tasks) {
    const p = sorted.find((k) => belongs(t.projectPath, k));
    if (p) out.get(p)!.push(t);
  }
  return out;
}

export function observationalFindings(tasks: readonly ScoredTask[], projects: readonly string[]): Map<string, ObservationalFinding[]> {
  const out = new Map<string, ObservationalFinding[]>();
  for (const [p, ts] of assign(tasks, projects)) {
    const findings = buildStrata(ts).flatMap((s) => s.findings.map((f) => ({ stratum: s.label, finding: f })));
    out.set(p, findings);
  }
  return out;
}

export function toolsUsed(tasks: readonly ScoredTask[], projects: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [p, ts] of assign(tasks, projects)) out.set(p, new Set(ts.map((t) => t.tool)));
  return out;
}
