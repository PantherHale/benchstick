/**
 * Re-check stored tasks whose log files are gone.
 *
 * Claude Code deletes old transcripts, but Benchstick keeps their tasks so the
 * report can look further back than 30 days. Those rows were scored by the
 * Benchstick version that first saw them. When a check improves (a missed way of
 * asking for a commit, a better correction detector), old rows would keep the
 * old verdicts, and the difference would look like the AI changing over time.
 * So every full scan scores them again from the stored task with today's
 * checks. Survival is kept as it was: it needs the repository, not the log.
 */
import type { Store, StoredTask } from './store/db.ts';
import { computeSignals } from './signals/index.ts';
import { checkTaskRules, promptTexts } from './signals/rules.ts';
import type { RuleConfig } from './signals/instructions.ts';
import { classifyTask } from './tasks/classify.ts';
import type { TaskTruth } from './truth.ts';

/** Number of stored tasks whose scores changed. */
export function recheckStoredTasks(store: Store, scannedSessionIds: ReadonlySet<string>, rulesFor: (projectPath: string | null) => RuleConfig): number {
  const bySession = new Map<string, StoredTask[]>();
  for (const t of store.loadTasks()) {
    if (scannedSessionIds.has(t.task.sessionId)) continue;
    const list = bySession.get(t.task.sessionId);
    if (list) list.push(t);
    else bySession.set(t.task.sessionId, [t]);
  }
  let changed = 0;
  for (const tasks of bySession.values()) {
    tasks.sort((a, b) => a.task.index - b.task.index);
    const priorPrompts: string[] = [];
    for (const t of tasks) {
      const signals = computeSignals(t.task);
      const truth: TaskTruth = {
        classification: classifyTask(t.task, { cwd: t.projectPath }),
        violations: checkTaskRules(t.task, { config: rulesFor(t.projectPath), priorPrompts: [...priorPrompts], projectPath: t.projectPath }),
        survival: t.truth?.survival ?? null,
      };
      priorPrompts.push(...promptTexts(t.task));
      if (JSON.stringify(signals) === JSON.stringify(t.signals) && JSON.stringify(truth) === JSON.stringify(t.truth)) continue;
      store.updateScores(t.task.id, signals, truth);
      changed++;
    }
  }
  return changed;
}
