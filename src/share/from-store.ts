/**
 * Read what team bundles, badges and the leaderboard need from the local
 * database: shareable Task Cards for graded replay tasks and the scanned tasks.
 * Offline; reads the local SQLite file only.
 */
import { buildTaskCard, validateTaskCard } from '../spec/card.ts';
import type { Store } from '../store/db.ts';
import type { TaskTruth } from '../truth.ts';
import type { ReplayTask } from '../replay/types.ts';
import { sameProject } from '../paths.ts';

/** The same path, or the same last folder name; Windows paths without case (see paths.ts). */
export const samePlace = sameProject;

export function shareableCards(store: Store, opts: { version: string; project?: string; now?: Date } = { version: 'unknown' }): Record<string, unknown>[] {
  const grades = store.loadRunGrades();
  const runs = store.loadReplayRuns();
  const truths = new Map<string, TaskTruth>();
  for (const t of store.loadTasks()) if (t.truth) truths.set(t.task.id, t.truth);
  const graded = new Set(grades.map((g) => g.taskId));
  const inProject = (t: ReplayTask): boolean => opts.project === undefined || samePlace(t.repoRoot, opts.project) || samePlace(t.projectPath, opts.project);
  const tasks = store.loadReplayTasks().map((s) => s.task).filter((t) => graded.has(t.id) && inProject(t));
  return tasks.map((task) => {
    const card = buildTaskCard({
      task,
      runs: runs.filter((r) => r.taskId === task.id),
      grades: grades.filter((g) => g.taskId === task.id),
      truth: truths.get(task.id) ?? null,
      visibility: 'shareable',
      producerVersion: opts.version,
      ...(opts.now && { now: opts.now }),
    });
    const errors = validateTaskCard(card);
    if (errors.length) throw new Error(`Built an invalid Task Card: ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    return card;
  });
}
