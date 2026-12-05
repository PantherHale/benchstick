/**
 * Skill / plugin / MCP / agent impact report (P8).
 *
 * Two kinds of evidence, never mixed, always labelled:
 *
 * 1. CONTROLLED (replay): setups that differ ONLY by an add-on variant
 *    (`claude-code:<model>` vs `claude-code:<model>+<variant>`, see
 *    src/replay/variants.ts), run on the same tasks. Each (task, run index)
 *    pair gives one quality verdict (src/recommend/outcomes.ts qualityVerdict);
 *    P(with beats without) gets a 95% cluster-bootstrap interval over tasks.
 *    Verdict: "helps" when the whole interval is above 0.5, "hurts" when below,
 *    "no clear effect" otherwise; fewer than 10 tasks: "not enough data".
 *    This is the only evidence badges accept.
 *
 * 2. OBSERVATIONAL (scan): tasks where the add-on was USED (its tool was
 *    called, its skill activated, its subagent started, its plugin command
 *    typed) vs tasks without it, compared only inside the same setup + task
 *    type + difficulty band. People reach for an add-on on particular tasks,
 *    so this can only point at something worth replaying. It cannot see an
 *    add-on that is installed but never invoked, so it cannot measure the
 *    context an add-on costs on every session.
 *
 * Pure and offline.
 */
import { setupOf, type ScoredTask } from '../report/aggregate.ts';
import { classificationOf } from '../report/truth.ts';
import { bootstrapBT, pairKey, type Comparison } from '../stats/bradley-terry.ts';
import { medianOf, wilson, type Interval } from '../stats/ci.ts';
import type { JudgePair, RunGrade } from '../grade/types.ts';
import type { ReplayRun } from '../replay/types.ts';
import { splitVariant, type AddonKind } from '../replay/variants.ts';
import type { Task } from '../types.ts';
import { judgeIndex, qualityVerdict } from './outcomes.ts';

export const MIN_CONTROLLED_TASKS = 10;
export const MIN_OBSERVATIONAL_TASKS = 20;

export interface AddonRef {
  kind: AddonKind;
  name: string;
}

export const addonKey = (a: AddonRef): string => `${a.kind}:${a.name}`;

const GENERIC_AGENTS = new Set(['general-purpose', 'general', 'default']);

