/**
 * P1 "truth signals" attached to each scored task.
 *
 * Kept separate from the P0 types so P0 data (and old databases without
 * these fields) stays valid: every consumer treats a missing TaskTruth, or a
 * null part of it, as "not measured", never as "zero".
 */
import type { TaskClassification } from './tasks/classify.ts';
import type { RuleViolation } from './signals/rules.ts';
import type { TaskSurvival } from './survival/survival.ts';

export interface TaskTruth {
  classification: TaskClassification;
  /** null = rules were not checked for this task (e.g. stored by an older version). */
  violations: RuleViolation[] | null;
  /** null = survival not computed yet (or skipped with --skip-survival). */
  survival: TaskSurvival | null;
}

/** A survival result that can no longer change, so later scans keep it instead of recomputing. */
export function isFinalSurvival(s: TaskSurvival | null): boolean {
  if (!s) return false;
  if (s.status === 'no-code' || s.status === 'not-landed' || s.status === 'no-repo') return true;
  if (s.status === 'measured') return s.checkpoints.every((c) => c.rate !== null);
  return false;
}
