/**
 * Effort level as part of the setup.
 *
 * Claude Code logs the effort setting ("low" ... "max") of every main-thread
 * request (api-request entries, 2.1.x). The same model at a lower effort is
 * often much cheaper, so "Opus at high vs Opus at medium" is a real question.
 * It is answered with the same strict, stratified test as the main savings
 * headline (same task type + difficulty band, 20+ tasks each, 95% intervals),
 * and only between efforts of the SAME model: cheaper models are the main
 * headline's job.
 */
import { primaryModel, setupKey, type ScoredTask } from './aggregate.ts';
import { findSavings, type SavingsLever } from './savings.ts';
import { buildStrata, buildTruthRows, type TruthRow } from './truth.ts';
import type { Task } from '../types.ts';
import { escapeHtml as esc } from './escape.ts';

const SYNTHETIC_MODEL = '<synthetic>';
const SEP = ' @ ';


/** Effort most main-chain replies of the task used (first seen wins a tie); null when none was logged. */
export function taskEffort(task: Task): string | null {
  const counts = new Map<string, number>();
  for (const e of task.events) {
    if (e.kind !== 'assistant' || e.isSidechain || e.model === SYNTHETIC_MODEL || !e.effort) continue;
    counts.set(e.effort, (counts.get(e.effort) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [effort, n] of counts) {
    if (n > bestN) {
      best = effort;
      bestN = n;
    }
  }
  return best;
}

const effortKey = (t: ScoredTask): string => `${setupKey(t.tool, primaryModel(t.task))}${SEP}${taskEffort(t.task) ?? ''}`;
const baseSetup = (key: string): string => key.slice(0, key.lastIndexOf(SEP));
const effortOf = (key: string): string => key.slice(key.lastIndexOf(SEP) + SEP.length);
const modelOf = (key: string): string => baseSetup(key).replace(/^.*? \+ /, '');

/** Tasks with an effort logged and a known model. */
function withEffort(tasks: readonly ScoredTask[]): ScoredTask[] {
  return tasks.filter((t) => taskEffort(t.task) !== null && primaryModel(t.task) !== 'unknown');
}

/** One row per tool + model + effort (unstratified: harder work tends to get higher effort). */
export function effortRows(tasks: readonly ScoredTask[]): TruthRow[] {
  return buildTruthRows(withEffort(tasks), effortKey);
}

/** Lower efforts of the same model that were clearly cheaper with no clear quality loss, biggest saving first. */
export function effortLevers(tasks: readonly ScoredTask[]): SavingsLever[] {
  return findSavings(buildStrata(withEffort(tasks), effortKey)).filter((l) => baseSetup(l.from) === baseSetup(l.to));
}

const pct = (iv: { value: number } | null): string => (iv === null ? '—' : `${Math.round(iv.value * 100)}%`);
const usd = (iv: { value: number } | null): string => (iv === null ? '—' : `$${iv.value.toFixed(2)}`);

function rowsTable(rows: readonly TruthRow[]): string {
  const body = rows
    .map(
      (r) =>
        `<tr><td>${esc(modelOf(r.setup))}</td><td>${esc(effortOf(r.setup))}</td><td class="num">${r.tasks}</td><td class="num">${usd(r.medianCost)}</td><td class="num">${pct(r.correction)}</td></tr>`,
    )
    .join('');
  return `<table class="effort-table"><thead><tr><th>Model</th><th>Effort</th><th class="num">Tasks</th><th class="num">Median cost / task</th><th class="num">Corrections</th></tr></thead><tbody>${body}</tbody></table>`;
}

function leverText(l: SavingsLever): string {
  const kinds = l.strata.length === 1 ? `1 kind of work (${l.strata[0]})` : `${l.strata.length} kinds of work`;
  return (
    `In ${kinds}, ${modelOf(l.from)} at ${effortOf(l.to)} effort showed no clear quality loss against ${effortOf(l.from)} ` +
    `(compared on ${l.checked.join(', ')}) at about ${Math.round(l.costRatio * 100)}% of the median cost per task: ` +
    `about $${Math.round(l.estimatedUsd).toLocaleString('en-US')} less over those ${l.fromTasks} tasks (API-price equivalent).`
  );
}

/** The report's effort section; '' when no task has an effort logged. */
export function effortNote(tasks: readonly ScoredTask[]): string {
  const rows = effortRows(tasks);
  if (rows.length === 0) return '';
  const levers = effortLevers(tasks);
  const finding =
    levers.length > 0
      ? levers.slice(0, 3).map((l) => `<p class="private">${esc(leverText(l))}</p>`).join('')
      : '<p>No effort level was clearly cheaper without a quality loss, inside the same kind of work, with enough tasks to tell.</p>';
  return `<section id="effort" class="effort"><h2>Effort level</h2>${finding}<p class="meta">Effort is the setting Claude Code sent with each request (from your logs). The table mixes kinds of work: higher effort is often picked for harder tasks, so compare costs only through the finding above, which keeps the kind of work the same. From your logs, not a controlled test.</p>${rowsTable(rows)}</section>`;
}
