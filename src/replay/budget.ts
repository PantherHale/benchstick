/**
 * Hard money + time budget for a replay batch.
 *
 * What is hard and what is not (honest):
 *  - Before every run the guard requires the remaining money to cover the
 *    run's expected cost and the remaining time to be at least the minimum
 *    run time. Otherwise the batch stops; nothing else starts.
 *  - Time: every run gets min(per-run limit, remaining batch time) and its
 *    whole process group is killed at that point. Hard.
 *  - Money, neutral agent: the run's cost cap is min(per-run cap, remaining
 *    money), checked before every model call; it can overshoot by at most one
 *    model call.
 *  - Money, Claude Code / Codex / Gemini CLI: Benchstick cannot stop a tool
 *    mid-call. The cost is known only when the run ends (tool-reported, or
 *    tokens x price table), so ONE run can overshoot by up to its own cost.
 *    When a run's cost cannot be determined, its high estimate is charged
 *    (conservative) and counted as unknown.
 */

export interface BudgetOptions {
  maxUsd: number;
  maxMs: number;
  now?: () => number;
  /** A run is not started with less time than this left. Default 60 s. */
  minRunMs?: number;
}

export type StartDecision = { ok: true } | { ok: false; reason: 'money' | 'time'; message: string };

export class BudgetGuard {
  readonly maxUsd: number;
  readonly maxMs: number;
  private readonly now: () => number;
  private readonly minRunMs: number;
  private readonly startMs: number;
  private spent = 0;
  private unknownCost = 0;
  private runs = 0;

  constructor(o: BudgetOptions) {
    if (!Number.isFinite(o.maxUsd) || o.maxUsd < 0) throw new Error('budget: maxUsd must be a finite number >= 0');
    if (!Number.isFinite(o.maxMs) || o.maxMs <= 0) throw new Error('budget: maxMs must be a positive number');
    this.maxUsd = o.maxUsd;
    this.maxMs = o.maxMs;
    this.now = o.now ?? Date.now;
    this.minRunMs = o.minRunMs ?? 60_000;
    this.startMs = this.now();
  }

  spentUsd(): number {
    return this.spent;
  }
  remainingUsd(): number {
    return Math.max(0, this.maxUsd - this.spent);
  }
  elapsedMs(): number {
    return this.now() - this.startMs;
  }
  remainingMs(): number {
    return Math.max(0, this.maxMs - this.elapsedMs());
  }
  /** Runs whose cost could not be measured (charged at their high estimate). */
  unknownCostRuns(): number {
    return this.unknownCost;
  }
  runsRecorded(): number {
    return this.runs;
  }

  /** May a run with this expected cost start now? (Local / free runs pass 0.) */
  canStart(expectedUsd: number): StartDecision {
    if (this.remainingMs() < this.minRunMs) {
      return { ok: false, reason: 'time', message: `time budget used up (${Math.round(this.elapsedMs() / 1000)}s of ${Math.round(this.maxMs / 1000)}s)` };
    }
    if (expectedUsd > 0 && (this.spent >= this.maxUsd || expectedUsd > this.remainingUsd())) {
      return {
        ok: false,
        reason: 'money',
        message: `money budget: $${this.remainingUsd().toFixed(2)} left of $${this.maxUsd.toFixed(2)}, next run expected to cost $${expectedUsd.toFixed(2)}`,
      };
    }
    return { ok: true };
  }

  /** Time limit for the next run. */
  runTimeMs(perRunMs: number): number {
    return Math.max(1, Math.min(perRunMs, this.remainingMs()));
  }

  /** Cost cap for a run that can enforce one (neutral agent, tools with a native budget flag). */
  runCostCap(perRunUsd: number): number {
    return Math.min(perRunUsd, this.remainingUsd());
  }

  /** Charge a finished run. Unknown cost is charged at `fallbackUsd` (its high estimate). */
  record(costUsd: number | null, fallbackUsd: number): void {
    this.runs++;
    if (costUsd === null || !Number.isFinite(costUsd)) {
      this.unknownCost++;
      this.spent += Math.max(0, fallbackUsd);
    } else {
      this.spent += Math.max(0, costUsd);
    }
  }
}
