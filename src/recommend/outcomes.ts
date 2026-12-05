/**
 * Turn P4 grades into pairwise comparisons for Bradley-Terry.
 *
 * Two runs are compared only when they did the SAME task, in the same
 * replay batch, with the same run number (run i vs run i, the way P4's judge
 * pairs them). Setups at different levels (neutral arena vs real tool) are
 * never compared with each other: the caller filters by level first.
 *
 * Which run "won"? P4 deliberately keeps six layers separate and never blends
 * them into one number. Ranking needs a single verdict per pair, so the
 * default "quality" verdict is LEXICOGRAPHIC, not a weighted sum:
 *
 *   1. Result     a run whose change applied beats one that produced nothing usable.
 *   2. Correct    exec checks, future tests and kept tests/API (acceptance), each
 *                 compared only where BOTH runs were measured. If every measured
 *                 layer points the same way (or ties), that decides. If they
 *                 disagree (A passes more checks, B passes more future tests),
 *                 correctness is a tie and we move on: we do not invent weights.
 *   3. Rules      fewer rule violations.
 *   4. Taste      the judge panel's final decision (your override wins).
 *   5. Visual     UI tasks with a reliable screenshot diff: closer to your accepted page.
 *   6. otherwise  tie.
 *
 * Cost and time are NOT part of quality: they are the other axis of the
 * Pareto chart, so "cheaper and as good" can be asked instead of hidden in a
 * blended score.
 *
 * Single-layer verdicts (--layer exec, judge, ...) are available too, so a
 * reader can check which layer drives a ranking.
 */
import type { JudgePair, RunGrade, Winner } from '../grade/types.ts';
import type { Comparison } from '../stats/bradley-terry.ts';

export const LAYERS = ['quality', 'exec', 'future', 'acceptance', 'rules', 'judge', 'visual'] as const;
export type Layer = (typeof LAYERS)[number];

export const LAYER_LABELS: Record<Layer, string> = {
  quality: 'quality (result > correctness > rules > taste > visual)',
  exec: 'executable checks',
  future: 'future tests',
  acceptance: 'matches what you kept',
  rules: 'rule obedience',
  judge: 'taste (judge panel)',
  visual: 'visual match',
};

/** Score differences smaller than this are ties (scores are shares of counts). */
const EPS = 1e-9;
/** Visual scores closer than this (or than the measured screenshot noise) are ties. */
const VISUAL_TIE = 0.02;

/** 1 = a better, 0 = b better, 0.5 = tie, null = this layer cannot compare the two. */
export type Verdict = 1 | 0 | 0.5 | null;

function cmpNum(a: number | null | undefined, b: number | null | undefined, eps = EPS): Verdict {
  if (typeof a !== 'number' || typeof b !== 'number') return null;
  if (a > b + eps) return 1;
  if (b > a + eps) return 0;
  return 0.5;
}

const flip = (w: Winner | null): Verdict => (w === 'a' ? 1 : w === 'b' ? 0 : w === 'tie' ? 0.5 : null);

function visualScore(g: RunGrade): { score: number; noise: number } | null {
  const v = g.visual;
  if (!v || !v.reliable || v.score === null) return null;
  return { score: v.score, noise: v.noise ?? 0 };
}

/** Correctness layers that a not-applied run loses automatically. */
function appliedGate(a: RunGrade, b: RunGrade): Verdict {
  if (a.applied && !b.applied) return 1;
  if (!a.applied && b.applied) return 0;
  return null;
}

/**
 * Verdict for one layer. `judge` is the pair's final decision expressed from
 * a's side (already mapped), or null when no judge decided this pair.
 */
export function layerVerdict(layer: Exclude<Layer, 'quality'>, a: RunGrade, b: RunGrade, judge: Winner | null): Verdict {
  switch (layer) {
    case 'exec':
      return appliedGate(a, b) ?? cmpNum(a.exec?.score, b.exec?.score);
    case 'future':
      return appliedGate(a, b) ?? cmpNum(a.exec?.futureTests?.score, b.exec?.futureTests?.score);
    case 'acceptance':
      return appliedGate(a, b) ?? cmpNum(a.acceptance?.score, b.acceptance?.score);
    case 'rules':
      // Fewer violations is better.
      return cmpNum(-a.rules.violations, -b.rules.violations);
    case 'judge':
      return flip(judge);
    case 'visual': {
      const gate = appliedGate(a, b);
      if (gate !== null) return gate;
      const va = visualScore(a);
      const vb = visualScore(b);
      if (!va || !vb) return null;
      return cmpNum(va.score, vb.score, Math.max(VISUAL_TIE, va.noise, vb.noise));
    }
  }
}

