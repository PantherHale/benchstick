/**
 * P1 aggregation: per-setup numbers WITH 95% confidence intervals, and the
 * same numbers within each task type + difficulty band ("stratum").
 *
 * Thin-data labelling, in one place:
 *  - A setup (or a setup inside a stratum) with fewer than
 *    MIN_TASKS_FOR_COMPARISON tasks is "not enough data": shown muted, never
 *    used in a finding.
 *  - A rate whose interval is wider than WIDE_INTERVAL (30 points) is
 *    labelled "wide": the number could easily be far off.
 *  - Survival needs MIN_SURVIVAL_TASKS measured tasks before it is used in a
 *    finding (few tasks reach the 30-day mark early on).
 *  - A finding ("A has fewer corrections than B") is only stated when both
 *    setups have enough data in the SAME stratum AND their 95% intervals do
 *    not overlap. Everything else is "no clear difference", which is the
 *    honest answer for most personal datasets.
 */
import {
  MIN_TASKS_FOR_COMPARISON,
  primaryModel,
  setupKey,
  type ScoredTask,
} from './aggregate.ts';
import {
  BANDS,
  TASK_TYPES,
  TASK_TYPE_LABELS,
  classifyTask,
  type DifficultyBand,
  type TaskClassification,
  type TaskType,
} from '../tasks/classify.ts';
import { bootstrapMean, bootstrapMedian, clearlyDifferent, width, wilson, type Interval } from '../stats/ci.ts';
import type { RuleId } from '../signals/rules.ts';
import type { SurvivalStatus } from '../survival/survival.ts';

export const WIDE_INTERVAL = 0.3;
export const MIN_SURVIVAL_TASKS = 10;

export interface TruthRow {
  setup: string;
  tasks: number;
  /** Share of tasks with >= 1 correction, over tasks where corrections could be measured (English). */
  correction: Interval | null;
  /** Tasks left out of the correction rate because a prompt was not English. */
  correctionUnmeasured: number;
  interrupt: Interval | null;
  /** Share of rule-checked tasks with >= 1 violation. */
  violation: Interval | null;
  violationsByRule: Partial<Record<RuleId, number>>;
  /** Mean task-level survival rate at 7 / 30 days, over tasks where that checkpoint is measured. */
  survival7: Interval | null;
  survival30: Interval | null;
  /** Share of code tasks whose lines reached trunk (landed / (landed + not-landed)). */
  landed: Interval | null;
  survivalStatus: Partial<Record<SurvivalStatus, number>>;
  medianCost: Interval | null;
  medianDuration: Interval | null;
  enoughData: boolean;
}

export interface Stratum {
  type: TaskType;
  band: DifficultyBand;
  label: string;
  tasks: number;
  rows: TruthRow[];
  findings: string[];
}

/** Classification of a task: stored (P1 scans) or computed now (P0-era rows). */
export function classificationOf(t: ScoredTask): TaskClassification {
  return t.truth?.classification ?? classifyTask(t.task, { cwd: t.projectPath });
}

function seedFor(label: string): { seed: number } {
  let h = 2166136261;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 16777619);
  return { seed: h >>> 0 };
}

export function truthRow(setup: string, ts: ScoredTask[]): TruthRow {
  const measuredCorr = ts.filter((t) => t.signals.correctionsMeasured !== false);
  const checked = ts.filter((t) => t.truth?.violations != null);
  const byRule: Partial<Record<RuleId, number>> = {};
  for (const t of checked) for (const v of t.truth!.violations!) byRule[v.rule] = (byRule[v.rule] ?? 0) + 1;

  const status: Partial<Record<SurvivalStatus, number>> = {};
  const s7: number[] = [];
  const s30: number[] = [];
  let landedTasks = 0;
  let notLanded = 0;
  for (const t of ts) {
    const s = t.truth?.survival;
    if (!s) continue;
    status[s.status] = (status[s.status] ?? 0) + 1;
    if (s.status === 'measured') {
      landedTasks++;
      const c7 = s.checkpoints.find((c) => c.days === 7);
      const c30 = s.checkpoints.find((c) => c.days === 30);
      if (c7?.rate != null) s7.push(c7.rate);
      if (c30?.rate != null) s30.push(c30.rate);
    } else if (s.status === 'not-landed') {
      notLanded++;
    }
  }
  const costs = ts.map((t) => t.cost.usd).filter((c): c is number => c !== null);
  return {
    setup,
    tasks: ts.length,
    correction: wilson(measuredCorr.filter((t) => t.signals.corrections >= 1).length, measuredCorr.length),
    correctionUnmeasured: ts.length - measuredCorr.length,
    interrupt: wilson(ts.filter((t) => t.signals.interrupts >= 1).length, ts.length),
    violation: wilson(checked.filter((t) => t.truth!.violations!.length > 0).length, checked.length),
    violationsByRule: byRule,
    survival7: bootstrapMean(s7, seedFor(`${setup}:s7`)),
    survival30: bootstrapMean(s30, seedFor(`${setup}:s30`)),
    landed: wilson(landedTasks, landedTasks + notLanded),
    survivalStatus: status,
    medianCost: bootstrapMedian(costs, seedFor(`${setup}:cost`)),
    medianDuration: bootstrapMedian(
      ts.map((t) => t.signals.durationMs),
      seedFor(`${setup}:dur`),
    ),
    enoughData: ts.length >= MIN_TASKS_FOR_COMPARISON,
  };
}

