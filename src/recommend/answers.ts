/**
 * Answers from ranked cells: what to use, the cost-vs-quality front, and the
 * company scoreboard. Pure functions over RankCell (src/recommend/rank.ts).
 *
 * Decision rules (and why they are this strict):
 *
 *  - CLEARLY BEST: the top setup beats every other one with the 95% bootstrap
 *    interval of P(top beats other) entirely above 50%. Interval OVERLAP is
 *    not used: the pairwise interval comes from the same bootstrap draws, so
 *    it tests the difference directly.
 *
 *  - TOP GROUP: setups NOT clearly worse than the top one. With little data
 *    this is often everyone, and the answer is "no clear winner". "Not
 *    clearly worse" is NOT evidence of "as good".
 *
 *  - GOOD ENOUGH (the plan's "cheapest setup that is still good enough"):
 *    a cheaper setup counts as good enough only when the LOWER end of the 95%
 *    interval of P(cheaper beats best) is at least NONINFERIOR_FLOOR (40%).
 *    That is a non-inferiority test: it needs evidence that the cheaper setup
 *    loses at most a little more often than it wins. With thin data the
 *    interval is wide, the floor is not reached, and the answer is "not
 *    enough data to say the cheaper one is as good" instead of quietly
 *    recommending the cheapest setup.
 *
 *  - EARLY cells (fewer than THIN_TASKS = 10 tasks) get a ranking but no
 *    recommendation: with 5 tasks that all went one way the bootstrap has no
 *    spread and would look certain when it is not.
 *
 *  - The plan's example "96% of the quality at 30% of the cost" assumes a
 *    quality scale with a meaningful ratio. Bradley-Terry gives none (only
 *    win probabilities), so we say "wins 47% of head-to-heads against the
 *    best (95%: 41-53%) at 30% of the cost" instead.
 */
import { pairKey } from '../stats/bradley-terry.ts';
import { ALL, LEVEL_LABELS, MIN_RANK_TASKS, THIN_TASKS, type Level, type RankCell, type RankRow, type SetupInfo } from './rank.ts';

export const NONINFERIOR_FLOOR = 0.4;

export type AnswerStatus = 'clear-best' | 'top-group' | 'not-enough-data' | 'single-setup';

export interface ValuePick {
  setup: RankRow;
  /** cost(value) / cost(best). */
  costRatio: number;
  /** P(value beats best) with its 95% interval. */
  pBeatsBest: { p: number; low: number; high: number };
}

