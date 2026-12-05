/**
 * The biggest "money lever" in a scan: a cheaper setup that, inside the same
 * task type + difficulty band, costs clearly less per task and is NOT clearly
 * worse on any quality signal (corrections, rule violations, 7-day survival).
 *
 * This is the question people ask first ("is the expensive model worth it for
 * my work?"), answered only as far as the logs allow:
 *  - same strict test as the findings (both setups 20+ tasks in the stratum,
 *    95% intervals compared);
 *  - "no clear quality loss" means no measured difference, NOT equal quality,
 *    and the wording says so;
 *  - setups whose model is unknown are never a lever (their cost is unknown).
 */
import { MIN_TASKS_FOR_COMPARISON } from './aggregate.ts';
import { clearlyDifferent, type Interval } from '../stats/ci.ts';
import { MIN_SURVIVAL_TASKS, type Stratum, type TruthRow } from './truth.ts';

export interface SavingsLever {
  /** The pricier setup you used. */
  from: string;
  /** The cheaper setup with no clear quality loss. */
  to: string;
  /** Stratum labels (type · band) where the lever holds. */
  strata: string[];
  /** Tasks done with `from` in those strata. */
  fromTasks: number;
  /** Estimated API-price saving had `to` done them: sum over strata of tasks × median cost difference. */
  estimatedUsd: number;
  /** `to` median cost as a share of `from` median cost, weighted by `from` tasks. */
  costRatio: number;
  /** Quality signals that had enough data to be compared in at least one stratum. */
  checked: string[];
}

interface QualityCheck {
  name: string;
  get: (r: TruthRow) => Interval | null;
  better: 'lower' | 'higher';
  minN: number;
}

const QUALITY: QualityCheck[] = [
  { name: 'corrections', get: (r) => r.correction, better: 'lower', minN: MIN_TASKS_FOR_COMPARISON },
  { name: 'rule breaks', get: (r) => r.violation, better: 'lower', minN: MIN_TASKS_FOR_COMPARISON },
  { name: 'code survival', get: (r) => r.survival7, better: 'higher', minN: MIN_SURVIVAL_TASKS },
];

const isUnknownModel = (setup: string): boolean => /\+ unknown$/.test(setup);

/** Quality signals compared, or null when the cheaper one is clearly worse on any of them. */
function qualityHolds(cheap: TruthRow, dear: TruthRow): string[] | null {
  const compared: string[] = [];
  for (const q of QUALITY) {
    const c = q.get(cheap);
    const d = q.get(dear);
    if (!c || !d || c.n < q.minN || d.n < q.minN) continue;
    compared.push(q.name);
    if (!clearlyDifferent(c, d)) continue;
    const cheapWorse = q.better === 'lower' ? c.value > d.value : c.value < d.value;
    if (cheapWorse) return null;
  }
  return compared;
}

/** Every lever per (from, to) pair, biggest estimated saving first. */
export function findSavings(strata: readonly Stratum[]): SavingsLever[] {
  const byPair = new Map<string, SavingsLever & { ratioWeight: number }>();
  for (const s of strata) {
    const rows = s.rows.filter((r) => r.enoughData && r.medianCost !== null && !isUnknownModel(r.setup));
    for (const dear of rows) {
      for (const cheap of rows) {
        if (cheap === dear) continue;
        const dc = dear.medianCost!;
        const cc = cheap.medianCost!;
        if (!(cc.value < dc.value) || !clearlyDifferent(cc, dc) || dc.value <= 0) continue;
        const checked = qualityHolds(cheap, dear);
        if (checked === null || checked.length === 0) continue;
        const key = `${dear.setup}→${cheap.setup}`;
        let lever = byPair.get(key);
        if (!lever) {
          lever = { from: dear.setup, to: cheap.setup, strata: [], fromTasks: 0, estimatedUsd: 0, costRatio: 0, checked: [], ratioWeight: 0 };
          byPair.set(key, lever);
        }
        lever.strata.push(s.label);
        lever.fromTasks += dear.tasks;
        lever.estimatedUsd += dear.tasks * (dc.value - cc.value);
        lever.ratioWeight += dear.tasks * (cc.value / dc.value);
        for (const c of checked) if (!lever.checked.includes(c)) lever.checked.push(c);
      }
    }
  }
  return [...byPair.values()]
    .map(({ ratioWeight, ...l }) => ({ ...l, costRatio: l.fromTasks > 0 ? ratioWeight / l.fromTasks : 1 }))
    .sort((a, b) => b.estimatedUsd - a.estimatedUsd || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** The headline sentence for the biggest lever (null when there is none). */
export function savingsHeadline(levers: readonly SavingsLever[]): { title: string; body: string } | null {
  const top = levers[0];
  if (!top || top.estimatedUsd < 1) return null;
  const kinds = top.strata.length === 1 ? `1 kind of work (${top.strata[0]})` : `${top.strata.length} kinds of work (${top.strata.slice(0, 3).join('; ')}${top.strata.length > 3 ? '; …' : ''})`;
  return {
    title: 'Biggest saving in your logs',
    body:
      `In ${kinds}, ${top.to} showed no clear quality loss against ${top.from} ` +
      `(compared on ${top.checked.join(', ')}) at about ${Math.round(top.costRatio * 100)}% of the median cost per task. ` +
      `Using it for those ${top.fromTasks} tasks would have cost about $${Math.round(top.estimatedUsd).toLocaleString('en-US')} less (API-price equivalent). ` +
      'This is from your logs, not a controlled test: "no clear loss" is not "equal". Replay a few of those tasks before switching: `benchstick harvest`, then `benchstick run --dry-run`.',
  };
}
