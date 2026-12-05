/**
 * Renders the scan report (P0 + P1 truth signals) as ONE self-contained, offline HTML file.
 * No external resources of any kind. Every string that came from logs goes
 * through escapeHtml.
 */
import {
  MIN_TASKS_FOR_COMPARISON,
  buildProjectRows,
  buildSetupRows,
  setupOf,
  type ScoredTask,
  type SetupRow,
} from './aggregate.ts';
import {
  MIN_SURVIVAL_TASKS,
  WIDE_INTERVAL,
  buildStrata,
  buildTruthRows,
  classificationOf,
  isWide,
  mixCounts,
  type TruthRow,
} from './truth.ts';
import { BANDS, TASK_TYPES, TASK_TYPE_LABELS } from '../tasks/classify.ts';
import { RULE_LABELS, type RuleId } from '../signals/rules.ts';
import type { Interval } from '../stats/ci.ts';
import type { JudgePair, RunGrade } from '../grade/types.ts';
import { judgeStats, summarizeGrades, type LayerMean } from '../grade/summary.ts';
import { answersSection, type ReportAnswers } from './answers-html.ts';
import type { LimitSummary } from '../signals/limits.ts';
import type { HookSummary } from '../signals/hooks.ts';
import { REBUILD_MIN_TOKENS, type RebuildCause, type RebuildSummary } from '../signals/rebuilds.ts';
import { costCheckNote, type CostCheck } from '../signals/cost-check.ts';
import { effortNote } from './effort.ts';
import { subagentSection } from './subagents.ts';
import { escapeHtml } from './escape.ts';
import { buildDrift, driftAlert, driftSection } from './drift.ts';
import { CSP, DASHBOARD_CSS, DASHBOARD_SCRIPT, headline, headlineHtml, kpiTiles, navHtml, sectionsIn, tilesHtml, toolbarHtml } from './dashboard.ts';

export interface ReportInput {
  generatedAt: string;
  scannedFiles: number;
  sessions: number;
  tasks: ScoredTask[];
  warnings: string[];
  priceTableDate: string;
  /** Where the rule checks' settings came from (instruction files, rules.json). */
  ruleSources?: string[];
  /** P4: grades of the latest graded replay batch. */
  grades?: { batchId: string; grades: RunGrade[]; pairs: JudgePair[] } | null;
  /** P5: recommendation cards, cost-vs-quality fronts, company scoreboard (all graded batches). */
  answers?: ReportAnswers | null;
  /** Benchstick version for the footer. */
  version?: string;
  /** Sessions run by hooks/scripts (no prompt typed by a person), left out of every table. */
  automated?: AutomatedSummary | null;
  /** Usage-limit notices found in the logs (Claude Code subscriptions). */
  limits?: LimitSummary | null;
  /** Benchstick's prices vs Claude Code's own cost totals (full scans). */
  costCheck?: CostCheck | null;
  /** Time spent waiting on the user's hooks (Claude Code). */
  hooks?: HookSummary | null;
  /** Large cache rewrites and their causes (Claude Code main conversation). */
  rebuilds?: RebuildSummary | null;
}

export interface AutomatedSummary {
  sessions: number;
  /** Tasks no model answered (usage limit, sign-in error, nothing sent), also left out. */
  noReplyTasks: number;
  /** API-price equivalent of those sessions (unpriced models count as 0). */
  usd: number;
}

/** Navigation labels for the sections the report can contain. */
const SECTION_LABELS: Record<string, string> = {
  answers: 'What to use',
  setups: 'Setups',
  truth: 'Truth signals',
  grades: 'Replay grades',
  strata: 'By type & difficulty',
  effort: 'Effort level',
  subagents: 'Subagents',
  drift: 'Changes over time',
  survival: 'Code survival',
  hooks: 'Hook overhead',
  rebuilds: 'Cache rebuilds',
  rules: 'Rule violations',
  mix: 'Task mix',
  projects: 'By project',
  recent: 'Recent tasks',
  warnings: 'Warnings',
};

const RECENT_TASKS = 50;
const RECENT_VIOLATIONS = 50;
const PROMPT_CHARS = 120;
const MAX_WARNINGS_SHOWN = 500;

// ---------------------------------------------------------------- helpers

export { escapeHtml };

export const DASH = '—';

/** 0.234 → "23%"; tiny nonzero → "<1%"; null → "—". */
export function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return DASH;
  if (rate > 0 && rate < 0.005) return '<1%';
  return `${Math.round(rate * 100)}%`;
}

/** 1.5 → "$1.50"; 0 → "$0.00"; 0.004 → "<$0.01"; null → "—". */
export function formatMoney(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return DASH;
  if (usd > 0 && usd < 0.005) return '<$0.01';
  return (
    '$' +
    usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true })
  );
}

/** 252000 → "4m 12s"; 3_780_000 → "1h 3m"; 42000 → "42s"; null → "—". */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return DASH;
  if (ms > 0 && ms < 1000) return '<1s';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Median turns can be x.5. */
