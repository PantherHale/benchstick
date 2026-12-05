/**
 * Do subagents pay off?
 *
 * Agents hand work to subagents (Claude Code's Agent/Task tool, Codex's
 * spawn_agent). Each one starts cold and re-reads what it needs, so they can
 * cost a lot; they can also catch mistakes (a reviewer) or keep the main
 * context small. Two questions, from your own logs:
 *
 *  1. What share of your spend went to subagents, and on which kinds?
 *  2. Within the same model, task type and difficulty band, did tasks that
 *     used subagents do better (fewer corrections, rule breaks, more code
 *     surviving) or only cost more? Same strict test as the rest of the
 *     report: 20+ tasks on each side, a difference only when the 95%
 *     intervals do not overlap.
 *
 * People reach for subagents on bigger or messier work, and a band does not
 * remove all of that, so a "costs more" finding is not proof that subagents
 * are waste. The report says so.
 */
import { primaryModel, setupKey, type ScoredTask } from './aggregate.ts';
import { buildStrata, findingsFor, type Stratum, type TruthRow } from './truth.ts';
import { escapeHtml as esc } from './escape.ts';
import { costForCall } from '../pricing/cost.ts';
import { BUILTIN_PRICES, type PriceEntry } from '../pricing/prices.ts';
import type { Task, ToolCall } from '../types.ts';

const AGENT_TOOLS = new Set(['Agent', 'Task', 'spawn_agent']);
const WITH = 'with subagents';
const WITHOUT = 'no subagents';
const SEP = ' @ ';

/** The subagent calls the main conversation made. */
function agentCalls(task: Task): ToolCall[] {
  const out: ToolCall[] = [];
  for (const e of task.events) if (e.kind === 'assistant' && !e.isSidechain) for (const c of e.toolCalls) if (AGENT_TOOLS.has(c.name)) out.push(c);
  return out;
}

export function usesSubagents(task: Task): boolean {
  return agentCalls(task).length > 0;
}

/** Kind of each subagent call: subagent_type, or 'no type given'. */
export function subagentKinds(task: Task): string[] {
  return agentCalls(task).map((c) => {
    const t = c.input['subagent_type'] ?? c.input['agent_type'];
    return typeof t === 'string' && t.trim() !== '' ? t.trim() : 'no type given';
  });
}

/** Share of the task's API cost spent inside subagents (0 when none or nothing priced). */
export function subagentCostShare(task: Task, table: readonly PriceEntry[] = BUILTIN_PRICES): number {
  let side = 0;
  let all = 0;
  for (const e of task.events) {
    if (e.kind !== 'assistant') continue;
    const usd = costForCall(e.model, e.usage, table);
    if (usd === null) continue;
    all += usd;
    if (e.isSidechain) side += usd;
  }
  return all > 0 ? side / all : 0;
}

export interface SubagentSpend {
  tasks: number;
  withSubagents: number;
  /** API-price equivalent spent inside subagents, and in all priced tasks. */
  subagentUsd: number;
  totalUsd: number;
  /** Subagent calls per kind, most first. */
  kinds: { kind: string; calls: number }[];
}

