/**
 * Anonymous aggregate rows: the ONLY scan data that ever leaves a machine
 * through team bundles (src/share/team.ts) or the opt-in leaderboard payload
 * (src/share/leaderboard.ts).
 *
 * One row = one (tool, model, task type, difficulty band, stack) group of your
 * own scanned tasks, with counts and rates only. No prompts, code, file or
 * project names, paths, commit ids, timestamps, or session ids.
 *
 * Extra care, because counts can still identify people:
 * - Groups with fewer than MIN_SHARE_TASKS tasks are dropped.
 * - Rates are rounded to 2 decimals, costs to cents.
 * - A model id that is not in the built-in price table (a private fine-tune,
 *   a local model with a custom name) becomes "other" unless the person
 *   explicitly allows custom model names.
 * - `assertAnonymous` re-checks every value against a closed allowlist before
 *   anything is written or shown as "ready to share".
 *
 * Pure and offline.
 */
import { primaryModel, type ScoredTask } from '../report/aggregate.ts';
import { classificationOf } from '../report/truth.ts';
import { BUILTIN_PRICES } from '../pricing/prices.ts';
import { normalizeModelId, resolveModel } from '../pricing/resolve.ts';
import { BANDS, TASK_TYPES } from '../tasks/classify.ts';
import { filesWrittenOk } from '../tasks/edits.ts';
import { languagesOf } from '../spec/card.ts';
import { medianOf } from '../stats/ci.ts';
import type { ToolSource } from '../types.ts';

export const MIN_SHARE_TASKS = 3;
export const ANON_ROW_VERSION = 1;

export interface AnonRow {
  tool: ToolSource;
  /** Normalized public model id, or "other". */
  model: string;
  taskType: string;
  band: string;
  /** Main language of the files the AI wrote ("none" for no-code tasks, "mixed" when no language dominates). */
  stack: string;
  tasks: number;
  /** Share of tasks with >= 1 correction (English prompts only), null when none measurable. */
  correctionRate: number | null;
  interruptRate: number;
  /** Share of rule-checked tasks with >= 1 violation, null when none were checked. */
  ruleViolationRate: number | null;
  /** Mean survival at 7 / 30 days over tasks where it is measured. */
  survival7: number | null;
  survival30: number | null;
  medianCostUsd: number | null;
}