/** How tasks are grouped into rows: by default tool + primary model. */
export type SetupKeyOf = (t: ScoredTask) => string;
const defaultKeyOf: SetupKeyOf = (t) => setupKey(t.tool, primaryModel(t.task));

function groupBySetup(tasks: ScoredTask[], keyOf: SetupKeyOf): Map<string, ScoredTask[]> {
  const m = new Map<string, ScoredTask[]>();
  for (const t of tasks) {
    const k = keyOf(t);
    const list = m.get(k);
    if (list) list.push(t);
    else m.set(k, [t]);
  }
  return m;
}

function sortRows(rows: TruthRow[]): TruthRow[] {
  return rows.sort((a, b) => b.tasks - a.tasks || (a.setup < b.setup ? -1 : a.setup > b.setup ? 1 : 0));
}

export function buildTruthRows(tasks: ScoredTask[], keyOf: SetupKeyOf = defaultKeyOf): TruthRow[] {
  return sortRows([...groupBySetup(tasks, keyOf)].map(([setup, ts]) => truthRow(setup, ts)));
}

export function isWide(iv: Interval | null): boolean {
  return iv !== null && width(iv) > WIDE_INTERVAL;
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;

interface Metric {
  name: string;
  get: (r: TruthRow) => Interval | null;
  better: 'lower' | 'higher';
  usable: (r: TruthRow, iv: Interval) => boolean;
  fmt: (x: number) => string;
  phrase: [better: string, worse: string];
}

const METRICS: Metric[] = [
  {
    name: 'corrections',
    get: (r) => r.correction,
    better: 'lower',
    usable: (_r, iv) => iv.n >= MIN_TASKS_FOR_COMPARISON,
    fmt: pct,
    phrase: ['fewer corrections', 'more corrections'],
  },
  {
    name: 'survival',
    get: (r) => r.survival7,
    better: 'higher',
    usable: (_r, iv) => iv.n >= MIN_SURVIVAL_TASKS,
    fmt: pct,
    phrase: ['more code surviving 7 days', 'less code surviving 7 days'],
  },
  {
    name: 'violations',
    get: (r) => r.violation,
    better: 'lower',
    usable: (_r, iv) => iv.n >= MIN_TASKS_FOR_COMPARISON,
    fmt: pct,
    phrase: ['fewer rule violations', 'more rule violations'],
  },
  {
    name: 'cost',
    get: (r) => r.medianCost,
    better: 'lower',
    usable: (_r, iv) => iv.n >= MIN_TASKS_FOR_COMPARISON,
    fmt: (x) => `$${x.toFixed(2)}`,
    phrase: ['lower median cost', 'higher median cost'],
  },
];

/** Plain-English findings for setups with enough data whose 95% intervals do not overlap. */
export function findingsFor(rows: TruthRow[]): string[] {
  const eligible = rows.filter((r) => r.enoughData);
  const out: string[] = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i]!;
      const b = eligible[j]!;
      for (const m of METRICS) {
        const ia = m.get(a);
        const ib = m.get(b);
        if (!ia || !ib || !m.usable(a, ia) || !m.usable(b, ib) || !clearlyDifferent(ia, ib)) continue;
        const aBetter = m.better === 'lower' ? ia.value < ib.value : ia.value > ib.value;
        const [win, lose, wi, li] = aBetter ? [a, b, ia, ib] : [b, a, ib, ia];
        out.push(`${win.setup}: ${m.phrase[0]} than ${lose.setup} (${m.fmt(wi.value)} vs ${m.fmt(li.value)}; 95% intervals do not overlap)`);
      }
    }
  }
  return out;
}

/** One table per type + band that has tasks, ordered by task count. */
export function buildStrata(tasks: ScoredTask[], keyOf: SetupKeyOf = defaultKeyOf): Stratum[] {
  const groups = new Map<string, { type: TaskType; band: DifficultyBand; tasks: ScoredTask[] }>();
  for (const t of tasks) {
    const c = classificationOf(t);
    const key = `${c.type}/${c.band}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { type: c.type, band: c.band, tasks: [] }));
    g.tasks.push(t);
  }
  const order = (s: { type: TaskType; band: DifficultyBand }): number => TASK_TYPES.indexOf(s.type) * 10 + BANDS.indexOf(s.band);
  return [...groups.values()]
    .map((g) => {
      const rows = buildTruthRows(g.tasks, keyOf);
      return {
        type: g.type,
        band: g.band,
        label: `${TASK_TYPE_LABELS[g.type]} · ${g.band}`,
        tasks: g.tasks.length,
        rows,
        findings: findingsFor(rows),
      };
    })
    .sort((a, b) => b.tasks - a.tasks || order(a) - order(b));
}

/** Task counts per type and band (for the report's mix table). */
export function mixCounts(tasks: ScoredTask[]): { byType: Map<TaskType, number>; byBand: Map<DifficultyBand, number>; lowConfidence: number; nonEnglish: number } {
  const byType = new Map<TaskType, number>();
  const byBand = new Map<DifficultyBand, number>();
  let lowConfidence = 0;
  let nonEnglish = 0;
  for (const t of tasks) {
    const c = classificationOf(t);
    byType.set(c.type, (byType.get(c.type) ?? 0) + 1);
    byBand.set(c.band, (byBand.get(c.band) ?? 0) + 1);
    if (c.confidence === 'low') lowConfidence++;
    if (c.language === 'other') nonEnglish++;
  }
  return { byType, byBand, lowConfidence, nonEnglish };
}
