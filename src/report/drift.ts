/**
 * "Did it get worse for me?": each setup's latest RECENT_DAYS against its own
 * earlier tasks.
 *
 * People notice when a model or tool feels worse, and public benchmarks rarely
 * show it. This answers from the user's own tasks with the report's usual strict
 * test: the two periods are compared only inside the same task type and
 * difficulty band, each period needs MIN_TASKS_FOR_COMPARISON tasks there, and
 * a change is stated only when the 95% intervals do not overlap.
 *
 * The latest period ends at the newest task in the scan (not today), so a report
 * built from old logs still compares like with like; the report prints the dates.
 *
 * Next to any change it lists what else changed between the two periods (tool
 * version, effort setting, context size), because those are the usual causes
 * and the user can act on them. Survival is not compared: recent tasks have not
 * reached their checkpoints yet.
 */
import { primaryModel, setupKey, MIN_TASKS_FOR_COMPARISON, type ScoredTask } from './aggregate.ts';
import { taskEffort } from './effort.ts';
import { escapeHtml as esc } from './escape.ts';
import { buildStrata, classificationOf, type TruthRow } from './truth.ts';
import { TASK_TYPE_LABELS } from '../tasks/classify.ts';
import { clearlyDifferent, medianOf, type Interval } from '../stats/ci.ts';
import { RULE_LABELS, type RuleId } from '../signals/rules.ts';

export const RECENT_DAYS = 14;
const DAY_MS = 86_400_000;
const SEP = ' ⟂ ';
const SYNTHETIC_MODEL = '<synthetic>';
/** A change of at least this share in how often the usual effort level was used is worth naming. */
const EFFORT_SHIFT = 0.2;
/** Median context this many times larger (or smaller) is worth naming. */
const CONTEXT_FACTOR = 1.5;
/** A worse change is "mostly one project" when one folder has at least this share of its problem tasks... */
const MOSTLY_SHARE = 0.5;
/** ...and there are at least this many problem tasks. */
const MOSTLY_MIN_TASKS = 5;

type Period = 'earlier' | 'recent';

export interface DriftChange {
  setup: string;
  stratum: string;
  metric: string;
  earlier: number;
  recent: number;
  earlierTasks: number;
  recentTasks: number;
  /** True when the recent period is worse on this metric. */
  worse: boolean;
  /** For rule breaks: the rule broken most often in the recent period. */
  topRule?: string;
  /**
   * When most recent tasks with the problem come from one project folder (its last path part):
   * `tasks` of the `of` problem tasks were there, and `projectTasks` of all `allTasks` recent tasks.
   */
  mostlyIn?: { project: string; tasks: number; of: number; projectTasks: number; allTasks: number };
}

export interface PeriodProfile {
  tasks: number;
  /** Most common tool versions, most used first (at most 2). */
  versions: string[];
  /** Effort settings with their share of tasks, most used first. */
  efforts: { effort: string; share: number }[];
  /** Median context size of a main-thread reply, in tokens (input + cache read + cache write). */
  medianContext: number | null;
}

export interface SetupDrift {
  setup: string;
  earlier: PeriodProfile;
  recent: PeriodProfile;
}

export interface DriftReport {
  /** Start of the latest period (ISO). */
  cutoff: string;
  /** Start of the newest task in the scan: the end of the latest period (ISO). */
  newest: string;
  /** Setup + kind-of-work pairs with enough tasks in both periods to be compared. */
  compared: number;
  changes: DriftChange[];
  /** Setups with enough tasks in both periods. */
  setups: SetupDrift[];
}

interface Metric {
  name: string;
  get: (r: TruthRow) => Interval | null;
  fmt: (v: number) => string;
}

const pctFmt = (v: number): string => `${Math.round(v * 100)}%`;
const usdFmt = (v: number): string => `$${v.toFixed(2)}`;

/** All "lower is better". */
const METRICS: Metric[] = [
  { name: 'corrections', get: (r) => r.correction, fmt: pctFmt },
  { name: 'interruptions', get: (r) => r.interrupt, fmt: pctFmt },
  { name: 'rule breaks', get: (r) => r.violation, fmt: pctFmt },
  { name: 'median cost per task', get: (r) => r.medianCost, fmt: usdFmt },
];

export const formatMetric = (metric: string, v: number): string => (METRICS.find((m) => m.name === metric) ?? METRICS[0]!).fmt(v);

const baseSetup = (t: ScoredTask): string => setupKey(t.tool, primaryModel(t.task));

function newestStart(tasks: readonly ScoredTask[]): number | null {
  let newest = -Infinity;
  for (const t of tasks) {
    const ms = Date.parse(t.task.startedAt);
    if (ms > newest) newest = ms;
  }
  return Number.isFinite(newest) ? newest : null;
}