export interface AnonOptions {
  /** Keep model ids that are not in the public price table (default false: "other"). */
  includeCustomModels?: boolean;
  /** Drop groups smaller than this (never below MIN_SHARE_TASKS). */
  minTasks?: number;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

export function publicModelId(raw: string, includeCustom: boolean): string {
  if (raw === 'unknown') return 'unknown';
  const id = normalizeModelId(raw);
  if (resolveModel(id, BUILTIN_PRICES)) return id;
  return includeCustom && SAFE_MODEL.test(id) ? id : 'other';
}

export function stackOf(t: ScoredTask): string {
  const langs = languagesOf(filesWrittenOk(t.task));
  const code = langs.filter((l) => !['markdown', 'json', 'yaml'].includes(l));
  if (code.length === 0) return langs.length === 0 ? 'none' : (langs[0] as string);
  return code.length === 1 ? (code[0] as string) : 'mixed';
}

function meanOrNull(xs: number[]): number | null {
  return xs.length === 0 ? null : r2(xs.reduce((a, b) => a + b, 0) / xs.length);
}

function survivalAt(t: ScoredTask, days: number): number | null {
  const s = t.truth?.survival;
  if (!s || s.status !== 'measured') return null;
  return s.checkpoints.find((c) => c.days === days)?.rate ?? null;
}

export function anonymousRows(tasks: readonly ScoredTask[], opts: AnonOptions = {}): AnonRow[] {
  const minTasks = Math.max(MIN_SHARE_TASKS, opts.minTasks ?? MIN_SHARE_TASKS);
  const groups = new Map<string, { row: Omit<AnonRow, 'tasks' | 'correctionRate' | 'interruptRate' | 'ruleViolationRate' | 'survival7' | 'survival30' | 'medianCostUsd'>; ts: ScoredTask[] }>();
  for (const t of tasks) {
    const c = classificationOf(t);
    const row = { tool: t.tool, model: publicModelId(primaryModel(t.task), opts.includeCustomModels === true), taskType: c.type, band: c.band, stack: stackOf(t) };
    const key = `${row.tool}|${row.model}|${row.taskType}|${row.band}|${row.stack}`;
    const g = groups.get(key);
    if (g) g.ts.push(t);
    else groups.set(key, { row, ts: [t] });
  }
  const out: AnonRow[] = [];
  for (const { row, ts } of groups.values()) {
    if (ts.length < minTasks) continue;
    const measured = ts.filter((t) => t.signals.correctionsMeasured !== false);
    const checked = ts.filter((t) => t.truth?.violations != null);
    const costs = ts.map((t) => t.cost.usd).filter((x): x is number => typeof x === 'number');
    out.push({
      ...row,
      tasks: ts.length,
      correctionRate: measured.length ? r2(measured.filter((t) => t.signals.corrections > 0).length / measured.length) : null,
      interruptRate: r2(ts.filter((t) => t.signals.interrupts > 0).length / ts.length),
      ruleViolationRate: checked.length ? r2(checked.filter((t) => (t.truth?.violations?.length ?? 0) > 0).length / checked.length) : null,
      survival7: meanOrNull(ts.map((t) => survivalAt(t, 7)).filter((x): x is number => x !== null)),
      survival30: meanOrNull(ts.map((t) => survivalAt(t, 30)).filter((x): x is number => x !== null)),
      medianCostUsd: costs.length ? r2(medianOf(costs)) : null,
    });
  }
  return out.sort((a, b) => b.tasks - a.tasks || `${a.tool}${a.model}${a.taskType}${a.band}`.localeCompare(`${b.tool}${b.model}${b.taskType}${b.band}`));
}

// ---------------------------------------------------------------------------
// Allowlist check
// ---------------------------------------------------------------------------

const SAFE_MODEL = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const TOOLS = new Set<string>(['claude-code', 'codex', 'gemini-cli', 'aider', 'opencode', 'cursor']);
const TYPES = new Set<string>([...TASK_TYPES, 'other']);
const BAND_SET = new Set<string>(BANDS);
const STACKS = new Set<string>([
  'none', 'mixed', 'typescript', 'javascript', 'python', 'ruby', 'go', 'rust', 'java', 'kotlin', 'swift', 'c', 'cpp', 'csharp', 'php',
  'lua', 'luau', 'shell', 'sql', 'css', 'html', 'vue', 'svelte', 'markdown', 'yaml', 'json',
]);
const ROW_KEYS = ['tool', 'model', 'taskType', 'band', 'stack', 'tasks', 'correctionRate', 'interruptRate', 'ruleViolationRate', 'survival7', 'survival30', 'medianCostUsd'];

export class NotAnonymousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAnonymousError';
  }
}

const rate = (v: unknown): boolean => v === null || (typeof v === 'number' && v >= 0 && v <= 1);

/** Throws unless `row` has exactly the allowed keys with allowed values. */
export function assertAnonymousRow(row: unknown, where = 'row'): asserts row is AnonRow {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new NotAnonymousError(`${where}: not an object`);
  const r = row as Record<string, unknown>;
  const keys = Object.keys(r).sort();
  const extra = keys.filter((k) => !ROW_KEYS.includes(k));
  if (extra.length) throw new NotAnonymousError(`${where}: unexpected field(s) ${extra.join(', ')}`);
  const missing = ROW_KEYS.filter((k) => !(k in r));
  if (missing.length) throw new NotAnonymousError(`${where}: missing field(s) ${missing.join(', ')}`);
  if (!TOOLS.has(String(r['tool']))) throw new NotAnonymousError(`${where}: tool not allowed`);
  if (typeof r['model'] !== 'string' || !SAFE_MODEL.test(r['model'])) throw new NotAnonymousError(`${where}: model id not allowed`);
  if (!TYPES.has(String(r['taskType']))) throw new NotAnonymousError(`${where}: task type not allowed`);
  if (!BAND_SET.has(String(r['band']))) throw new NotAnonymousError(`${where}: band not allowed`);
  if (!STACKS.has(String(r['stack']))) throw new NotAnonymousError(`${where}: stack not allowed`);
  if (!Number.isInteger(r['tasks']) || (r['tasks'] as number) < MIN_SHARE_TASKS) throw new NotAnonymousError(`${where}: tasks must be an integer >= ${MIN_SHARE_TASKS}`);
  for (const k of ['correctionRate', 'interruptRate', 'ruleViolationRate', 'survival7', 'survival30']) {
    if (!rate(r[k])) throw new NotAnonymousError(`${where}: ${k} must be null or 0..1`);
  }
  const cost = r['medianCostUsd'];
  if (!(cost === null || (typeof cost === 'number' && cost >= 0 && cost < 10_000))) throw new NotAnonymousError(`${where}: medianCostUsd out of range`);
}
