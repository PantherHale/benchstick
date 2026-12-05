/**
 * The scan pipeline: logs -> sessions -> tasks -> signals + cost + truth
 * (P1: type/band, rule violations) -> SQLite -> survival pass over ALL stored
 * tasks (git) -> HTML.
 *
 * Offline by construction: this file and everything it imports only read local
 * files and write the local database and report. The CLI additionally turns on
 * the runtime offline guard before calling runScan.
 */
import { answersFromStore } from './report/answers-html.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadClaudeCodeSessionFiles } from './adapters/logs/claude-code.ts';
import { discoverLogs, LOG_ADAPTERS } from './adapters/logs/index.ts';
import type { HookRun, Session, Task, ToolSource } from './types.ts';
import { splitSession } from './tasks/split.ts';
import { computeSignals } from './signals/index.ts';
import { BUILTIN_PRICES, PRICE_TABLE_DATE } from './pricing/prices.ts';
import { loadPriceOverrides, mergePriceTables } from './pricing/overrides.ts';
import { costForTask } from './pricing/cost.ts';
import { Store, type StoredTask } from './store/db.ts';
import { renderReport, type AutomatedSummary } from './report/html.ts';
import { writeReport } from './report/write.ts';
import { packageVersion } from './version.ts';
import { classifyTask } from './tasks/classify.ts';
import { checkTaskRules, promptTexts } from './signals/rules.ts';
import { loadRulesFile, rulesForProject, type RuleConfig } from './signals/instructions.ts';
import { SurvivalTracker } from './survival/survival.ts';
import { isFinalSurvival, type TaskTruth } from './truth.ts';
import { collapseSkippedTypeWarnings } from './scan-warnings.ts';
import { hasNoModelReply, limitHits, summarizeLimits, type LimitHit, type LimitSummary } from './signals/limits.ts';
import { summarizeHooks, type HookSummary } from './signals/hooks.ts';
import { cacheRebuilds, summarizeRebuilds, type CacheRebuild, type RebuildSummary } from './signals/rebuilds.ts';
import { summarizeCostCheck, type CostCheck, type CostPair } from './signals/cost-check.ts';
import { recheckStoredTasks } from './recheck.ts';

export interface ScanOptions {
  /** Claude Code projects dir. Default ~/.claude/projects (or $CLAUDE_CONFIG_DIR/projects). */
  logsRoot?: string;
  /**
   * P8: which tools' logs to read. Default: every registered adapter, EXCEPT
   * that an explicit `logsRoot` with no `tools` and no `logRoots` means
   * "Claude Code only" (keeps the P0-P7 meaning of --logs).
   */
  tools?: readonly ToolSource[];
  /** P8: per-tool log folder overrides (claude-code here wins over logsRoot). */
  logRoots?: Partial<Record<ToolSource, string>>;
  /** SQLite path. Default ~/.benchstick/benchstick.db. */
  dbPath?: string;
  /** Report path. Default ~/.benchstick/report.html. */
  reportPath?: string;
  /** Price override JSON. Default ~/.benchstick/prices.json (missing is fine). */
  pricesPath?: string;
  /** Rules file. Default ~/.benchstick/rules.json (missing is fine). */
  rulesPath?: string;
  /** Skip the git survival pass (stored survival results are kept as they are). */
  skipSurvival?: boolean;
  /** Home folder used to find ~/.claude/CLAUDE.md (tests). Default os.homedir(). */
  home?: string;
  /** Override "now" (tests). */
  now?: () => Date;
  /**
   * Ingest only these transcript files (the end-of-task hook). Survival, the
   * report and the scan-run record are skipped: the next full scan does them.
   */
  sessionFiles?: readonly string[];
}

export interface ScanResult {
  scannedFiles: number;
  sessions: number;
  tasks: number;
  dbPath: string;
  reportPath: string;
  warnings: string[];
  unpricedModels: string[];
  /** Survival pass: tasks measured / skipped because final / failed. */
  survival: { measured: number; kept: number; errors: number; skipped: boolean };
  /** Sessions with no prompt typed by a person (hooks, scripts): counted, not stored. */
  automated: AutomatedSummary;
  /** Usage-limit notices in this scan's logs (full scans only; null for a single-session hook ingest). */
  limits: LimitSummary | null;
  /** Benchstick's prices vs the tool's own totals (full scans only; null for a hook ingest). */
  costCheck: CostCheck | null;
  /** Time spent waiting on the user's hooks (full scans only; null for a hook ingest). */
  hooks: HookSummary | null;
  /** Large cache rewrites and their causes (full scans only; null for a hook ingest). */
  rebuilds: RebuildSummary | null;
}

