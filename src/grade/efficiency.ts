/**
 * Efficiency: money and wall time, compared within the same task. Never raw
 * tokens: each company counts tokens differently (tokenizers, hidden
 * reasoning, cache accounting), so tokens are not comparable across them.
 *
 * Ratios are against the cheapest / fastest graded run of the same task that
 * finished (status completed), so 1.0 = best on that task. Runs with unknown
 * cost get no cost ratio (never guessed). "Permission prompts caused" from
 * the plan cannot be measured in replay (tools run without prompts there);
 * scan (P0) reports tool rejections for real sessions instead.
 */
import type { ReplayRun } from '../replay/types.ts';
import type { EfficiencyGrade } from './types.ts';

export function gradeEfficiency(runs: readonly ReplayRun[], originalCostUsd: number | null): Map<string, EfficiencyGrade> {
  const finished = runs.filter((r) => r.status === 'completed');
  const costs = finished.map((r) => r.costUsd).filter((c): c is number => c !== null && c > 0);
  const minCost = costs.length ? Math.min(...costs) : null;
  const times = finished.map((r) => r.durationMs).filter((d) => d > 0);
  const minTime = times.length ? Math.min(...times) : null;
  const out = new Map<string, EfficiencyGrade>();
  for (const r of runs) {
    const cost = r.costUsd;
    out.set(r.id, {
      costUsd: cost,
      costSource: r.costSource,
      durationMs: r.durationMs,
      turns: r.turns,
      costRatio: cost === null || minCost === null ? null : cost === 0 ? 0 : cost / minCost,
      timeRatio: minTime === null || r.durationMs <= 0 ? null : r.durationMs / minTime,
      vsOriginalCost: cost === null || originalCostUsd === null || originalCostUsd <= 0 ? null : cost / originalCostUsd,
    });
  }
  return out;
}