function formatNumber(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return DASH;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** ISO timestamp → "2026-11-30 14:05 UTC" (falls back to the raw, escaped string). */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function basename(path: string | null): string {
  if (!path) return '(unknown project)';
  const parts = path.split(/[\\/]+/).filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? path;
}

function truncate(text: string, n: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
}

// ---------------------------------------------------------------- pieces

const CSS = `
:root{--bg:#fbfbfa;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e3e0;--card:#ffffff;--accent:#2b5fd9;
--warn-bg:#fff7e0;--warn-line:#e7c35a;--tag-bg:#ececea;--tag-fg:#55555a;--row-alt:#f6f6f4}
@media (prefers-color-scheme: dark){:root{--bg:#141416;--fg:#e8e8ea;--muted:#9a9aa2;--line:#2c2c31;--card:#1c1c20;
--accent:#8fb0ff;--warn-bg:#2a2414;--warn-line:#8a7130;--tag-bg:#2c2c31;--tag-fg:#b5b5bc;--row-alt:#19191c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:26px;margin:0 0 4px}
h2{font-size:18px;margin:36px 0 8px}
h3{font-size:15px;margin:24px 0 6px}
.meta{color:var(--muted);margin:0}
.offline{display:inline-block;margin-top:8px;padding:2px 10px;border:1px solid var(--line);border-radius:999px;color:var(--muted);font-size:12px}
.honesty{margin:20px 0;padding:14px 16px;background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:8px}
.honesty strong{display:block;margin-bottom:4px}
.honesty p{margin:0}
.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:8px;background:var(--card)}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{padding:7px 10px;text-align:right;border-bottom:1px solid var(--line);white-space:nowrap;vertical-align:top}
th{font-size:12px;font-weight:600;color:var(--muted);background:var(--card);position:sticky;top:0}
th[data-sortable]{cursor:pointer;user-select:none}
th[aria-sort=ascending]::after{content:" \\25B2"}
th[aria-sort=descending]::after{content:" \\25BC"}
td.l,th.l{text-align:left}
td.prompt{white-space:normal;min-width:280px;max-width:520px;word-break:break-word}
tbody tr:nth-child(even){background:var(--row-alt)}
tbody tr:last-child td{border-bottom:0}
tr.insufficient td{color:var(--muted)}
.tag{display:inline-block;margin-left:6px;padding:0 6px;border-radius:4px;background:var(--tag-bg);color:var(--tag-fg);font-size:11px;font-weight:500}
.path{display:block;color:var(--muted);font-size:12px;font-weight:400;word-break:break-all}
.note{color:var(--muted);font-size:12px;margin:6px 0 0}
details{margin-top:8px;border:1px solid var(--line);border-radius:8px;background:var(--card);padding:8px 12px}
summary{cursor:pointer;font-weight:600}
details ul{margin:8px 0 0;padding-left:20px}
details li{word-break:break-word}
code{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.empty{color:var(--muted);padding:12px}
.ci{display:block;color:var(--muted);font-size:11px}
ul.findings{margin:8px 0;padding-left:20px}
ul.findings li{margin:4px 0}
td.detail{white-space:normal;min-width:260px;max-width:520px;word-break:break-word}
`;

/** A cell whose sort key is `v` (empty sorts as text). */
function td(display: string, v: string | number | null, cls = ''): string {
  const key = v === null ? '' : String(v);
  return `<td${cls ? ` class="${cls}"` : ''} data-v="${escapeHtml(key)}">${display}</td>`;
}

function th(label: string, cls = '', title = ''): string {
  return `<th data-sortable${cls ? ` class="${cls}"` : ''}${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(label)}</th>`;
}

function setupTable(rows: SetupRow[]): string {
  if (rows.length === 0) return '<div class="scroll"><p class="empty">No tasks.</p></div>';
  const head = [
    th('Setup', 'l'),
    th('Tasks'),
    th('Correction rate', '', 'Share of tasks with at least one correction'),
    th('Interrupt rate', '', 'Share of tasks with at least one interrupt'),
    th('Tool failure rate', '', 'Failed tool calls / all tool calls'),
    th('Rework rate', '', 'Share of tasks with at least one rework edit'),
    th('Median cost'),
    th('Total cost'),
    th('Median time'),
    th('Median turns'),
  ].join('');
  const body = rows
    .map((r) => {
      const s = r.summary;
      const tag = r.enoughData ? '' : '<span class="tag">not enough data</span>';
      const unpriced =
        r.unpricedTasks > 0
          ? ` <span class="tag" title="${r.unpricedTasks} task(s) use an unpriced model and are left out of cost">${r.unpricedTasks} unpriced</span>`
          : '';
      return (
        `<tr${r.enoughData ? '' : ' class="insufficient"'}>` +
        td(`${escapeHtml(s.setup)}${tag}`, s.setup, 'l') +
        td(String(s.tasks), s.tasks) +
        td(formatPercent(s.correctionRate), s.correctionRate) +
        td(formatPercent(s.interruptRate), s.interruptRate) +
        td(formatPercent(s.toolFailureRate), s.toolFailureRate) +
        td(formatPercent(s.reworkRate), s.reworkRate) +
        td(formatMoney(s.medianCostUsd), s.medianCostUsd) +
        td(formatMoney(s.totalCostUsd) + unpriced, s.totalCostUsd) +
        td(formatDuration(s.medianDurationMs), s.medianDurationMs) +
        td(formatNumber(s.medianTurns), s.medianTurns) +
        '</tr>'
      );
    })
    .join('\n');
  return `<div class="scroll"><table class="sortable"><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function typeCell(t: ScoredTask): string {
  const c = classificationOf(t);
  const label = `${TASK_TYPE_LABELS[c.type]} · ${c.band}`;
  return td(`<span title="${escapeHtml(c.reasons.join('; '))}">${escapeHtml(label)}</span>`, label, 'l');
}

function survivalCell(t: ScoredTask): string {
  const s = t.truth?.survival;
  if (!s) return td(DASH, null);
  if (s.status !== 'measured') return td(`<span class="tag">${escapeHtml(s.status)}</span>`, -1);
  const r = s.checkpoints.find((c) => c.days === 7)?.rate ?? null;
  return r === null ? td('<span class="tag">pending</span>', -0.5) : td(formatPercent(r), r);
}

function recentTable(tasks: ScoredTask[]): string {
  const recent = [...tasks]
    .sort((a, b) => Date.parse(b.task.startedAt) - Date.parse(a.task.startedAt) || (a.task.id < b.task.id ? -1 : 1))
    .slice(0, RECENT_TASKS);
  if (recent.length === 0) return '<div class="scroll"><p class="empty">No tasks.</p></div>';
  const head = [
    th('Time', 'l'),
    th('Project', 'l'),
    th('Setup', 'l'),
    th('Prompt', 'l'),
    th('Corrections'),
    th('Interrupts'),
    th('Failures'),
    th('Rework'),
    th('Type', 'l', 'Task type · difficulty band'),
    th('Survival 7d'),
    th('Cost'),
  ].join('');
  const body = recent
    .map((t) => {
      const sig = t.signals;
      const setup = setupOf(t);
      const prompt = truncate(t.task.prompt, PROMPT_CHARS);
      return (
        '<tr>' +
        td(escapeHtml(formatTime(t.task.startedAt)), t.task.startedAt, 'l') +
        td(
          `<span title="${escapeHtml(t.projectPath ?? '')}">${escapeHtml(basename(t.projectPath))}</span>`,
          basename(t.projectPath),
          'l',
        ) +
        td(escapeHtml(setup), setup, 'l') +
        td(escapeHtml(prompt), prompt, 'l prompt') +
        td(String(sig.corrections), sig.corrections) +
        td(String(sig.interrupts), sig.interrupts) +
        td(String(sig.toolFailures), sig.toolFailures) +
        td(String(sig.reworkEdits), sig.reworkEdits) +
        typeCell(t) +
        survivalCell(t) +
        td(formatMoney(t.cost.usd), t.cost.usd) +
        '</tr>'
      );
    })
    .join('\n');
  return `<div class="scroll"><table class="sortable"><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function warningsSection(warnings: string[], tasks: ScoredTask[]): string {
  const unpriced = new Map<string, number>();
  for (const t of tasks) for (const m of new Set(t.cost.unpricedModels)) unpriced.set(m, (unpriced.get(m) ?? 0) + 1);
  const unpricedList = [...unpriced].sort((a, b) => b[1] - a[1]);

  const shown = warnings.slice(0, MAX_WARNINGS_SHOWN);
  const more = warnings.length - shown.length;
  const total = warnings.length + unpricedList.length;

  const unpricedHtml =
    unpricedList.length === 0
      ? '<p class="note">All models seen had a price entry.</p>'
      : '<h3>Unpriced models</h3><p class="note">Tasks using these models have no cost and are left out of cost medians and totals.</p><ul>' +
        unpricedList.map(([m, n]) => `<li><code>${escapeHtml(m)}</code> (${n} task${n === 1 ? '' : 's'})</li>`).join('') +
        '</ul>';
  const warningsHtml =
    warnings.length === 0
      ? '<p class="note">No parse warnings.</p>'
      : '<h3>Parse warnings</h3><ul>' +
        shown.map((w) => `<li>${escapeHtml(w)}</li>`).join('') +
        (more > 0 ? `<li>…and ${more} more</li>` : '') +
        '</ul>';
  return (
    `<section id="warnings"><h2>Warnings</h2><details><summary>${total} warning${total === 1 ? '' : 's'}</summary>` +
    unpricedHtml +
    warningsHtml +
    '</details></section>'
  );
}


// ---------------------------------------------------------------- P1 pieces

/** "23%" with its 95% interval underneath, or a dash. */
function ivCell(iv: Interval | null, fmt: (x: number) => string, extraTag = ''): string {
  if (iv === null) return td(DASH, null);
  const range = iv.n > 1 ? `${fmt(iv.low)}–${fmt(iv.high)}` : 'n = 1';
  return td(`${fmt(iv.value)}${extraTag}<span class="ci">${escapeHtml(range)} · n ${iv.n}</span>`, iv.value);
}

const wideTag = (iv: Interval | null): string =>
  isWide(iv) ? ` <span class="tag" title="95% interval wider than ${Math.round(WIDE_INTERVAL * 100)} points">wide</span>` : '';

function truthTable(rows: TruthRow[]): string {
  if (rows.length === 0) return '<div class="scroll"><p class="empty">No tasks.</p></div>';
  const head = [
    th('Setup', 'l'),
    th('Tasks'),
    th('Correction rate', '', 'Share of tasks with at least one correction, English tasks only'),
    th('Rule violations', '', 'Share of tasks with at least one rule violation'),
    th('Landed', '', 'Share of code tasks whose new lines reached your trunk branch within 7 days'),
    th('Survival 7d', '', 'Average share of landed AI lines still present 7 days after landing'),
    th('Survival 30d', '', 'Average share of landed AI lines still present 30 days after landing'),
    th('Median cost'),
    th('Median time'),
  ].join('');
  const body = rows
    .map((r) => {
      const tag = r.enoughData ? '' : '<span class="tag">not enough data</span>';
      const unmeasured =
        r.correctionUnmeasured > 0
          ? ` <span class="tag" title="${r.correctionUnmeasured} task(s) with non-English prompts are left out: correction detection is English-only">${r.correctionUnmeasured} not English</span>`
          : '';
      const fewSurv = (iv: Interval | null): string =>
        iv !== null && iv.n < MIN_SURVIVAL_TASKS ? ` <span class="tag" title="fewer than ${MIN_SURVIVAL_TASKS} measured tasks">few</span>` : '';
      return (
        `<tr${r.enoughData ? '' : ' class="insufficient"'}>` +
        td(`${escapeHtml(r.setup)}${tag}`, r.setup, 'l') +
        td(String(r.tasks), r.tasks) +
        ivCell(r.correction, formatPercent, wideTag(r.correction) + unmeasured) +
        ivCell(r.violation, formatPercent, wideTag(r.violation)) +
        ivCell(r.landed, formatPercent, wideTag(r.landed)) +
        ivCell(r.survival7, formatPercent, fewSurv(r.survival7)) +
        ivCell(r.survival30, formatPercent, fewSurv(r.survival30)) +
        ivCell(r.medianCost, (x) => formatMoney(x)) +
        ivCell(r.medianDuration, (x) => formatDuration(x)) +
        '</tr>'
      );
    })
    .join('\n');
  return `<div class="scroll"><table class="sortable"><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function strataSection(tasks: ScoredTask[]): string {
  const strata = buildStrata(tasks);
  const findings = strata.flatMap((s) => s.findings.map((f) => `<li><strong>${escapeHtml(s.label)}:</strong> ${escapeHtml(f)}</li>`));
  const comparable = strata.filter((s) => s.rows.filter((r) => r.enoughData).length >= 2).length;
  const findingsHtml =
    findings.length > 0
      ? `<ul class="findings">${findings.join('')}</ul>`
      : `<p class="note"><strong>No clear differences yet.</strong> ${
          comparable === 0
            ? `No task type + difficulty band has two setups with ${MIN_TASKS_FOR_COMPARISON}+ tasks each, so no setup can be fairly compared with another yet.`
            : 'Where two setups can be compared, their 95% intervals overlap.'
        }</p>`;
  const tables = strata
    .map(
      (s) =>
        `<details><summary>${escapeHtml(s.label)} · ${s.tasks} task${s.tasks === 1 ? '' : 's'} · ${s.rows.length} setup${s.rows.length === 1 ? '' : 's'}</summary>${truthTable(s.rows)}</details>`,
    )
    .join('\n');
  return `<section id="strata">
<h2>Within task type and difficulty</h2>
<p class="note">Setups are compared only inside the same task type and difficulty band, because harder tasks tend to go to stronger models. A difference is stated only when both setups have at least ${MIN_TASKS_FOR_COMPARISON} tasks in the band (${MIN_SURVIVAL_TASKS} measured tasks for survival) and their 95% intervals do not overlap. That test is strict on purpose.</p>
${findingsHtml}
${tables || '<p class="empty">No tasks.</p>'}
</section>`;
}

function mixSection(tasks: ScoredTask[]): string {
  const mix = mixCounts(tasks);
  const typeCells = TASK_TYPES.filter((t) => mix.byType.has(t))
    .map((t) => `<li>${escapeHtml(TASK_TYPE_LABELS[t])}: ${mix.byType.get(t)}</li>`)
    .join('');
  const bandCells = BANDS.filter((b) => mix.byBand.has(b))
    .map((b) => `<li>${escapeHtml(b)}: ${mix.byBand.get(b)}</li>`)
    .join('');
  return `<section id="mix">
<h2>Task mix</h2>
<details><summary>${tasks.length} task${tasks.length === 1 ? '' : 's'} by type and difficulty</summary>
<h3>Type</h3><ul>${typeCells || '<li>none</li>'}</ul>
<h3>Difficulty band</h3><ul>${bandCells || '<li>none</li>'}</ul>
<p class="note">Type comes from prompt keywords (English only), the files written and whether any were written. ${mix.lowConfidence} task${mix.lowConfidence === 1 ? '' : 's'} had weak evidence (low confidence). ${mix.nonEnglish} task${mix.nonEnglish === 1 ? ' has' : 's have'} a non-English opening prompt: keywords are skipped for them. Difficulty band uses files written and lines added (small: 1 file and up to 40 lines; medium: up to 4 files and 250 lines; large: more; no-code: nothing written). Turns, time and cost are not used because a struggling model would push its own tasks into a harder band.</p>
</details>
</section>`;
}

function rulesSection(tasks: ScoredTask[], sources: string[]): string {
  const all: Array<{ t: ScoredTask; v: NonNullable<NonNullable<ScoredTask['truth']>['violations']>[number] }> = [];
  let checked = 0;
  for (const t of tasks) {
    const vs = t.truth?.violations;
    if (!vs) continue;
    checked++;
    for (const v of vs) all.push({ t, v });
  }
  const counts = new Map<RuleId, number>();
  for (const { v } of all) counts.set(v.rule, (counts.get(v.rule) ?? 0) + 1);
  const countList = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([r, n]) => `<li>${escapeHtml(RULE_LABELS[r])}: ${n}</li>`)
    .join('');
  const recent = all
    .sort((a, b) => (a.v.timestamp < b.v.timestamp ? 1 : a.v.timestamp > b.v.timestamp ? -1 : 0))
    .slice(0, RECENT_VIOLATIONS);
  const rows = recent
    .map(({ t, v }) => {
      const setup = setupOf(t);
      return (
        '<tr>' +
        td(escapeHtml(formatTime(v.timestamp)), v.timestamp, 'l') +
        td(escapeHtml(setup), setup, 'l') +
        td(escapeHtml(RULE_LABELS[v.rule]) + (v.blocked ? ' <span class="tag" title="You rejected this call">blocked</span>' : ''), v.rule, 'l') +
        td(escapeHtml(v.detail), v.detail, 'l detail') +
        td(escapeHtml(v.source), v.source, 'l detail') +
        '</tr>'
      );
    })
    .join('\n');
  const table =
    recent.length === 0
      ? '<p class="note">No rule violations found.</p>'
      : `<div class="scroll"><table class="sortable"><thead><tr>${th('Time', 'l')}${th('Setup', 'l')}${th('Rule', 'l')}${th('Evidence', 'l')}${th('Rule source', 'l')}</tr></thead><tbody>\n${rows}\n</tbody></table></div>`;
  const srcList =
    sources.length === 0
      ? '<p class="note">Only the defaults were used: commits and pushes need to be asked for, writes outside the project folder are flagged. Add <code>~/.benchstick/rules.json</code> to state your rules exactly.</p>'
      : `<ul>${sources.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join('')}</ul>`;
  return `<section id="rules">
<h2>Rule violations</h2>
<p class="note">${checked} task${checked === 1 ? '' : 's'} checked, ${all.length} violation${all.length === 1 ? '' : 's'}. These checks are heuristics: "asked to commit" and "don't touch X" are recognised in English only, and instruction files are read as they are today, not as they were when the task ran.</p>
${countList ? `<ul>${countList}</ul>` : ''}
${table}
<details><summary>Rules applied</summary>${srcList}</details>
</section>`;
}

function survivalNote(tasks: ScoredTask[]): string {
  const counts = new Map<string, number>();
  let computed = 0;
  for (const t of tasks) {
    const s = t.truth?.survival;
    if (!s) continue;
    computed++;
    counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  }
  const label: Record<string, string> = {
    measured: 'landed on trunk',
    pending: 'not committed yet (within 7 days)',
    'not-landed': 'never reached trunk',
    'no-code': 'no new code',
    'no-repo': 'not in a git repository on this machine',
    error: 'repository could not be read',
  };
  const items = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<li>${escapeHtml(label[k] ?? k)}: ${n}</li>`)
    .join('');
  return `<section id="survival">
<h2>Code survival</h2>
<p class="note">For each task, Benchstick takes the new lines the AI wrote, finds the first commit on your trunk branch (origin's default branch as last fetched, else main/master) that contains them, and checks how many are still there 7 and 30 days later. It reads <code>.git</code> directly; no git command is run. Lines are matched by content, so reformatted lines count as removed, and a renamed file counts as deleted. Code written through shell commands is not seen. Claude Code deletes transcripts after 30 days by default; Benchstick keeps tasks in its database, so scan at least once a month to get the 30-day number.</p>
${computed === 0 ? '<p class="note">Survival was not computed in this scan.</p>' : `<ul>${items}</ul>`}
</section>`;
}

function layerCell(m: LayerMean): string {
  if (m.mean === null) return `<td class="num" data-v="">${DASH}</td>`;
  return `<td class="num" data-v="${m.mean}">${Math.round(m.mean * 100)}%<div class="iv">${m.n} run${m.n === 1 ? '' : 's'}</div></td>`;
}

function gradesSection(g: ReportInput['grades']): string {
  if (!g || g.grades.length === 0) return '';
  const rows = summarizeGrades(g.grades);
  const js = judgeStats(g.pairs);
  const body = rows
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.setup)}<div class="iv">${escapeHtml(r.company)} · ${r.level === 'model' ? 'neutral agent' : 'real tool'}</div></td><td class="num" data-v="${r.runs}">${r.runs}</td>` +
        `${layerCell(r.exec)}${layerCell(r.future)}${layerCell(r.acceptance)}${layerCell(r.judge)}${layerCell(r.visual)}` +
        `<td class="num" data-v="${r.violations}">${r.violations}</td><td class="num" data-v="${r.medianCostUsd ?? ''}">${escapeHtml(formatMoney(r.medianCostUsd))}</td><td class="num" data-v="${r.medianDurationMs ?? ''}">${escapeHtml(formatDuration(r.medianDurationMs))}</td></tr>`,
    )
    .join('\n');
  const alpha = js.alpha === null ? 'not measurable yet' : js.alpha.toFixed(2);
  return `<section id="grades">