export const RULE_SOURCES_META_KEY = 'rule_sources';
export const AUTOMATED_META_KEY = 'automated_summary';

/** The whole session as one task, to price sessions that have no person-typed prompt. */
function wholeSessionTask(session: Session): Task {
  return {
    id: `${session.id}#0`,
    sessionId: session.id,
    index: 0,
    prompt: '',
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    models: session.models,
    boundary: 'session_start',
    events: session.events,
  };
}

function readAutomated(store: Store): AutomatedSummary | null {
  const raw = store.getMeta(AUTOMATED_META_KEY);
  // Older databases stored the summary before noReplyTasks existed.
  if (!raw) return null;
  const s = JSON.parse(raw) as Partial<AutomatedSummary>;
  return { sessions: s.sessions ?? 0, usd: s.usd ?? 0, noReplyTasks: s.noReplyTasks ?? 0 };
}

export const LIMITS_META_KEY = 'limit_summary';

function readLimits(store: Store): LimitSummary | null {
  const raw = store.getMeta(LIMITS_META_KEY);
  return raw ? (JSON.parse(raw) as LimitSummary) : null;
}

export const COST_CHECK_META_KEY = 'cost_check';

export const HOOKS_META_KEY = 'hook_summary';

export const REBUILDS_META_KEY = 'cache_rebuilds';

function readRebuilds(store: Store): RebuildSummary | null {
  const raw = store.getMeta(REBUILDS_META_KEY);
  return raw ? (JSON.parse(raw) as RebuildSummary) : null;
}

function readHooks(store: Store): HookSummary | null {
  const raw = store.getMeta(HOOKS_META_KEY);
  return raw ? (JSON.parse(raw) as HookSummary) : null;
}

function readCostCheck(store: Store): CostCheck | null {
  const raw = store.getMeta(COST_CHECK_META_KEY);
  return raw ? (JSON.parse(raw) as CostCheck) : null;
}

export function benchstickHome(): string {
  return process.env.BENCHSTICK_HOME ?? join(homedir(), '.benchstick');
}

