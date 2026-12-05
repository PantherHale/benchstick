/**
 * Per-setup summary of graded runs (CLI `grade show` and the HTML report).
 * Pure. Every layer is averaged only over runs where it was measured, and
 * the count is shown next to it, so "0.9 over 2 runs" is never mistaken for
 * "0.9 over 30". Ranking with intervals is P5's job.
 */
import { krippendorffAlpha, LOW_ALPHA } from './judge/agreement.ts';
import type { JudgePair, RunGrade } from './types.ts';

export interface LayerMean {
  mean: number | null;
  n: number;
}

export interface SetupGradeRow {
  setup: string;
  company: string;
  level: 'model' | 'setup';
  runs: number;
  applied: number;
  exec: LayerMean;
  future: LayerMean;
  acceptance: LayerMean;
  judge: LayerMean;
  visual: LayerMean;
  violations: number;
  medianCostUsd: number | null;
  medianDurationMs: number | null;
}

export interface JudgeStats {
  pairs: number;
  decided: number;
  overridden: number;
  alpha: number | null;
  lowAgreement: boolean;
  swapConsistency: number | null;
  flagged: number;
}

const layer = (xs: Array<number | null | undefined>): LayerMean => {
  const v = xs.filter((x): x is number => typeof x === 'number');
  return { mean: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null, n: v.length };
};

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export function summarizeGrades(grades: readonly RunGrade[]): SetupGradeRow[] {
  const by = new Map<string, RunGrade[]>();
  for (const g of grades) by.set(g.setup, [...(by.get(g.setup) ?? []), g]);
  return [...by.entries()]
    .map(([setup, gs]) => ({
      setup,
      company: gs[0]?.company ?? 'unknown',
      level: gs[0]?.level ?? 'setup',
      runs: gs.length,
      applied: gs.filter((g) => g.applied).length,
      exec: layer(gs.map((g) => g.exec?.score)),
      future: layer(gs.map((g) => g.exec?.futureTests?.score)),
      acceptance: layer(gs.map((g) => g.acceptance?.score)),
      judge: layer(gs.map((g) => g.judgeWinRate)),
      visual: layer(gs.map((g) => (g.visual?.reliable ? g.visual.score : null))),
      violations: gs.reduce((a, g) => a + g.rules.violations, 0),
      medianCostUsd: median(gs.map((g) => g.efficiency.costUsd).filter((c): c is number => c !== null)),
      medianDurationMs: median(gs.filter((g) => g.runStatus === 'completed').map((g) => g.efficiency.durationMs)),
    }))
    .sort((a, b) => a.setup.localeCompare(b.setup));
}

/** Panel-level agreement over a set of pairs (per-judge decisions combined over both orders). */
export function judgeStats(pairs: readonly JudgePair[]): JudgeStats {
  const units: string[][] = [];
  let cons = 0;
  let consN = 0;
  for (const p of pairs) {
    const byJudge = new Map<string, string[]>();
    for (const v of p.votes) if (v.winner) byJudge.set(v.judge, [...(byJudge.get(v.judge) ?? []), v.winner]);
    const unit: string[] = [];
    for (const ws of byJudge.values()) {
      if (ws.length === 2) {
        consN++;
        if (ws[0] === ws[1]) cons++;
        unit.push(ws[0] === ws[1] ? (ws[0] as string) : 'tie');
      } else if (ws.length === 1) unit.push(ws[0] as string);
    }
    if (unit.length) units.push(unit);
  }
  const alpha = krippendorffAlpha(units);
  return {
    pairs: pairs.length,
    decided: pairs.filter((p) => p.final !== null).length,
    overridden: pairs.filter((p) => p.override !== null).length,
    alpha,
    lowAgreement: alpha !== null && alpha < LOW_ALPHA,
    swapConsistency: consN ? cons / consN : null,
    flagged: pairs.filter((p) => p.flags.some((f) => f === 'low-agreement' || f === 'order-swap-inconsistent' || f === 'single-judge')).length,
  };
}