<h2>Replay grades <span class="meta">· batch ${escapeHtml(g.batchId)}</span></h2>
<table class="sortable"><thead><tr><th>Setup</th><th class="num">Runs</th><th class="num" title="Your build/typecheck/lint/tests that pass on your accepted code: share that pass on the run">Checks</th><th class="num" title="Tests you wrote later for this feature, calibrated on your accepted code">Future tests</th><th class="num" title="Your kept tests + public API shape of your accepted change">Matches kept</th><th class="num" title="Share of blind pairwise judge wins (ties count half); your overrides win">Judges</th><th class="num" title="1 - pixel difference vs your accepted UI, 3 screen sizes; only when screenshots are stable">Visual</th><th class="num">Rule breaks</th><th class="num">Median cost</th><th class="num">Median time</th></tr></thead>
<tbody>${body}</tbody></table>
<p class="note">Each layer is averaged over the runs where it could be measured (count under each value). Judges never judge their own company's model; each pair is shown to each judge in both orders. Judge agreement (Krippendorff's alpha): ${escapeHtml(alpha)}${js.lowAgreement ? ' <strong>LOW: do not trust judge results alone</strong>' : ''}; ${js.pairs} pair(s), ${js.overridden} decided by you. Ranking with confidence intervals is in "What to use".</p>
</section>`;
}

// ---------------------------------------------------------------- render

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/** One line saying what was left out of the tables and why, so nothing is hidden silently. */
export function automatedNote(a: AutomatedSummary | null | undefined): string {
  if (!a) return '';
  const parts: string[] = [];
  if (a.sessions > 0) {
    parts.push(`${plural(a.sessions, 'automated session')} ($${a.usd.toFixed(2)} API-price equivalent) where no prompt was typed by a person, such as hooks or scripts running the tool in the background`);
  }
  if ((a.noReplyTasks ?? 0) > 0) {
    parts.push(`${plural(a.noReplyTasks ?? 0, 'task')} no model answered (usage limit reached, sign-in error, or nothing sent)`);
  }
  if (parts.length === 0) return '';
  return `<p class="meta automated-note">Left out of every table: ${parts.join('; and ')}.</p>`;
}

/** How often the plan's usage limits stopped work, and on which model. */
export function limitsNote(l: LimitSummary | null | undefined): string {
  if (!l || l.total === 0) return '';
  const kinds = (['5-hour', 'weekly'] as const).filter((k) => l.byKind[k] > 0).map((k) => `${l.byKind[k]}× the ${k} limit`);
  const top = l.byModel[0];
  const model = top ? ` Most hits came right after ${escapeHtml(top[0])} (${top[1]} of ${l.total}).` : '';
  const last = l.last ? ` Last: ${escapeHtml(formatTime(l.last))}.` : '';
  return `<aside class="honesty limits-note" role="note"><strong>Usage limits</strong><p>Your plan's usage limit stopped work ${plural(l.total, 'time')}: ${kinds.join(', ')}.${model}${last} If this happens often, the cheaper setups in "Biggest saving" and the tables below are where to save quota.</p></aside>`;
}