export function runScan(opts: ScanOptions = {}): ScanResult {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const home = benchstickHome();
  const dbPath = opts.dbPath ?? join(home, 'benchstick.db');
  const reportPath = opts.reportPath ?? join(home, 'report.html');

  const overrides = loadPriceOverrides(opts.pricesPath ?? join(home, 'prices.json'));
  const table = mergePriceTables(BUILTIN_PRICES, overrides);
  const priceTableDate = overrides.length > 0 ? `${PRICE_TABLE_DATE} + ${overrides.length} user override(s)` : PRICE_TABLE_DATE;

  const userRules = loadRulesFile(opts.rulesPath ?? join(home, 'rules.json'));
  const rulesByProject = new Map<string | null, RuleConfig>();
  const rulesFor = (projectPath: string | null): RuleConfig => {
    let r = rulesByProject.get(projectPath);
    if (!r) {
      r = rulesForProject(projectPath, userRules, opts.home !== undefined ? { home: opts.home } : {});
      rulesByProject.set(projectPath, r);
    }
    return r;
  };

  const partial = opts.sessionFiles !== undefined;
  let files: string[];
  let sessions: Session[];
  if (partial) {
    files = [...(opts.sessionFiles ?? [])];
    sessions = loadClaudeCodeSessionFiles(files);
  } else {
    const tools = opts.tools ?? (opts.logsRoot !== undefined && opts.logRoots === undefined ? ['claude-code' as const] : LOG_ADAPTERS.map((a) => a.id));
    const roots: Partial<Record<ToolSource, string>> = { ...(opts.logsRoot !== undefined && { 'claude-code': opts.logsRoot }), ...opts.logRoots };
    files = [];
    sessions = [];
    for (const d of discoverLogs(tools, roots)) {
      files.push(...d.files);
      if (d.files.length > 0) sessions.push(...d.adapter.load(d.files));
    }
    sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }

  const warnings = new Set<string>();
  const unpriced = new Set<string>();
  const store = new Store(dbPath);
  let taskCount = 0;
  const automated: AutomatedSummary = { sessions: 0, usd: 0, noReplyTasks: 0 };
  const limits: LimitHit[] = [];
  const costPairs: CostPair[] = [];
  const hookRuns: HookRun[] = [];
  const rebuilds: CacheRebuild[] = [];
  let hookSessions = 0;
  const backgroundHookRuns: HookRun[] = [];
  let backgroundHookSessions = 0;
  try {
    for (const session of sessions) {
      for (const w of session.warnings) warnings.add(`${session.id}: ${w}`);
      if (session.automated === true) {
        // Hooks and scripts running the tool headlessly are not the person's work:
        // count them, keep them out of every comparison, and drop rows an older scan stored.
        automated.sessions++;
        if (session.hooks?.length) {
          backgroundHookSessions++;
          backgroundHookRuns.push(...session.hooks);
        }
        automated.usd += costForTask(wholeSessionTask(session), table, priceTableDate).usd ?? 0;
        store.forgetSession(session.id);
        continue;
      }
      limits.push(...limitHits(session));
      rebuilds.push(...cacheRebuilds(session, table));
      if (session.hooks?.length) {
        hookSessions++;
        hookRuns.push(...session.hooks);
      }
      for (const w of session.toolCost ?? []) {
        // Price only what happened inside the window the tool's total covers.
        const from = Date.parse(w.from);
        const to = Date.parse(w.to);
        const inWindow = wholeSessionTask({ ...session, events: session.events.filter((e) => Date.parse(e.timestamp) >= from && Date.parse(e.timestamp) <= to) });
        costPairs.push({ benchstickUsd: costForTask(inWindow, table, priceTableDate).usd, toolUsd: w.usd });
      }
      const previous = store.truthForSession(session.id);
      const rules = rulesFor(session.projectPath);
      const priorPrompts: string[] = [];
      const scored: StoredTask[] = splitSession(session).flatMap((task) => {
        if (hasNoModelReply(task)) {
          // No model answered (usage limit, sign-in error, nothing sent): nothing to compare.
          automated.noReplyTasks++;
          priorPrompts.push(...promptTexts(task));
          return [];
        }
        const cost = costForTask(task, table, priceTableDate);
        for (const m of cost.unpricedModels) unpriced.add(m);
        const kept = previous.get(task.id)?.survival ?? null;
        const truth: TaskTruth = {
          classification: classifyTask(task, { cwd: session.projectPath }),
          violations: checkTaskRules(task, { config: rules, priorPrompts: [...priorPrompts], projectPath: session.projectPath }),
          survival: isFinalSurvival(kept) ? kept : null,
        };
        priorPrompts.push(...promptTexts(task));
        return [
          {
            task,
            signals: computeSignals(task),
            cost: { usd: cost.usd, unpricedModels: cost.unpricedModels, priceTableDate: cost.priceTableDate },
            projectPath: session.projectPath,
            tool: session.source,
            truth,
          },
        ];
      });
      taskCount += scored.length;
      store.saveSession(session, scored);
    }
    if (partial) {
      return {
        scannedFiles: files.length,
        sessions: sessions.length,
        tasks: taskCount,
        unpricedModels: [...unpriced].sort(),
        warnings: [...warnings],
        dbPath,
        reportPath,
        survival: { measured: 0, kept: 0, errors: 0, skipped: true },
        automated,
        limits: null,
        costCheck: null,
        hooks: null,
        rebuilds: null,
      };
    }
    // Tasks whose logs are gone were scored by an older Benchstick: score them with today's checks.
    recheckStoredTasks(store, new Set(sessions.map((s) => s.id)), rulesFor);
    const survival = opts.skipSurvival
      ? { measured: 0, kept: 0, errors: 0, skipped: true }
      : runSurvivalPass(store, now(), warnings);
    const ruleSources = [...new Set([...rulesByProject.values()].flatMap((r) => r.sources))].sort();
    store.setMeta(RULE_SOURCES_META_KEY, JSON.stringify(ruleSources));
    store.setMeta(AUTOMATED_META_KEY, JSON.stringify(automated));
    const limitSummary = summarizeLimits(limits);
    store.setMeta(LIMITS_META_KEY, JSON.stringify(limitSummary));
    const costCheck = summarizeCostCheck(costPairs);
    store.setMeta(COST_CHECK_META_KEY, JSON.stringify(costCheck));
    const hookSummary = summarizeHooks(hookRuns, hookSessions);
    const background = summarizeHooks(backgroundHookRuns, backgroundHookSessions);
    if (background.runs > 0) hookSummary.background = { sessions: background.sessions, runs: background.runs, waitMs: background.waitMs };
    store.setMeta(HOOKS_META_KEY, JSON.stringify(hookSummary));
    const rebuildSummary = summarizeRebuilds(rebuilds);
    store.setMeta(REBUILDS_META_KEY, JSON.stringify(rebuildSummary));

    for (const m of unpriced) {
      warnings.add(`No price for model "${m}": tasks using it show no cost. Add it to ~/.benchstick/prices.json.`);
    }
    const collapsed = collapseSkippedTypeWarnings(warnings);
    const warningList = collapsed.summary === null ? collapsed.kept : [collapsed.summary, ...collapsed.kept];
    store.recordRun({
      startedAt,
      finishedAt: now().toISOString(),
      scannedFiles: files.length,
      sessions: sessions.length,
      tasks: taskCount,
      warnings: warningList,
      priceTableDate,
    });
    const scanTasks = store.loadTasks();
    const html = renderReport({
      version: packageVersion(),
      generatedAt: now().toISOString(),
      scannedFiles: files.length,
      sessions: store.countSessions(),
      tasks: scanTasks,
      warnings: warningList,
      priceTableDate,
      ruleSources,
      grades: latestGrades(store),
      answers: answersFromStore(store, scanTasks),
      automated,
      limits: limitSummary,
      costCheck,
      hooks: hookSummary,
      rebuilds: rebuildSummary,
    });
    const written = writeReport(html, reportPath);
    return {
      scannedFiles: files.length,
      sessions: sessions.length,
      tasks: taskCount,
      dbPath,
      reportPath: written,
      warnings: warningList,
      unpricedModels: [...unpriced],
      survival,
      automated,
      limits: limitSummary,
      costCheck,
      hooks: hookSummary,
      rebuilds: rebuildSummary,
    };
  } finally {
    store.close();
  }
}