export interface CellAnswer {
  cell: RankCell;
  status: AnswerStatus;
  best: RankRow | null;
  topGroup: RankRow[];
  value: ValuePick | null;
  /** What to use: the good-enough cheaper setup, else the clear best, else nothing. */
  recommended: RankRow | null;
  /** Why value was not offered (e.g. cheaper setups not proven as good). */
  valueNote: string | null;
  sentence: string;
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;
export const money = (x: number | null): string => (x === null ? 'cost unknown' : x === 0 ? 'free' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);

export function pairInterval(cell: RankCell, a: string, b: string): { p: number; low: number; high: number } | null {
  return cell.fit?.pairwise.get(pairKey(a, b)) ?? null;
}

export function answerCell(cell: RankCell, opts: { floor?: number } = {}): CellAnswer {
  const floor = opts.floor ?? NONINFERIOR_FLOOR;
  const label = cell.taskType === ALL ? 'All task types' : cell.taskType;
  if (cell.status !== 'ranked' || cell.rows.length === 0) {
    return {
      cell,
      status: cell.status === 'single-setup' ? 'single-setup' : 'not-enough-data',
      best: null,
      topGroup: [],
      value: null,
      recommended: null,
      valueNote: null,
      sentence:
        cell.status === 'single-setup'
          ? `${label}: only one setup graded, nothing to compare.`
          : `${label}: not enough data (${cell.tasks} compared task(s); ${MIN_RANK_TASKS} needed).`,
    };
  }
  const best = cell.rows[0]!;
  const others = cell.rows.slice(1);
  const clearlyWorse = (x: RankRow): boolean => (pairInterval(cell, best.id, x.id)?.low ?? 0) > 0.5;
  const topGroup = [best, ...others.filter((x) => !clearlyWorse(x))];
  const status: AnswerStatus = topGroup.length === 1 ? 'clear-best' : 'top-group';

  let value: ValuePick | null = null;
  let valueNote: string | null = null;
  if (best.medianCostUsd === null) {
    valueNote = `The best setup's cost is unknown, so cheaper alternatives cannot be judged.`;
  } else {
    const cheaper = others
      .filter((x) => x.medianCostUsd !== null && x.medianCostUsd < best.medianCostUsd!)
      .sort((x, y) => x.medianCostUsd! - y.medianCostUsd! || y.logStrength - x.logStrength);
    for (const x of cheaper) {
      const iv = pairInterval(cell, x.id, best.id);
      if (iv && iv.low >= floor) {
        value = { setup: x, costRatio: best.medianCostUsd === 0 ? 1 : x.medianCostUsd! / best.medianCostUsd!, pBeatsBest: iv };
        break;
      }
    }
    if (!value && cheaper.length > 0) {
      valueNote = `${cheaper.length} cheaper setup(s), none proven as good: the lower end of P(beats ${best.id}) is below ${pct(floor)}.`;
    }
  }
  // Guard: with few tasks the bootstrap can have no spread at all (5 wins out
  // of 5, or 5 ties out of 5, look "certain"). No recommendation is made from
  // an early cell; the ranking is still shown.
  if (cell.early) {
    return {
      cell,
      status,
      best,
      topGroup,
      value: null,
      recommended: null,
      valueNote: `At least ${THIN_TASKS} tasks are needed before Benchstick recommends a setup or calls a cheaper one as good.`,
      sentence: `${label}: early (${cell.tasks} tasks). ${best.id} ranks first; no recommendation until ${THIN_TASKS} tasks.`,
    };
  }
  const recommended = value?.setup ?? (status === 'clear-best' ? best : null);
  const early = '';
  let sentence: string;
  if (value) {
    sentence =
      `${label} → ${value.setup.id}: wins ${pct(value.pBeatsBest.p)} of head-to-heads against the top setup ${best.id} ` +
      `(95%: ${pct(value.pBeatsBest.low)}–${pct(value.pBeatsBest.high)}) at ${pct(value.costRatio)} of its cost ` +
      `(${money(value.setup.medianCostUsd)} vs ${money(best.medianCostUsd)} per task; ${cell.tasks} tasks${early}).`;
  } else if (status === 'clear-best') {
    sentence = `${label} → ${best.id}: clearly ahead of every other setup (${cell.tasks} tasks${early}; ${money(best.medianCostUsd)} per task).`;
  } else {
    sentence =
      `${label}: no clear winner (${cell.tasks} tasks${early}). ${best.id} ranks first; ` +
      `${topGroup.slice(1).map((r) => r.id).join(', ')} ${topGroup.length > 2 ? 'are' : 'is'} not clearly worse.`;
  }
  return { cell, status, best, topGroup, value, recommended, valueNote, sentence };
}

// ------------------------------------------------------------------ Pareto

export interface ParetoPoint {
  setup: RankRow;
  onFront: boolean;
  /** Setup that beats this one on both cost and quality (point estimates). */
  dominatedBy: string | null;
}

export interface ParetoResult {
  cell: RankCell;
  points: ParetoPoint[];
  /** Setups left out because their cost is unknown. */
  unknownCost: string[];
  note: string;
}

/**
 * Cost (median per task) vs quality (expected win rate vs the field).
 * A point is on the front when no other setup is at least as cheap AND at
 * least as good, and strictly better on one. Point estimates only: the note
 * says so, because a setup just off the front is usually within noise.
 */
export function paretoFront(cell: RankCell): ParetoResult {
  const known = cell.rows.filter((r) => r.medianCostUsd !== null);
  const points: ParetoPoint[] = known
    .map((r) => {
      const dom = known.find(
        (o) =>
          o.id !== r.id &&
          o.medianCostUsd! <= r.medianCostUsd! &&
          o.winRate >= r.winRate &&
          (o.medianCostUsd! < r.medianCostUsd! || o.winRate > r.winRate),
      );
      return { setup: r, onFront: !dom, dominatedBy: dom?.id ?? null };
    })
    .sort((a, b) => a.setup.medianCostUsd! - b.setup.medianCostUsd! || b.setup.winRate - a.setup.winRate);
  return {
    cell,
    points,
    unknownCost: cell.rows.filter((r) => r.medianCostUsd === null).map((r) => r.id),
    note:
      'Front uses point estimates. Quality = expected share of head-to-heads won against the other setups here; see the 95% intervals before reading a small gap as real.',
  };
}

// --------------------------------------------------------------- scoreboard

export interface CompanyEntry {
  company: string;
  /** The company's best setup in this cell. */
  setup: RankRow;
}

export interface ScoreboardRow {
  taskType: string;
  level: Level;
  tasks: number;
  status: 'clear-winner' | 'no-clear-winner' | 'not-enough-data' | 'one-company';
  winner: string | null;
  /** Companies whose best setup is not clearly worse than the top company's best. */
  topGroup: string[];
  companies: CompanyEntry[];
  sentence: string;
}

export interface Scoreboard {
  rows: ScoreboardRow[];
  /** Per level: company -> task types it clearly wins. */
  wins: Array<{ level: Level; company: string; types: string[] }>;
  notes: string[];
}

/**
 * Which company wins which task type, across all projects. A company is
 * represented by its best setup in the cell; it "wins" only when every other
 * company's best setup is clearly worse.
 */
export function companyScoreboard(cells: readonly RankCell[]): Scoreboard {
  const rows: ScoreboardRow[] = [];
  for (const cell of cells) {
    if (cell.project !== ALL) continue;
    const label = cell.taskType;
    if (cell.status !== 'ranked') {
      rows.push({ taskType: label, level: cell.level, tasks: cell.tasks, status: 'not-enough-data', winner: null, topGroup: [], companies: [], sentence: `${label}: not enough data (${cell.tasks} task(s)).` });
      continue;
    }
    const bestOf = new Map<string, RankRow>();
    for (const r of cell.rows) if (!bestOf.has(r.company)) bestOf.set(r.company, r);
    const companies = [...bestOf.entries()].map(([company, setup]) => ({ company, setup }));
    if (companies.length < 2) {
      rows.push({ taskType: label, level: cell.level, tasks: cell.tasks, status: 'one-company', winner: null, topGroup: companies.map((c) => c.company), companies, sentence: `${label}: only ${companies[0]?.company ?? 'one company'} was tested.` });
      continue;
    }
    const top = companies[0]!;
    const notWorse = companies.slice(1).filter((c) => (pairInterval(cell, top.setup.id, c.setup.id)?.low ?? 0) <= 0.5);
    const clear = notWorse.length === 0;
    rows.push({
      taskType: label,
      level: cell.level,
      tasks: cell.tasks,
      status: clear ? 'clear-winner' : 'no-clear-winner',
      winner: clear ? top.company : null,
      topGroup: [top.company, ...notWorse.map((c) => c.company)],
      companies,
      sentence: clear
        ? `${label}: ${top.company} wins (best setup ${top.setup.id}; ${cell.tasks} tasks${cell.early ? ', early' : ''}).`
        : `${label}: no clear winner between ${[top, ...notWorse].map((c) => c.company).join(', ')} (${cell.tasks} tasks${cell.early ? ', early' : ''}).`,
    });
  }
  const wins = new Map<string, { level: Level; company: string; types: string[] }>();
  for (const r of rows) {
    if (!r.winner) continue;
    const k = `${r.level}|${r.winner}`;
    const e = wins.get(k) ?? { level: r.level, company: r.winner, types: [] };
    e.types.push(r.taskType);
    wins.set(k, e);
  }
  return {
    rows,
    wins: [...wins.values()].sort((a, b) => a.level.localeCompare(b.level) || b.types.length - a.types.length || a.company.localeCompare(b.company)),
    notes: [
      'Each company is represented by its best setup in a task type. Picking the best of several setups favours companies you tested more setups of; the "clearly worse" test only partly corrects for that.',
      `Neutral-arena rows (${LEVEL_LABELS.model}) answer "which company's model is better"; real-tool rows answer "which company's product is better for you".`,
    ],
  };
}

// ---------------------------------------------------------------- cards

export interface ObservationalFinding {
  stratum: string;
  finding: string;
}

export interface ProjectCard {
  project: string;
  projectLabel: string;
  /** Answers per level, task types first, "all types" last. */
  levels: Array<{ level: Level; answers: CellAnswer[] }>;
  /** Mode A (scan) findings for this project: observational, labelled as such. */
  observational: ObservationalFinding[];
  headline: string;
}

export function projectCards(cells: readonly RankCell[], observational: Map<string, ObservationalFinding[]> = new Map()): ProjectCard[] {
  const byProject = new Map<string, RankCell[]>();
  for (const c of cells) if (c.project !== ALL) byProject.set(c.project, [...(byProject.get(c.project) ?? []), c]);
  for (const p of observational.keys()) if (!byProject.has(p)) byProject.set(p, []);
  const cards: ProjectCard[] = [];
  for (const [project, cs] of byProject) {
    const levels: ProjectCard['levels'] = [];
    for (const level of ['setup', 'model'] as const) {
      const lc = cs.filter((c) => c.level === level);
      if (lc.length === 0) continue;
      const answers = lc
        .sort((a, b) => (a.taskType === ALL ? 1 : 0) - (b.taskType === ALL ? 1 : 0) || b.tasks - a.tasks || a.taskType.localeCompare(b.taskType))
        .map((c) => answerCell(c));
      levels.push({ level, answers });
    }
    const definite = levels.flatMap((l) => l.answers.filter((a) => a.recommended && a.cell.taskType !== ALL).map((a) => `${a.cell.taskType} → ${a.recommended!.id}`));
    const label = cs[0]?.projectLabel ?? project.split(/[\\/]/).filter(Boolean).pop() ?? project;
    cards.push({
      project,
      projectLabel: label,
      levels,
      observational: observational.get(project) ?? [],
      headline: definite.length ? `${label}: ${definite.join('; ')}.` : `${label}: no definite recommendation yet (not enough replayed and graded tasks).`,
    });
  }
  return cards.sort((a, b) => a.projectLabel.localeCompare(b.projectLabel));
}

/** Setups without a ranking row, used when a cell could not be ranked. */
export function describeSetup(s: SetupInfo): string {
  return `${s.id} (${s.company}, ${s.runs} run(s), ${money(s.medianCostUsd)} per task)`;
}