const HOOK_EVENT_LABELS: Record<string, string> = {
  PreToolUse: 'Before a tool call',
  PostToolUse: 'After a tool call',
  PostToolUseFailure: 'After a failed tool call',
  Stop: 'When Claude stops',
  SubagentStop: 'When a subagent stops',
  SessionStart: 'Session start',
  SessionEnd: 'Session end',
  UserPromptSubmit: 'When you send a prompt',
  PreCompact: 'Before compaction',
  PostCompact: 'After compaction',
  Notification: 'Notifications',
  PermissionRequest: 'Permission prompts',
};

function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`;
  return `${n} B`;
}

/** Time Claude waited on the user's own hooks, by event, and the hooks that used the most time. */
export function hooksSection(h: HookSummary | null | undefined): string {
  if (!h || h.runs === 0) return '';
  const events = h.byEvent
    .map((e) => {
      const avg = e.waits > 0 ? e.waitMs / e.waits : null;
      const name = HOOK_EVENT_LABELS[e.event] ?? e.event;
      return `<tr>${td(`${escapeHtml(name)} <span class="meta">${escapeHtml(e.event)}</span>`, name, 'l')}${td(String(e.waits), e.waits, 'num')}${td(String(e.runs), e.runs, 'num')}${td(formatDuration(e.waitMs), e.waitMs, 'num')}${td(avg === null ? DASH : `${(avg / 1000).toFixed(1)}s`, avg, 'num')}</tr>`;
    })
    .join('\n');
  const top = h.top
    .map((r) => `<tr>${td(`<code>${escapeHtml(r.label)}</code>`, r.label, 'l')}${td(escapeHtml(r.event), r.event, 'l')}${td(String(r.runs), r.runs, 'num')}${td(formatDuration(r.processMs), r.processMs, 'num')}${td(String(r.errors), r.errors, 'num')}</tr>`)
    .join('\n');
  const asyncNote = h.asyncRuns > 0 ? ` ${plural(h.asyncRuns, 'async run')} did not hold Claude up and are not in the wait.` : '';
  const bg = h.background && h.background.runs > 0
    ? ` Another ${formatDuration(h.background.waitMs)} of hook wait ran inside ${plural(h.background.sessions, 'session')} started by scripts or hooks (no prompt typed by you); it is not counted here.`
    : '';
  const problems = h.errors + h.cancelled > 0 ? ` ${plural(h.errors, 'blocking run')} failed and ${h.cancelled} ${h.cancelled === 1 ? 'was' : 'were'} cancelled.` : '';
  const asyncErrors = (h.asyncErrors ?? 0) > 0 ? ` ${plural(h.asyncErrors, 'async run')} ended with an error code; the log often does not say which hook.` : '';
  return `<section id="hooks">