/**
 * Survival over every stored task, not only the ones whose logs still exist:
 * Claude Code deletes old transcripts, but the database keeps the tasks, so the
 * 30-day checkpoint can still be measured. Final results are kept, not redone.
 */
function runSurvivalPass(store: Store, now: Date, warnings: Set<string>): ScanResult['survival'] {
  const tracker = new SurvivalTracker({ now });
  let measured = 0;
  let kept = 0;
  let errors = 0;
  try {
    for (const t of store.loadTasks()) {
      if (t.truth && isFinalSurvival(t.truth.survival)) {
        kept++;
        continue;
      }
      const survival = tracker.measure(t.task, t.projectPath);
      if (survival.status === 'error') {
        errors++;
        warnings.add(`Survival not measured for ${t.task.id}: ${survival.error ?? 'unknown error'}`);
      }
      const truth: TaskTruth = t.truth
        ? { ...t.truth, survival }
        : { classification: classifyTask(t.task, { cwd: t.projectPath }), violations: null, survival };
      store.updateTruth(t.task.id, truth);
      measured++;
    }
  } finally {
    tracker.close();
  }
  return { measured, kept, errors, skipped: false };
}

/** Re-render the report from the database without re-reading logs. */
/** Grades of the most recently graded replay batch (P4), for the report. */
export function latestGrades(store: Store): { batchId: string; grades: ReturnType<Store['loadRunGrades']>; pairs: ReturnType<Store['loadJudgePairs']> } | null {
  const all = store.loadRunGrades();
  if (all.length === 0) return null;
  const last = [...all].sort((a, b) => (a.gradedAt < b.gradedAt ? -1 : a.gradedAt > b.gradedAt ? 1 : 0)).pop() as (typeof all)[number];
  return { batchId: last.batchId, grades: all.filter((g) => g.batchId === last.batchId), pairs: store.loadJudgePairs(last.batchId) };
}

export function renderFromDb(opts: { dbPath?: string; reportPath?: string; now?: () => Date } = {}): string {
  const home = benchstickHome();
  const store = new Store(opts.dbPath ?? join(home, 'benchstick.db'));
  try {
    const last = store.lastRun();
    const sources = store.getMeta(RULE_SOURCES_META_KEY);
    const scanTasks = store.loadTasks();
    const html = renderReport({
      version: packageVersion(),
      generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
      scannedFiles: last?.scannedFiles ?? 0,
      sessions: store.countSessions(),
      tasks: scanTasks,
      warnings: last?.warnings ?? [],
      priceTableDate: last?.priceTableDate ?? PRICE_TABLE_DATE,
      ruleSources: sources ? (JSON.parse(sources) as string[]) : [],
      grades: latestGrades(store),
      answers: answersFromStore(store, scanTasks),
      automated: readAutomated(store),
      limits: readLimits(store),
      costCheck: readCostCheck(store),
      hooks: readHooks(store),
      rebuilds: readRebuilds(store),
    });
    return writeReport(html, opts.reportPath ?? join(home, 'report.html'));
  } finally {
    store.close();
  }
}