const periodOf = (t: ScoredTask, cutoff: number): Period => (Date.parse(t.task.startedAt) >= cutoff ? 'recent' : 'earlier');

function topShares(values: readonly string[]): { value: string; share: number }[] {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, n]) => ({ value, share: n / values.length }));
}

function profile(tasks: readonly ScoredTask[]): PeriodProfile {
  const versions = tasks.map((t) => t.task.toolVersion).filter((v): v is string => typeof v === 'string');
  const efforts = tasks.map((t) => taskEffort(t.task)).filter((e): e is string => e !== null);
  const contexts: number[] = [];
  for (const t of tasks) {
    for (const e of t.task.events) {
      if (e.kind !== 'assistant' || e.isSidechain || e.model === SYNTHETIC_MODEL || !e.usage) continue;
      contexts.push(e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens);
    }
  }
  return {
    tasks: tasks.length,
    versions: topShares(versions).slice(0, 2).map((v) => v.value),
    efforts: topShares(efforts).map((e) => ({ effort: e.value, share: e.share })),
    medianContext: contexts.length > 0 ? medianOf(contexts) : null,
  };
}

function mostBroken(r: TruthRow): string | undefined {
  const top = (Object.entries(r.violationsByRule) as [RuleId, number][]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return top ? RULE_LABELS[top[0]] : undefined;
}

/** Changes inside one stratum, and how many setups had enough tasks in both periods there. */
function changesIn(rows: readonly TruthRow[], stratum: string): { changes: DriftChange[]; compared: number } {
  const bySetup = new Map<string, Partial<Record<Period, TruthRow>>>();
  for (const r of rows) {
    const i = r.setup.lastIndexOf(SEP);
    const setup = r.setup.slice(0, i);
    const period = r.setup.slice(i + SEP.length) as Period;
    bySetup.set(setup, { ...bySetup.get(setup), [period]: r });
  }
  const changes: DriftChange[] = [];
  let compared = 0;
  for (const [setup, p] of bySetup) {
    const a = p.earlier;
    const b = p.recent;
    if (!a || !b || !a.enoughData || !b.enoughData) continue;
    compared++;
    for (const m of METRICS) {
      const ia = m.get(a);
      const ib = m.get(b);
      if (!ia || !ib || ia.n < MIN_TASKS_FOR_COMPARISON || ib.n < MIN_TASKS_FOR_COMPARISON || !clearlyDifferent(ia, ib)) continue;
      const topRule = m.name === 'rule breaks' ? mostBroken(b) : undefined;
      changes.push({ setup, stratum, metric: m.name, earlier: ia.value, recent: ib.value, earlierTasks: a.tasks, recentTasks: b.tasks, worse: ib.value > ia.value, ...(topRule ? { topRule } : {}) });
    }
  }
  return { changes, compared };
}

/** Which tasks count as having the problem a metric measures (cost has none). */
const PROBLEM: Record<string, (t: ScoredTask) => boolean> = {
  corrections: (t) => t.signals.corrections >= 1,
  interruptions: (t) => t.signals.interrupts >= 1,
  'rule breaks': (t) => (t.truth?.violations?.length ?? 0) > 0,
};

const stratumOf = (t: ScoredTask): string => {
  const c = classificationOf(t);
  return `${TASK_TYPE_LABELS[c.type]} · ${c.band}`;
};
export const folderName = (p: string | null): string => (p ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '(no folder)';

/** The project folder most of the recent problem tasks behind a change came from, if one dominates. */
function mostlyIn(c: DriftChange, recent: readonly ScoredTask[]): DriftChange['mostlyIn'] {
  const hasProblem = PROBLEM[c.metric];
  if (!hasProblem) return undefined;
  const problems = new Map<string, number>();
  const all = new Map<string, number>();
  let of = 0;
  for (const t of recent) {
    if (baseSetup(t) !== c.setup || stratumOf(t) !== c.stratum) continue;
    const name = folderName(t.projectPath);
    all.set(name, (all.get(name) ?? 0) + 1);
    if (!hasProblem(t)) continue;
    of++;
    problems.set(name, (problems.get(name) ?? 0) + 1);
  }
  const top = [...problems].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  // With one folder in use there is nothing to tell apart.
  if (!top || all.size < 2 || of < MOSTLY_MIN_TASKS || top[1] / of < MOSTLY_SHARE) return undefined;
  return { project: top[0], tasks: top[1], of, projectTasks: all.get(top[0]) ?? 0, allTasks: [...all.values()].reduce((a, b) => a + b, 0) };
}

/** Relative size of a change (0..1), to list the biggest first. */
const size = (c: DriftChange): number => Math.abs(c.recent - c.earlier) / Math.max(Math.abs(c.earlier), Math.abs(c.recent), Number.EPSILON);

/** Changes between each setup's recent and earlier tasks; null when there is nothing to split. */
export function buildDrift(tasks: readonly ScoredTask[]): DriftReport | null {
  const known = tasks.filter((t) => primaryModel(t.task) !== 'unknown' && Number.isFinite(Date.parse(t.task.startedAt)));
  const newest = newestStart(known);
  if (newest === null) return null;
  const cutoff = newest - RECENT_DAYS * DAY_MS;
  const keyOf = (t: ScoredTask): string => `${baseSetup(t)}${SEP}${periodOf(t, cutoff)}`;
  const perStratum = buildStrata([...known], keyOf).map((s) => changesIn(s.rows, s.label));
  const compared = perStratum.reduce((n, s) => n + s.compared, 0);
  const recent = known.filter((t) => periodOf(t, cutoff) === 'recent');
  const changes = perStratum
    .flatMap((s) => s.changes)
    .map((c) => {
      const m = c.worse ? mostlyIn(c, recent) : undefined;
      return m ? { ...c, mostlyIn: m } : c;
    })
    .sort((x, y) => Number(y.worse) - Number(x.worse) || size(y) - size(x) || x.setup.localeCompare(y.setup) || x.stratum.localeCompare(y.stratum));

  const grouped = new Map<string, Record<Period, ScoredTask[]>>();
  for (const t of known) {
    const g = grouped.get(baseSetup(t)) ?? { earlier: [], recent: [] };
    g[periodOf(t, cutoff)].push(t);
    grouped.set(baseSetup(t), g);
  }
  const setups = [...grouped]
    .filter(([, g]) => g.earlier.length >= MIN_TASKS_FOR_COMPARISON && g.recent.length >= MIN_TASKS_FOR_COMPARISON)
    .map(([setup, g]) => ({ setup, earlier: profile(g.earlier), recent: profile(g.recent) }))
    .sort((a, b) => b.recent.tasks + b.earlier.tasks - (a.recent.tasks + a.earlier.tasks) || a.setup.localeCompare(b.setup));
  if (setups.length === 0 && changes.length === 0) return null;
  return { cutoff: new Date(cutoff).toISOString(), newest: new Date(newest).toISOString(), compared, changes, setups };
}

/** A folder with this many times its share of the tasks, in the problem tasks, points at the project rather than the setup. */
const OVER_SHARE = 1.5;

function concentrationText(m: NonNullable<DriftChange['mostlyIn']>): string {
  const problemShare = m.tasks / m.of;
  const taskShare = m.allTasks > 0 ? m.projectTasks / m.allTasks : 1;
  return (
    `Mostly in one project folder: ${m.project} (${m.tasks} of the ${m.of} tasks with the problem, from ${m.projectTasks} of all ${m.allTasks} tasks)` +
    (problemShare >= OVER_SHARE * taskShare ? ", so it may be that project's work rather than the setup." : '.')
  );
}

export function changeText(c: DriftChange): string {
  const verb = c.worse ? 'rose' : 'fell';
  return (
    `${c.setup}, ${c.stratum}: ${c.metric} ${verb} from ${formatMetric(c.metric, c.earlier)} to ${formatMetric(c.metric, c.recent)} ` +
    `(${c.earlierTasks} earlier tasks, ${c.recentTasks} in the latest ${RECENT_DAYS} days; 95% intervals do not overlap).` +
    (c.topRule ? ` Most common recently: ${c.topRule.toLowerCase()}.` : '') +
    (c.mostlyIn ? ` ${concentrationText(c.mostlyIn)}` : '')
  );
}

function effortChange(d: SetupDrift): string | null {
  const ea = d.earlier.efforts[0];
  const eb = d.recent.efforts[0];
  if (!ea || !eb) return null;
  // How often the earlier usual level was used, before and after: a near-tie that flips is not a change.
  const recentShare = d.recent.efforts.find((e) => e.effort === ea.effort)?.share ?? 0;
  if (Math.abs(recentShare - ea.share) < EFFORT_SHIFT) return null;
  if (eb.effort !== ea.effort) return `usual effort ${ea.effort} → ${eb.effort}`;
  return `${ea.effort} effort on ${Math.round(ea.share * 100)}% → ${Math.round(recentShare * 100)}% of tasks`;
}

/** What else differs between the periods, in words (empty when nothing measurable changed). */
export function whatChanged(d: SetupDrift): string[] {
  const out: string[] = [];
  const [va, vb] = [d.earlier.versions[0], d.recent.versions[0]];
  if (va && vb && va !== vb) out.push(`tool version ${va} → ${vb}`);
  const effort = effortChange(d);
  if (effort) out.push(effort);
  const ca = d.earlier.medianContext;
  const cb = d.recent.medianContext;
  if (ca && cb && (cb >= ca * CONTEXT_FACTOR || cb <= ca / CONTEXT_FACTOR)) out.push(`median context ${kTokens(ca)} → ${kTokens(cb)} tokens`);
  return out;
}

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${Math.round(n)}`);
const day = (iso: string): string => iso.slice(0, 10);
const windowText = (d: DriftReport): string => `${day(d.cutoff)} to ${day(d.newest)}`;
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

function effortCell(p: PeriodProfile): string {
  return p.efforts.length === 0 ? '—' : p.efforts.slice(0, 2).map((e) => `${e.effort} ${Math.round(e.share * 100)}%`).join(', ');
}

function profileTable(setups: readonly SetupDrift[]): string {
  const rows = setups
    .flatMap((s) =>
      (['earlier', 'recent'] as const).map((p) => {
        const pr = s[p];
        const label = p === 'recent' ? `Latest ${RECENT_DAYS} days` : 'Before';
        return `<tr><td class="private">${p === 'earlier' ? esc(s.setup) : ''}</td><td>${label}</td><td class="num">${pr.tasks}</td><td>${esc(pr.versions.join(', ') || '—')}</td><td>${esc(effortCell(pr))}</td><td class="num">${pr.medianContext === null ? '—' : kTokens(pr.medianContext)}</td></tr>`;
      }),
    )
    .join('');
  return `<table class="drift-table"><thead><tr><th>Setup</th><th>Period</th><th class="num">Tasks</th><th>Tool version</th><th>Effort</th><th class="num">Median context</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** Short alert for the top of the report when a setup clearly got worse; '' otherwise. */
export function driftAlert(d: DriftReport | null): string {
  const worse = d?.changes.filter((c) => c.worse) ?? [];
  if (!d || worse.length === 0) return '';
  const first = worse[0]!;
  const ctx = d.setups.find((s) => s.setup === first.setup);
  const why = ctx ? whatChanged(ctx) : [];
  return (
    `<aside class="honesty drift-alert" role="note"><strong>Something got worse in your latest ${RECENT_DAYS} days (${esc(windowText(d))})</strong><p class="private">${esc(changeText(first))}` +
    (why.length > 0 ? ` In the same period: ${esc(why.join('; '))}.` : '') +
    (worse.length > 1 ? ` ${worse.length - 1} more in <a href="#drift">Changes over time</a>.` : ' Details in <a href="#drift">Changes over time</a>.') +
    '</p></aside>'
  );
}

function findingsHtml(d: DriftReport): string {
  if (d.changes.length > 0) {
    const items = d.changes.map((c) => `<li class="private">${c.worse ? '<strong>Worse:</strong> ' : 'Better: '}${esc(changeText(c))}</li>`).join('');
    return `<p>${plural(d.changes.length, 'clear change')} across ${plural(d.compared, 'setup and kind-of-work pair')} compared:</p><ul>${items}</ul>`;
  }
  if (d.compared === 0) {
    return `<p>No setup had ${MIN_TASKS_FOR_COMPARISON}+ tasks in both periods within the same kind of work yet, so nothing could be compared. The table shows what each period looked like.</p>`;
  }
  return `<p>No setup got clearly better or worse (${plural(d.compared, 'setup and kind-of-work pair')} compared).</p>`;
}

/** The report's "Changes over time" section; '' when no setup has enough tasks in both periods. */
export function driftSection(d: DriftReport | null): string {
  if (!d) return '';
  const why = d.setups
    .map((s) => ({ s, w: whatChanged(s) }))
    .filter((x) => x.w.length > 0)
    .map((x) => `<li class="private">${esc(x.s.setup)}: ${esc(x.w.join('; '))}</li>`)
    .join('');
  return (
    `<section id="drift" class="drift"><h2>Changes over time</h2>` +
    `<p>Latest ${RECENT_DAYS} days: ${esc(windowText(d))} (up to the newest task in this scan), against everything before.</p>` +
    findingsHtml(d) +
    (why ? `<p>What changed between the two periods:</p><ul>${why}</ul>` : '') +
    `<p class="meta">Compared on corrections, interruptions, rule breaks and cost, only within the same task type and difficulty, with ${MIN_TASKS_FOR_COMPARISON}+ tasks in each period. Code survival is not compared because recent code has not reached its checkpoints. With many comparisons an occasional change can be chance: trust one more when it shows up in several kinds of work or again in your next scan. Your own work changes too (new projects, harder asks), so treat a change as a reason to look, not proof. A lower effort setting or a much larger context are common causes you can change yourself.</p>` +
    (d.setups.length > 0 ? profileTable(d.setups) : '') +
    '</section>'
  );
}