<h2>Hook overhead</h2>
<p>Claude waited <strong>${formatDuration(h.waitMs)}</strong> on your hooks across ${plural(h.sessions, 'session')}: ${plural(h.runs, 'hook run')}, ${formatDuration(h.processMs)} of hook process time, and ${formatBytes(h.bytes)} of transcript taken by hook records.${asyncNote}${problems}${asyncErrors}${bg}</p>
<div class="scroll"><table class="sortable"><thead><tr>${th('When', 'l')}${th('Waits', 'num', 'Moments Claude waited: tool calls, stops, session starts')}${th('Hook runs', 'num')}${th('Total wait', 'num')}${th('Average wait', 'num')}</tr></thead><tbody>
${events}
</tbody></table></div>
<h3>Hooks that used the most time</h3>
<div class="scroll"><table class="sortable"><thead><tr>${th('Hook', 'l', 'Script name from the hook command; the full command is not kept')}${th('Event', 'l')}${th('Runs', 'num')}${th('Process time', 'num', 'Sum of this hook\'s own run times')}${th('Failed', 'num')}</tr></thead><tbody>
${top}
</tbody></table></div>
<p class="note">Hooks on the same event for one tool call run side by side, so a wait counts only the slowest of them; process time adds up every hook's own run time, which is why it is larger. Parallel sessions each count their own wait. Hooks run by sessions with no prompt typed by you are left out. To cut the wait, remove or narrow the slowest hooks in your Claude Code settings or the plugins that install them.</p>
</section>`;
}

const REBUILD_CAUSES: Record<RebuildCause, { label: string; fix: string }> = {
  model_switch: { label: 'Switched model', fix: 'Each model has its own cache. Pick the model at the start, or open a new session instead of /model.' },
  idle_long: { label: 'Came back after an hour or more', fix: 'Even the 1-hour cache is gone. Start fresh with a short handoff note instead of resuming a long session.' },
  idle_short: { label: 'Came back after 5 to 60 minutes', fix: 'The 5-minute cache expired. Batch questions, or accept it for short breaks.' },
  new_content: { label: 'Large new content', fix: 'A big file, tool output or paste. Read files in parts and keep tool output short.' },
  compaction: { label: 'Compaction', fix: 'The compacted context is written again. Compacting less often, or starting fresh, avoids it.' },
  session_start: { label: 'Session start', fix: 'Unavoidable: the system prompt, tools and instructions are written once. A smaller setup makes it cheaper.' },
};

/** How often the prompt cache was rebuilt, why, and what it cost. */
export function rebuildsSection(r: RebuildSummary | null | undefined): string {
  if (!r || r.rebuilds === 0) return '';
  const rows = r.byCause
    .map((c) => {
      const info = REBUILD_CAUSES[c.cause];
      return `<tr>${td(escapeHtml(info.label), info.label, 'l')}${td(String(c.rebuilds), c.rebuilds, 'num')}${td(`${Math.round(c.tokens / 1e6 * 10) / 10}M`, c.tokens, 'num')}${td(formatMoney(c.usd), c.usd, 'num')}${td(formatMoney(c.extraUsd), c.extraUsd, 'num')}${td(escapeHtml(info.fix), info.fix, 'l')}</tr>`;
    })
    .join('\n');
  const avoidable = r.byCause.filter((c) => c.cause !== 'session_start').reduce((a, c) => a + c.extraUsd, 0);
  const unpriced = r.unpriced > 0 ? ` ${plural(r.unpriced, 'rebuild')} on unpriced models ${r.unpriced === 1 ? 'is' : 'are'} counted but not priced.` : '';
  return `<section id="rebuilds">
