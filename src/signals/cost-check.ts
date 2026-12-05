/**
 * Cross-check of Benchstick's prices against the tool's own cost total.
 *
 * Claude Code writes a running cost total per session (cost-state entries,
 * 2.1.x). Comparing it with what Benchstick's price table gives for the same
 * sessions shows whether the report's dollar figures can be trusted. Small gaps
 * are expected: the tool also counts calls that leave no reply in the
 * transcript (titles, summaries) and its price table may differ in date.
 */

export interface CostPair {
  /** Benchstick's price for the whole session (null when a model had no price). */
  benchstickUsd: number | null;
  /** The tool's own total for the session. */
  toolUsd: number;
}

export interface CostCheck {
  /** Runs (tool cost windows) compared. */
  sessions: number;
  /** Runs left out because a model in them had no price in Benchstick's table. */
  unpriced?: number;
  benchstickUsd: number;
  toolUsd: number;
  /** Sessions where the two are within 10% of each other (or within 1 cent). */
  withinTenPct: number;
}

const CLOSE_SHARE = 0.1;
const CLOSE_USD = 0.01;

const round = (v: number): number => Math.round(v * 1e6) / 1e6;

export function summarizeCostCheck(pairs: readonly CostPair[]): CostCheck {
  let sessions = 0;
  let benchstickUsd = 0;
  let toolUsd = 0;
  let withinTenPct = 0;
  let unpriced = 0;
  for (const p of pairs) {
    if (!Number.isFinite(p.toolUsd)) continue;
    if (p.benchstickUsd === null) {
      unpriced++;
      continue;
    }
    sessions++;
    benchstickUsd += p.benchstickUsd;
    toolUsd += p.toolUsd;
    const gap = Math.abs(p.benchstickUsd - p.toolUsd);
    if (gap <= CLOSE_USD || gap <= CLOSE_SHARE * Math.max(p.benchstickUsd, p.toolUsd)) withinTenPct++;
  }
  return { sessions, unpriced, benchstickUsd: round(benchstickUsd), toolUsd: round(toolUsd), withinTenPct };
}

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The report's cost-check note; '' when there is nothing to compare. */
export function costCheckNote(c: CostCheck | null | undefined): string {
  if (!c || c.sessions === 0 || c.toolUsd <= 0) return '';
  const diff = (c.benchstickUsd - c.toolUsd) / c.toolUsd;
  const gap = Math.abs(diff) < 0.01 ? 'matches within 1%' : `Benchstick is ${Math.round(Math.abs(diff) * 100)}% ${diff > 0 ? 'higher' : 'lower'}`;
  return (
    `<aside class="honesty cost-check" role="note"><strong>Cost check</strong><p>` +
    `Benchstick's prices come to $${c.benchstickUsd.toFixed(2)} across ${plural(c.sessions, 'run')} of Claude Code; ` +
    `Claude Code's own total for them is $${c.toolUsd.toFixed(2)} (${gap}). ` +
    `${c.withinTenPct} of ${c.sessions} runs are within 10%. ` +
    ((c.unpriced ?? 0) > 0 ? `${plural(c.unpriced ?? 0, 'run')} with a model Benchstick has no price for ${c.unpriced === 1 ? 'is' : 'are'} not compared. ` : '') +
    "Each total covers one run of Claude Code, so Benchstick prices only that run's time window. " +
    'Gaps come from calls that leave no reply in the log (titles, summaries), price table dates, and runs that never wrote a total.</p></aside>'
  );
}