export function subagentSpend(tasks: readonly ScoredTask[]): SubagentSpend {
  let withSubagents = 0;
  let subagentUsd = 0;
  let totalUsd = 0;
  const kinds = new Map<string, number>();
  for (const t of tasks) {
    const usd = t.cost.usd;
    if (usd !== null) totalUsd += usd;
    if (!usesSubagents(t.task)) continue;
    withSubagents++;
    if (usd !== null) subagentUsd += usd * subagentCostShare(t.task);
    for (const k of subagentKinds(t.task)) kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  return {
    tasks: tasks.length,
    withSubagents,
    subagentUsd,
    totalUsd,
    kinds: [...kinds].map(([kind, calls]) => ({ kind, calls })).sort((a, b) => b.calls - a.calls || a.kind.localeCompare(b.kind)),
  };
}

const keyOf = (t: ScoredTask): string => `${setupKey(t.tool, primaryModel(t.task))}${SEP}${usesSubagents(t.task) ? WITH : WITHOUT}`;
const baseOf = (setup: string): string => setup.slice(0, setup.lastIndexOf(SEP));
const variantOf = (setup: string): string => setup.slice(setup.lastIndexOf(SEP) + SEP.length);
const modelOf = (setup: string): string => baseOf(setup).replace(/^.*? \+ /, '');

export interface SubagentComparison {
  /** Task type · band. */
  stratum: string;
  model: string;
  with: TruthRow;
  without: TruthRow;
  /** Plain-English differences whose 95% intervals do not overlap (empty: none clear). */
  findings: string[];
}

/** Same model, same kind of work, with vs without subagents, where both sides have enough tasks. */
export function compareSubagents(tasks: readonly ScoredTask[]): SubagentComparison[] {
  const known = tasks.filter((t) => primaryModel(t.task) !== 'unknown');
  const out: SubagentComparison[] = [];
  for (const s of buildStrata([...known], keyOf) as Stratum[]) {
    const bases = new Set(s.rows.map((r) => baseOf(r.setup)));
    for (const base of bases) {
      const w = s.rows.find((r) => r.setup === `${base}${SEP}${WITH}`);
      const wo = s.rows.find((r) => r.setup === `${base}${SEP}${WITHOUT}`);
      if (!w || !wo || !w.enoughData || !wo.enoughData) continue;
      out.push({ stratum: s.label, model: modelOf(w.setup), with: w, without: wo, findings: findingsFor([w, wo]).map((f) => f.split(`${base}${SEP}`).join('')) });
    }
  }
  return out.sort((a, b) => b.with.tasks + b.without.tasks - (a.with.tasks + a.without.tasks));
}

const money = (x: number): string => `$${x < 10 ? x.toFixed(2) : Math.round(x).toLocaleString('en-US')}`;
const pct = (x: number): string => `${Math.round(x * 100)}%`;
const ivPct = (r: TruthRow['correction']): string => (r === null ? '—' : pct(r.value));
const ivUsd = (r: TruthRow['medianCost']): string => (r === null ? '—' : money(r.value));

/** One sentence per comparison. */
export function comparisonText(c: SubagentComparison): string {
  const head = `${c.model}, ${c.stratum}: ${c.with.tasks} tasks with subagents (median ${ivUsd(c.with.medianCost)}, corrections ${ivPct(c.with.correction)}) vs ${c.without.tasks} without (median ${ivUsd(c.without.medianCost)}, corrections ${ivPct(c.without.correction)}).`;
  if (c.findings.length === 0) return `${head} No clear difference.`;
  const extra = extraUsd(c);
  const cost = extra > 0 ? ` That is about ${money(extra)} more over those ${c.with.tasks} tasks.` : '';
  return `${head} ${c.findings.map((f) => f.replace(/^./, (x) => x.toUpperCase())).join('. ')}.${cost}`;
}

/** Extra spend on the subagent tasks: tasks × median cost difference, when they were clearly pricier. */
export function extraUsd(c: SubagentComparison): number {
  const clear = c.findings.some((f) => f.startsWith(`${WITHOUT}:`) && /lower median cost/.test(f));
  if (!clear || !c.with.medianCost || !c.without.medianCost) return 0;
  return c.with.tasks * Math.max(0, c.with.medianCost.value - c.without.medianCost.value);
}

/** A one-line verdict for the comparison, or null when nothing is clear. */
export function verdict(c: SubagentComparison): string | null {
  const better = c.findings.filter((f) => f.startsWith(`${WITH}:`) && !/median cost/.test(f));
  const pricier = c.findings.some((f) => f.startsWith(`${WITHOUT}:`) && /lower median cost/.test(f));
  const worse = c.findings.some((f) => f.startsWith(`${WITHOUT}:`) && !/median cost/.test(f));
  if (better.length > 0 && !worse) return pricier ? 'better results, at a higher cost' : 'better results';
  if (worse) return 'worse results';
  if (pricier) return 'cost more with no clear gain in results';
  return null;
}

/** The report section; '' when no task used subagents. */
export function subagentSection(tasks: readonly ScoredTask[]): string {
  const spend = subagentSpend(tasks);
  if (spend.withSubagents === 0) return '';
  const share = spend.totalUsd > 0 ? spend.subagentUsd / spend.totalUsd : 0;
  const kinds = spend.kinds.slice(0, 5).map((k) => `${esc(k.kind)} (${k.calls})`).join(', ');
  const comps = compareSubagents(tasks);
  const lines = comps.map((c) => {
    const v = verdict(c);
    return `<li class="private">${v ? `<strong>${esc(v.replace(/^./, (x) => x.toUpperCase()))}.</strong> ` : ''}${esc(comparisonText(c))}</li>`;
  });
  const compared =
    lines.length > 0
      ? `<ul>${lines.join('')}</ul>`
      : '<p>No model had 20+ tasks both with and without subagents in the same kind of work yet, so nothing could be compared.</p>';
  return `<section id="subagents" class="subagents"><h2>Subagents</h2>
<p class="private">${spend.withSubagents} of ${spend.tasks} tasks (${pct(spend.withSubagents / Math.max(1, spend.tasks))}) used subagents. About ${money(spend.subagentUsd)} of your ${money(spend.totalUsd)} (${pct(share)}, API-price equivalent) was spent inside them. Most used: ${kinds}.</p>
${compared}
<p class="meta">Compared only within the same model, task type and difficulty, with 20+ tasks on each side, on corrections, rule breaks, code survival and cost; a difference is shown only when the 95% intervals do not overlap. Subagents tend to be used on bigger or messier work even within a band, so "cost more" is a reason to try a task without them, not proof they are waste. From your logs, not a controlled test.</p>
</section>`;
}