<h2>Cache rebuilds</h2>
<p>The prompt cache was rebuilt <strong>${r.rebuilds}</strong> times in the main conversation, writing ${Math.round(r.tokens / 1e6)}M tokens for ${formatMoney(r.usd)}. Reading the same tokens from cache would have cost ${formatMoney(r.usd - r.extraUsd)}, so rebuilds added <strong>${formatMoney(r.extraUsd)}</strong>, ${formatMoney(avoidable)} of it outside session starts.${unpriced}</p>
<div class="scroll"><table class="sortable"><thead><tr>${th('Cause', 'l')}${th('Rebuilds', 'num')}${th('Tokens written', 'num')}${th('Write cost', 'num', 'API list price of the cache writes')}${th('Extra cost', 'num', 'Write cost minus what reading the same tokens from cache would cost')}${th('What helps', 'l')}</tr></thead><tbody>
${rows}
</tbody></table></div>
<p class="note">A rebuild is a reply that wrote at least ${REBUILD_MIN_TOKENS.toLocaleString('en-US')} tokens to the cache. Each gets the first cause that fits, in the order: session start, compaction, model switch, an hour or more idle, 5 to 60 minutes idle, otherwise large new content. Subagent replies are left out because the log does not say which subagent wrote them; their cost is still in every other figure. Costs are API list-price equivalents.</p>
</section>`;
}

export function renderReport(input: ReportInput): string {
  const { tasks } = input;
  const setups = buildSetupRows(tasks);
  const projects = buildProjectRows(tasks);
  const date = escapeHtml(input.priceTableDate);

  const projectSections = projects
    .map((p) => {
      const full = p.projectPath ? `<span class="path">${escapeHtml(p.projectPath)}</span>` : '';
      return `<section class="project"><h3><span class="private">${escapeHtml(basename(p.projectPath))}</span> <span class="meta">· ${p.tasks} task${p.tasks === 1 ? '' : 's'}</span>${full}</h3>${setupTable(p.setups)}</section>`;
    })
    .join('\n');

  const drift = buildDrift(tasks);
  const main = `<header class="topbar">