/** The lexicographic quality verdict described at the top of this file. Never null. */
export function qualityVerdict(a: RunGrade, b: RunGrade, judge: Winner | null): { verdict: 1 | 0 | 0.5; decidedBy: string } {
  const gate = appliedGate(a, b);
  if (gate !== null) return { verdict: gate as 1 | 0, decidedBy: 'result' };
  if (a.applied && b.applied) {
    const parts = (['exec', 'future', 'acceptance'] as const).map((l) => layerVerdict(l, a, b, null)).filter((v): v is 1 | 0 | 0.5 => v !== null);
    const decisive = parts.filter((v) => v !== 0.5);
    if (decisive.length > 0 && decisive.every((v) => v === decisive[0])) return { verdict: decisive[0]!, decidedBy: 'correctness' };
  }
  const rules = layerVerdict('rules', a, b, null);
  if (rules === 1 || rules === 0) return { verdict: rules, decidedBy: 'rules' };
  const taste = flip(judge);
  if (taste === 1 || taste === 0) return { verdict: taste, decidedBy: 'taste' };
  const vis = a.applied && b.applied ? layerVerdict('visual', a, b, null) : null;
  if (vis === 1 || vis === 0) return { verdict: vis, decidedBy: 'visual' };
  return { verdict: 0.5, decidedBy: 'tie' };
}

/** Judge decision for (a, b) at one run index, looked up in either direction. */
export function judgeIndex(pairs: readonly JudgePair[]): (batch: string, task: string, run: number, a: string, b: string) => Winner | null {
  const m = new Map<string, Winner | null>();
  for (const p of pairs) m.set(`${p.batchId}|${p.taskId}|${p.runIndex}|${p.a.setup}|${p.b.setup}`, p.final);
  return (batch, task, run, a, b) => {
    const direct = m.get(`${batch}|${task}|${run}|${a}|${b}`);
    if (direct !== undefined) return direct;
    const rev = m.get(`${batch}|${task}|${run}|${b}|${a}`);
    if (rev === undefined || rev === null) return null;
    return rev === 'a' ? 'b' : rev === 'b' ? 'a' : 'tie';
  };
}

export interface ComparisonBuild {
  comparisons: Comparison[];
  /** How the quality verdicts were decided (result / correctness / rules / taste / visual / tie). */
  decidedBy: Record<string, number>;
  /** Run pairs this layer could not compare (e.g. no judge for that pair). */
  skipped: number;
}

/**
 * Build weighted comparisons from grades. Each (task, setup pair) carries a
 * total weight of 1, split over its matched run pairs, so a task replayed
 * three times does not count three times as much as a task replayed once.
 */
export function buildComparisons(grades: readonly RunGrade[], pairs: readonly JudgePair[], layer: Layer = 'quality'): ComparisonBuild {
  const judge = judgeIndex(pairs);
  const byKey = new Map<string, RunGrade[]>();
  for (const g of grades) {
    const k = `${g.batchId}|${g.taskId}|${g.runIndex}`;
    byKey.set(k, [...(byKey.get(k) ?? []), g]);
  }
  const raw: Array<{ task: string; a: string; b: string; score: number }> = [];
  const decidedBy: Record<string, number> = {};
  let skipped = 0;
  for (const gs of byKey.values()) {
    const sorted = [...gs].sort((x, y) => x.setup.localeCompare(y.setup));
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i]!;
        const b = sorted[j]!;
        if (a.setup === b.setup || a.level !== b.level) continue;
        const jw = judge(a.batchId, a.taskId, a.runIndex, a.setup, b.setup);
        let v: Verdict;
        if (layer === 'quality') {
          const q = qualityVerdict(a, b, jw);
          v = q.verdict;
          decidedBy[q.decidedBy] = (decidedBy[q.decidedBy] ?? 0) + 1;
        } else v = layerVerdict(layer, a, b, jw);
        if (v === null) {
          skipped++;
          continue;
        }
        raw.push({ task: a.taskId, a: a.setup, b: b.setup, score: v });
      }
    }
  }
  const perPair = new Map<string, number>();
  for (const r of raw) perPair.set(`${r.task}|${r.a}|${r.b}`, (perPair.get(`${r.task}|${r.a}|${r.b}`) ?? 0) + 1);
  const comparisons = raw.map((r) => ({ a: r.a, b: r.b, score: r.score, weight: 1 / perPair.get(`${r.task}|${r.a}|${r.b}`)!, cluster: r.task }));
  return { comparisons, decidedBy, skipped };
}
