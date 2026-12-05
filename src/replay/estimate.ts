/**
 * `--dry-run` cost estimates, per run, per setup, per company and in total.
 *
 * Method (stated in every estimate's notes):
 *  - Basis: the ORIGINAL task's token usage (main chain + subagents) from the
 *    log, split evenly over its assistant turns and priced as that many calls
 *    of the target model (so long-context tiers apply per call, not to the
 *    whole task as if it were one giant prompt).
 *  - Tasks with no usage in the log use DEFAULT_USAGE.
 *  - Range per run: low = 0.5x, expected = 1x, high = 2.5x. Other tools and
 *    models use very different numbers of turns, tokens and cache hits than
 *    the original run, so this is an order-of-magnitude guide, not a quote.
 *  - Local models cost 0 (electricity not counted). Unpriced models are
 *    reported as unknown and listed; they are NOT included in totals.
 *
 * Pure: no I/O, no network. Runs under the offline guard.
 */
import { costForCall } from '../pricing/cost.ts';
import type { PriceEntry } from '../pricing/prices.ts';
import type { Usage } from '../types.ts';
import { emptyUsage } from '../types.ts';
import type { CellEstimate, DryRunEstimate, ReplayTask, SetupSpec } from './types.ts';

export const ESTIMATE_LOW = 0.5;
export const ESTIMATE_HIGH = 2.5;

/** Used when a task's log has no usage: a mid-sized agentic coding task. */
export const DEFAULT_USAGE: Readonly<Usage & { turns: number }> = Object.freeze({
  ...emptyUsage(),
  inputTokens: 40_000,
  cacheReadTokens: 600_000,
  cacheWriteTokens: 60_000,
  cacheWrite5mTokens: 60_000,
  outputTokens: 12_000,
  turns: 20,
});

function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

function scaleUsage(u: Usage, f: number): Usage {
  const r = (n: number): number => Math.round(n * f);
  return {
    inputTokens: r(u.inputTokens),
    outputTokens: r(u.outputTokens),
    cacheWriteTokens: r(u.cacheWriteTokens),
    cacheWrite5mTokens: r(u.cacheWrite5mTokens),
    cacheWrite1hTokens: r(u.cacheWrite1hTokens),
    cacheReadTokens: r(u.cacheReadTokens),
  };
}

/** Expected USD for one run of `setup` on `task`, or null when the model is unpriced. */
export function estimateRun(
  task: Pick<ReplayTask, 'originalUsage'> & { originalTurns?: number },
  setup: SetupSpec,
  table: readonly PriceEntry[],
): { usd: number | null; basis: CellEstimate['basis'] } {
  const hasUsage = totalTokens(task.originalUsage) > 0;
  const usage = hasUsage ? task.originalUsage : DEFAULT_USAGE;
  const turns = Math.max(1, Math.round(hasUsage ? (task.originalTurns ?? 10) : DEFAULT_USAGE.turns));
  const basis = hasUsage ? 'original-usage' : 'default-usage';
  if (setup.local) return { usd: 0, basis };
  const perCall = costForCall(setup.model, scaleUsage(usage, 1 / turns), table);
  return { usd: perCall === null ? null : perCall * turns, basis };
}

function add(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

export function estimateReplay(
  tasks: ReadonlyArray<Pick<ReplayTask, 'id' | 'originalUsage'> & { originalTurns?: number }>,
  setups: readonly SetupSpec[],
  runsPerSetup: number,
  table: readonly PriceEntry[],
): DryRunEstimate {
  const cells: CellEstimate[] = [];
  for (const t of tasks) {
    for (const s of setups) {
      const e = estimateRun(t, s, table);
      cells.push({
        taskId: t.id,
        setup: s.id,
        company: s.company,
        low: e.usd === null ? null : e.usd * ESTIMATE_LOW,
        expected: e.usd,
        high: e.usd === null ? null : e.usd * ESTIMATE_HIGH,
        basis: e.basis,
      });
    }
  }
  const perSetup = setups.map((s) => {
    const mine = cells.filter((c) => c.setup === s.id);
    let expected: number | null = 0;
    let high: number | null = 0;
    for (const c of mine) {
      expected = add(expected, c.expected === null ? null : c.expected * runsPerSetup);
      high = add(high, c.high === null ? null : c.high * runsPerSetup);
    }
    return { setup: s.id, company: s.company, runs: mine.length * runsPerSetup, expected, high };
  });
  const companies = [...new Set(setups.map((s) => s.company))].sort();
  const perCompany = companies.map((company) => {
    const rows = perSetup.filter((r) => r.company === company);
    let expected: number | null = 0;
    let high: number | null = 0;
    for (const r of rows) {
      expected = add(expected, r.expected);
      high = add(high, r.high);
    }
    return { company, runs: rows.reduce((n, r) => n + r.runs, 0), expected, high };
  });
  const unpricedSetups = perSetup.filter((r) => r.expected === null).map((r) => r.setup);
  const priced = perSetup.filter((r) => r.expected !== null);
  const notes = [
    'Estimates use the original task\'s logged token usage priced at each setup\'s model; other tools and models use very different amounts. Treat as order of magnitude.',
    `Range per run: ${ESTIMATE_LOW}x (low) to ${ESTIMATE_HIGH}x (high) of the expected figure.`,
  ];
  if (cells.some((c) => c.basis === 'default-usage')) notes.push('Some tasks had no usage in the log; a default mid-sized task was assumed for them.');
  if (unpricedSetups.length > 0) notes.push(`Unpriced (not in totals, no cost cap possible): ${unpricedSetups.join(', ')}. Add prices in ~/.benchstick/prices.json.`);
  return {
    runsPerSetup,
    cells,
    perSetup,
    perCompany,
    total: {
      runs: perSetup.reduce((n, r) => n + r.runs, 0),
      expected: priced.reduce((s, r) => s + (r.expected as number), 0),
      high: priced.reduce((s, r) => s + (r.high as number), 0),
      unpricedSetups,
    },
    notes,
  };
}

const usd = (v: number | null): string => (v === null ? 'unknown' : `$${v.toFixed(2)}`);

export function formatEstimate(e: DryRunEstimate, budgetUsd: number | null): string {
  const lines: string[] = [];
  lines.push(`Dry run: ${e.total.runs} run(s), ${e.runsPerSetup} per setup per task. Nothing was started.`);
  lines.push('');
  lines.push('Per setup:');
  for (const r of e.perSetup) lines.push(`  ${r.setup.padEnd(44)} ${String(r.runs).padStart(4)} runs  expected ${usd(r.expected).padStart(9)}  high ${usd(r.high)}`);
  lines.push('Per company:');
  for (const r of e.perCompany) lines.push(`  ${r.company.padEnd(44)} ${String(r.runs).padStart(4)} runs  expected ${usd(r.expected).padStart(9)}  high ${usd(r.high)}`);
  lines.push(`Total (priced setups): expected ${usd(e.total.expected)}, high ${usd(e.total.high)}`);
  if (budgetUsd !== null) {
    const verdict =
      e.total.high !== null && e.total.high <= budgetUsd
        ? 'fits even at the high estimate'
        : e.total.expected !== null && e.total.expected <= budgetUsd
          ? 'fits at the expected estimate; the guard stops early if runs cost more'
          : 'does NOT fit: the guard will stop before every run is done (runs are interleaved so every setup gets the same coverage)';
    lines.push(`Budget $${budgetUsd.toFixed(2)}: ${verdict}.`);
  }
  for (const n of e.notes) lines.push(`Note: ${n}`);
  return lines.join('\n') + '\n';
}