<div>
<h1>Benchstick scan</h1>
<p class="meta">Generated ${escapeHtml(formatTime(input.generatedAt))} · ${input.scannedFiles} file${input.scannedFiles === 1 ? '' : 's'} scanned · ${input.sessions} session${input.sessions === 1 ? '' : 's'} · ${tasks.length} task${tasks.length === 1 ? '' : 's'}</p>
<span class="offline">Offline scan · nothing left this machine</span>
</div>
${toolbarHtml()}
</header>
${headlineHtml(headline(tasks, input.answers))}
${tilesHtml(kpiTiles(tasks, input.sessions, input.answers))}
${automatedNote(input.automated)}
${limitsNote(input.limits)}
${costCheckNote(input.costCheck)}
${driftAlert(drift)}
<aside class="honesty" role="note">
<strong>Read this before comparing setups</strong>
<p>These are observational numbers. People give harder tasks to stronger models, so a setup with more corrections is not necessarily worse. Fair comparisons are in "Within task type and difficulty" below; the overall tables mix easy and hard tasks. Every rate has a 95% interval under it: if two intervals overlap, the difference may be noise. Setups with fewer than ${MIN_TASKS_FOR_COMPARISON} tasks are marked 'not enough data'. Correction detection is English-only: tasks with non-English prompts are left out of correction rates. Cost is the API list-price equivalent (price table dated ${date}); subscription users don't pay this.</p>
</aside>