/** Add-ons a task actually used, from its tool calls and typed commands. */
export function addonsOfTask(task: Task): AddonRef[] {
  const out = new Map<string, AddonRef>();
  const add = (kind: AddonKind, name: string | null | undefined): void => {
    if (!name || name.trim() === '' || name.includes('[REDACTED')) return;
    const a = { kind, name: name.trim() };
    out.set(addonKey(a), a);
  };
  for (const e of task.events) {
    if (e.kind === 'user_prompt' && e.slashCommand) {
      const m = /^\/([\w.-]+):([\w.-]+)/.exec(e.text);
      if (m) add('plugin', m[1]);
    }
    if (e.kind !== 'assistant') continue;
    for (const c of e.toolCalls) {
      const input = c.input;
      const s = (k: string): string | null => (typeof input[k] === 'string' ? (input[k] as string) : null);
      if (c.name === 'Skill') add('skill', s('skill') ?? s('command') ?? s('name'));
      else if (c.name === 'activate_skill') add('skill', s('name'));
      else if (c.name === 'Task' || c.name === 'Agent') {
        const t = s('subagent_type');
        if (t && !GENERIC_AGENTS.has(t)) add('agent', t);
      } else if (c.name.startsWith('mcp__')) {
        const server = c.name.split('__')[1] ?? '';
        // Claude Code names plugin-provided servers mcp__plugin_<plugin>_<server>__<tool>.
        const pm = /^plugin_([^_]+)_/.exec(server);
        if (pm) add('plugin', pm[1]);
        else add('mcp', server);
      }
    }
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Observational
// ---------------------------------------------------------------------------

export interface ObservationalImpact {
  addon: AddonRef;
  /** Tasks that used it (all), and those inside strata that also have tasks without it. */
  usedTasks: number;
  matchedWith: number;
  matchedWithout: number;
  strata: number;
  correctionWith: Interval | null;
  correctionWithout: Interval | null;
  failureWith: Interval | null;
  failureWithout: Interval | null;
  medianCostWith: number | null;
  medianCostWithout: number | null;
  medianContextWith: number | null;
  medianContextWithout: number | null;
  /** Plain sentences; only when both sides have 20+ tasks and the intervals do not overlap. */
  findings: string[];
  enoughData: boolean;
}

function rateIv(ts: ScoredTask[], hit: (t: ScoredTask) => boolean, measurable: (t: ScoredTask) => boolean = () => true): Interval | null {
  const m = ts.filter(measurable);
  return wilson(m.filter(hit).length, m.length);
}

const med = (xs: number[]): number | null => (xs.length ? medianOf(xs) : null);
const overlaps = (a: Interval, b: Interval): boolean => a.low <= b.high && b.low <= a.high;

export function observationalImpact(tasks: readonly ScoredTask[]): ObservationalImpact[] {
  const used = new Map<string, { addon: AddonRef; ids: Set<string> }>();
  const stratumOf = new Map<string, string>();
  for (const t of tasks) {
    const c = classificationOf(t);
    stratumOf.set(t.task.id, `${setupOf(t)}|${c.type}|${c.band}`);
    for (const a of addonsOfTask(t.task)) {
      const k = addonKey(a);
      if (!used.has(k)) used.set(k, { addon: a, ids: new Set() });
      used.get(k)!.ids.add(t.task.id);
    }
  }
  const out: ObservationalImpact[] = [];
  for (const { addon, ids } of used.values()) {
    const withStrata = new Set([...ids].map((id) => stratumOf.get(id)!));
    const withoutStrata = new Set(tasks.filter((t) => !ids.has(t.task.id)).map((t) => stratumOf.get(t.task.id)!));
    const shared = new Set([...withStrata].filter((s) => withoutStrata.has(s)));
    const inShared = (t: ScoredTask): boolean => shared.has(stratumOf.get(t.task.id)!);
    const w = tasks.filter((t) => ids.has(t.task.id) && inShared(t));
    const wo = tasks.filter((t) => !ids.has(t.task.id) && inShared(t));
    const corr = (t: ScoredTask): boolean => t.signals.corrections > 0;
    const measured = (t: ScoredTask): boolean => t.signals.correctionsMeasured !== false;
    const fail = (t: ScoredTask): boolean => t.signals.toolFailures > 0;
    const r: ObservationalImpact = {
      addon,
      usedTasks: ids.size,
      matchedWith: w.length,
      matchedWithout: wo.length,
      strata: shared.size,
      correctionWith: rateIv(w, corr, measured),
      correctionWithout: rateIv(wo, corr, measured),
      failureWith: rateIv(w, fail),
      failureWithout: rateIv(wo, fail),
      medianCostWith: med(w.flatMap((t) => (t.cost.usd === null ? [] : [t.cost.usd]))),
      medianCostWithout: med(wo.flatMap((t) => (t.cost.usd === null ? [] : [t.cost.usd]))),
      medianContextWith: med(w.map((t) => t.signals.peakContextTokens)),
      medianContextWithout: med(wo.map((t) => t.signals.peakContextTokens)),
      findings: [],
      enoughData: w.length >= MIN_OBSERVATIONAL_TASKS && wo.length >= MIN_OBSERVATIONAL_TASKS,
    };
    if (r.enoughData) {
      const pct = (x: number): string => `${Math.round(x * 100)}%`;
      if (r.correctionWith && r.correctionWithout && !overlaps(r.correctionWith, r.correctionWithout)) {
        r.findings.push(`Corrections: ${pct(r.correctionWith.value)} of tasks with it vs ${pct(r.correctionWithout.value)} without (same setups, types and bands).`);
      }
      if (r.failureWith && r.failureWithout && !overlaps(r.failureWith, r.failureWithout)) {
        r.findings.push(`Tool failures: ${pct(r.failureWith.value)} of tasks with it vs ${pct(r.failureWithout.value)} without.`);
      }
    }
    out.push(r);
  }
  return out.sort((a, b) => b.usedTasks - a.usedTasks || addonKey(a.addon).localeCompare(addonKey(b.addon)));
}

// ---------------------------------------------------------------------------
// Controlled (replay variants)
// ---------------------------------------------------------------------------

export type ControlledVerdict = 'helps' | 'hurts' | 'no clear effect' | 'not enough data';

export interface ControlledImpact {
  addon: AddonRef;
  variant: string;
  /** Base setup ids the variant was compared with (same tool + model). */
  bases: string[];
  tasks: number;
  pairs: number;
  /** P(with beats without), point and 95% interval. Null below MIN_CONTROLLED_TASKS... still computed when >= 2 tasks. */
  pWin: number | null;
  pLow: number | null;
  pHigh: number | null;
  wins: number;
  losses: number;
  ties: number;
  /** Median of (cost with / cost without) over pairs where both costs are known. */
  costRatio: number | null;
  verdict: ControlledVerdict;
  taskTypes: string[];
}

export function controlledImpact(
  grades: readonly RunGrade[],
  runs: readonly ReplayRun[],
  pairs: readonly JudgePair[],
  opts: { taskType?: (taskId: string) => string | null; resamples?: number } = {},
): ControlledImpact[] {
  const judge = judgeIndex(pairs);
  const addonOf = new Map<string, AddonRef>();
  for (const r of runs) if (r.setup.variant) addonOf.set(r.setup.id, r.setup.variant.addon);
  const byKey = new Map<string, RunGrade>();
  for (const g of grades) byKey.set(`${g.batchId}|${g.taskId}|${g.runIndex}|${g.setup}`, g);
  const groups = new Map<string, { variant: string; addon: AddonRef; bases: Set<string>; comps: Comparison[]; ratios: number[]; tally: [number, number, number]; types: Set<string> }>();
  for (const g of grades) {
    const { base, variant } = splitVariant(g.setup);
    if (variant === null) continue;
    const other = byKey.get(`${g.batchId}|${g.taskId}|${g.runIndex}|${base}`);
    if (!other) continue;
    const addon = addonOf.get(g.setup) ?? { kind: 'other' as const, name: variant };
    const key = `${variant}|${addonKey(addon)}`;
    if (!groups.has(key)) groups.set(key, { variant, addon, bases: new Set(), comps: [], ratios: [], tally: [0, 0, 0], types: new Set() });
    const grp = groups.get(key)!;
    grp.bases.add(base);
    const v = qualityVerdict(g, other, judge(g.batchId, g.taskId, g.runIndex, g.setup, base)).verdict;
    grp.comps.push({ a: 'with', b: 'without', score: v, weight: 1, cluster: g.taskId });
    grp.tally[v === 1 ? 0 : v === 0 ? 1 : 2]++;
    const cw = g.efficiency.costUsd;
    const cb = other.efficiency.costUsd;
    if (cw !== null && cb !== null && cb > 0) grp.ratios.push(cw / cb);
    const tt = opts.taskType?.(g.taskId);
    if (tt) grp.types.add(tt);
  }
  const out: ControlledImpact[] = [];
  for (const grp of groups.values()) {
    // A task's run pairs share weight 1.
    const perTask = new Map<string, number>();
    for (const c of grp.comps) perTask.set(c.cluster, (perTask.get(c.cluster) ?? 0) + 1);
    const comps = grp.comps.map((c) => ({ ...c, weight: 1 / perTask.get(c.cluster)! }));
    const tasks = perTask.size;
    let pWin: number | null = null;
    let pLow: number | null = null;
    let pHigh: number | null = null;
    if (tasks >= 2) {
      const bt = bootstrapBT(comps, { players: ['with', 'without'], resamples: opts.resamples ?? 1000 });
      const pw = bt.pairwise.get(pairKey('with', 'without'));
      if (pw) ({ p: pWin, low: pLow, high: pHigh } = pw);
    }
    const verdict: ControlledVerdict =
      tasks < MIN_CONTROLLED_TASKS || pLow === null || pHigh === null ? 'not enough data' : pLow > 0.5 ? 'helps' : pHigh < 0.5 ? 'hurts' : 'no clear effect';
    out.push({
      addon: grp.addon,
      variant: grp.variant,
      bases: [...grp.bases].sort(),
      tasks,
      pairs: grp.comps.length,
      pWin,
      pLow,
      pHigh,
      wins: grp.tally[0],
      losses: grp.tally[1],
      ties: grp.tally[2],
      costRatio: grp.ratios.length ? medianOf(grp.ratios) : null,
      verdict,
      taskTypes: [...grp.types].sort(),
    });
  }
  return out.sort((a, b) => b.tasks - a.tasks || a.variant.localeCompare(b.variant));
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const pct = (x: number | null): string => (x === null ? '-' : `${Math.round(x * 100)}%`);
const ivText = (i: Interval | null): string => (i === null ? '-' : `${pct(i.value)} (${pct(i.low)}-${pct(i.high)}, n=${i.n})`);
const usd = (x: number | null): string => (x === null ? '-' : `$${x.toFixed(2)}`);
const ktok = (x: number | null): string => (x === null ? '-' : `${Math.round(x / 1000)}k`);

export function renderImpact(controlled: readonly ControlledImpact[], observational: readonly ObservationalImpact[]): string {
  const L: string[] = [];
  L.push('Add-on impact');
  L.push('');
  L.push('Controlled (replay: same tool + model, with vs without the add-on, same tasks)');
  if (controlled.length === 0) {
    L.push('  None yet. Define a variant in ~/.benchstick/variants.json, then replay e.g.');
    L.push('  --setups claude-code:<model>,claude-code:<model>+<variant> and grade the batch.');
  }
  for (const c of controlled) {
    L.push(`  ${c.addon.kind} "${c.addon.name}" (variant ${c.variant}, vs ${c.bases.join(', ')}): ${c.verdict.toUpperCase()}`);
    L.push(`    ${c.tasks} task(s), ${c.pairs} run pair(s): ${c.wins} win / ${c.losses} loss / ${c.ties} tie.` + (c.pWin === null ? '' : ` P(with beats without) ${pct(c.pWin)}, 95% ${pct(c.pLow)}-${pct(c.pHigh)}.`));
    L.push(`    Cost with / without (median ratio): ${c.costRatio === null ? '-' : `${c.costRatio.toFixed(2)}x`}`);
  }
  L.push('');
  L.push('Observational (scan: tasks that USED the add-on vs tasks that did not, inside the same setup + type + band)');
  L.push('  Points at what to replay; it is not proof. Installed-but-unused add-ons are invisible here.');
  if (observational.length === 0) L.push('  No add-on use found in your logs (skills, subagents, MCP tools, plugin commands).');
  for (const o of observational) {
    L.push(`  ${o.addon.kind} "${o.addon.name}": used in ${o.usedTasks} task(s); matched ${o.matchedWith} with vs ${o.matchedWithout} without in ${o.strata} group(s)${o.enoughData ? '' : ' (not enough data: need 20+ each)'}`);
    if (o.matchedWith > 0 && o.matchedWithout > 0) {
      L.push(`    corrections ${ivText(o.correctionWith)} vs ${ivText(o.correctionWithout)}`);
      L.push(`    tool failures ${ivText(o.failureWith)} vs ${ivText(o.failureWithout)}`);
      L.push(`    median cost ${usd(o.medianCostWith)} vs ${usd(o.medianCostWithout)}; median peak context ${ktok(o.medianContextWith)} vs ${ktok(o.medianContextWithout)}`);
    }
    for (const f of o.findings) L.push(`    finding: ${f}`);
  }
  return L.join('\n') + '\n';
}