<section id="setups">
<h2>Setups</h2>
${setupTable(setups)}
<p class="note">A setup is the tool plus the main model of each task (the main-conversation model with the most output tokens; subagent models are not counted). Rates are per task, except tool failure rate, which is failed calls / all calls. Median cost and total cost leave out tasks with an unpriced model.</p>
</section>

<section id="truth">
<h2>Truth signals by setup</h2>
${truthTable(buildTruthRows(tasks))}
<p class="note">Numbers under each value are the 95% interval and the number of tasks it is based on. Rates use Wilson intervals; survival, cost and time use a seeded bootstrap (the same data always gives the same interval). Survival counts only tasks whose code landed and whose checkpoint has passed.</p>
</section>

${answersSection(input.answers)}

${gradesSection(input.grades)}

${strataSection(tasks)}

${effortNote(tasks)}

${subagentSection(tasks)}

${driftSection(drift)}

${survivalNote(tasks)}

${hooksSection(input.hooks)}

${rebuildsSection(input.rebuilds)}

${rulesSection(tasks, input.ruleSources ?? [])}

${mixSection(tasks)}

<section id="projects">
<h2>By project</h2>
${projectSections || '<p class="empty">No tasks.</p>'}
</section>

<section id="recent">
<h2>Recent tasks</h2>
<p class="note">The ${Math.min(RECENT_TASKS, tasks.length)} most recent tasks by start time. Prompts are redacted and cut to ${PROMPT_CHARS} characters.</p>
${recentTable(tasks)}
</section>

${warningsSection(input.warnings, tasks)}
<p class="foot">Generated by Benchstick ${escapeHtml(input.version ?? '')} on this machine. This file loads nothing from the network (its Content-Security-Policy forbids it). Share mode blurs names on screen only: share screenshots, not this file.</p>
`;
  const nav = navHtml(sectionsIn(main, SECTION_LABELS));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="no-referrer">
<title>Benchstick dashboard</title>
<style>${CSS}${DASHBOARD_CSS}</style>
</head>
<body>
<div class="layout">
${nav}
<main>
${main}
</main>
</div>
<script>${DASHBOARD_SCRIPT}</script>
</body>
</html>
`;
}
