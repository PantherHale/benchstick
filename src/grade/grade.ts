/**
 * Grade a replay batch: every run of every task, on all six layers, then
 * the judge panel over pairs of setups. One grading clone per task.
 *
 * Order per task:
 *   1. From .git (pure reads): files your accepted change touched, KEPT test
 *      files (committed with the accepted result), FUTURE test files (added
 *      later on trunk, related to the task's files).
 *   2. Clone at the starting commit, run --setup-command (network), detect
 *      your project's checks (+ ~/.benchstick/checks.json).
 *   3. Starting code: run the checks; run kept/future test files (do they
 *      already pass before the change?).
 *   4. Your accepted code: run the checks; run kept/future test files (only
 *      files that pass here are counted: calibration); read the public API it
 *      added; screenshots twice (noise) for UI tasks.
 *   5. Each run: starting code + the run's patch; the checks; the calibrated
 *      kept and future test files; the API lookup; screenshots; rule checks.
 *   6. Efficiency across the task's runs; judge panel over pairs; win rates.
 *
 * Everything that executes code runs in the OS sandbox with no network (see
 * workspace.ts). Your real repository is fingerprinted before and after; any
 * change stops grading.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ReplayRun, ReplayTask } from '../replay/types.ts';
import type { RuleConfig } from '../signals/instructions.ts';
import type { GitRepo } from '../survival/git.ts';
import { changedApi, matchApi, supportedForApi } from './api-shape.ts';
import { applySettings, type ChecksFile } from './config.ts';
import { DEFAULT_KEEP_IGNORED, detectChecks, isTestFile, testFileCommandFor, type FileReader } from './detect.ts';
import { gradeEfficiency } from './efficiency.ts';
import { diffTrees, futureTests, keptTests, type HistoryTestFile } from './history.ts';
import { judgeTask, winRates, type JudgeableRun, type PanelOptions, type PanelState } from './judge/panel.ts';
import { parsePatch } from './patch.ts';
import { agentCommandsOf, gradeRules } from './rules.ts';
import type {
  AcceptanceGrade,
  CheckComparison,
  CheckResult,
  CheckStatus,
  ExecGrade,
  JudgePair,
  ProjectChecks,
  RunGrade,
  TestFileOutcome,
  TestOverlay,
  VisualGrade,
  VisualSizeResult,
} from './types.ts';
import { captureArgs, captureScript, SCREEN_SIZES, shotName } from './visual/capture.ts';
import { layoutSimilarity, pixelDiff } from './visual/diff.ts';
import { decodePng } from './visual/png.ts';
import { GradingWorkspace, type WorkspaceDeps } from './workspace.ts';
import type { Rubric } from '../rubric/learn.ts';
import { judgeItems } from '../rubric/learn.ts';

/** Run statuses that produced something to grade. */
export const GRADABLE: ReadonlySet<string> = new Set(['completed', 'failed', 'timeout', 'cost_limit']);
/** Visual noise above this (share of pixels) makes the visual layer unreliable for the task. */
export const VISUAL_NOISE_LIMIT = 0.02;

export interface JudgeSetup {
  panel: Omit<PanelOptions, 'rubric' | 'rubricVersion'>;
  rubricFor: (project: string | null) => Rubric | null;
}

export interface GradeOptions {
  batchId: string;
  runs: readonly ReplayRun[];
  tasks: ReadonlyMap<string, ReplayTask>;
  checksFile: ChecksFile;
  setupCommand?: string;
  workspace: WorkspaceDeps;
  checkTimeoutMs: number;
  setupTimeoutMs: number;
  ruleConfigFor: (project: string | null) => RuleConfig;
  agentRecordFor: (agentRunId: string) => unknown;
  readPatch: (path: string) => string | null;
  openRepo: (root: string) => GitRepo | null;
  futureWindowDays?: number;
  visual: { enabled: boolean; browser: string | null; outDir: string };
  judge: JudgeSetup | null;
  log?: (line: string) => void;
  now?: () => Date;
  saveGrade: (g: RunGrade) => void;
  savePair: (p: JudgePair) => void;
}

export interface GradeSummary {
  batchId: string;
  tasks: number;
  graded: RunGrade[];
  pairs: JudgePair[];
  judgeSpentUsd: number;
  judgeCalls: number;
  stopped: string | null;
  notes: string[];
}

interface HistoryInfo {
  acceptedFiles: string[];
  kept: HistoryTestFile[];
  future: HistoryTestFile[];
  notes: string[];
}

function historyFor(task: ReplayTask, repo: GitRepo | null, pattern: string, windowDays: number | undefined): HistoryInfo {
  const info: HistoryInfo = { acceptedFiles: [], kept: [], future: [], notes: [] };
  if (!repo || !task.baseSha || !task.acceptedSha) {
    info.notes.push('repository history not readable: kept/future tests and API shape skipped');
    return info;
  }
  try {
    const base = repo.readCommit(task.baseSha);
    const acc = repo.readCommit(task.acceptedSha);
    info.acceptedFiles = diffTrees(repo, base.tree, acc.tree).map((c) => c.path);
    info.kept = keptTests({ repo, baseSha: task.baseSha, acceptedSha: task.acceptedSha, taskFiles: task.files, interveningCommits: task.interveningCommits, testFilePattern: pattern });
    const trunk = repo.trunkRef();
    if (trunk) {
      const f = futureTests({ repo, trunkSha: trunk.sha, acceptedSha: task.acceptedSha, taskFiles: task.files, testFilePattern: pattern, ...(windowDays !== undefined && { windowDays }) });
      info.future = f.files;
      if (f.note) info.notes.push(`future tests: ${f.note}`);
    } else info.notes.push('future tests: no trunk branch');
  } catch (err) {
    info.notes.push(`history: ${(err as Error).message}`);
  }
  return info;
}

function dirReader(root: string): FileReader {
  return {
    read(p) {
      try {
        const f = join(root, p);
        return statSync(f).isFile() ? readFileSync(f, 'utf8') : null;
      } catch {
        return null;
      }
    },
    exists(p) {
      return existsSync(join(root, p));
    },
  };
}

async function runChecks(ws: GradingWorkspace, checks: ProjectChecks, timeoutMs: number): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const c of checks.checks) out.push(await ws.runCheck(c, timeoutMs));
  return out;
}

async function runTestFiles(ws: GradingWorkspace, template: string, files: readonly string[], timeoutMs: number): Promise<Map<string, CheckStatus>> {
  const m = new Map<string, CheckStatus>();
  for (const f of files) {
    const r = await ws.runCheck({ name: f, kind: 'test', command: testFileCommandFor(template, f) }, timeoutMs);
    m.set(f, r.status);
  }
  return m;
}

interface Calibrated {
  files: HistoryTestFile[];
  accepted: Map<string, CheckStatus>;
  base: Map<string, CheckStatus>;
}

function overlayResult(c: Calibrated, run: Map<string, CheckStatus> | null, note: string | null): TestOverlay {
  const files: TestFileOutcome[] = c.files.map((f) => {
    const acc = c.accepted.get(f.path) ?? 'skipped';
    return { path: f.path, accepted: acc, base: c.base.get(f.path) ?? null, run: acc === 'pass' ? (run?.get(f.path) ?? null) : null, fromCommit: f.commit, reason: f.reason };
  });
  const cal = files.filter((f) => f.accepted === 'pass');
  const passed = cal.filter((f) => f.run === 'pass').length;
  return {
    files,
    calibrated: cal.length,
    discriminating: cal.filter((f) => f.base !== null && f.base !== 'pass').length,
    passed,
    score: cal.length && run ? passed / cal.length : null,
    note: note ?? (c.files.length > 0 && cal.length === 0 ? 'none of these test files pass on your accepted code, so none can be counted' : null),
  };
}

async function capture(ws: GradingWorkspace, browser: string, visual: NonNullable<ProjectChecks['visual']>, label: string, outDir: string): Promise<{ dir: string; error: string | null }> {
  const inside = join(ws.scratch, `shots-${label}`);
  mkdirSync(join(inside, 'profile'), { recursive: true });
  const port = 20000 + Math.floor(Math.random() * 30000);
  const start = visual.start.replace(/\{port\}/g, String(port));
  const r = await ws.run(captureScript(start), (visual.readySeconds + 30 + SCREEN_SIZES.length * visual.paths.length * 30) * 1000, 'none', captureArgs(inside, port, browser, visual.readySeconds, visual.settleMs, visual.paths));
  const dest = join(outDir, label);
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  try {
    for (const n of readdirSync(inside)) if (n.endsWith('.png')) copyFileSync(join(inside, n), join(dest, n));
  } catch {
    // nothing captured
  }
  const err = r.exitCode === 0 ? null : (r.stderr.trim().slice(-400) || `exit ${r.exitCode ?? r.signal}`);
  return { dir: dest, error: err };
}

function compareShots(accDir: string, runDir: string, paths: readonly string[]): VisualSizeResult[] {
  const out: VisualSizeResult[] = [];
  for (const p of paths) {
    for (const s of SCREEN_SIZES) {
      const name = shotName(s, p);
      const res: VisualSizeResult = { size: s.name, width: s.width, height: s.height, path: p, pixelDiff: null, layoutSimilarity: null, error: null };
      try {
        const a = decodePng(readFileSync(join(accDir, name)));
        const b = decodePng(readFileSync(join(runDir, name)));
        res.pixelDiff = pixelDiff(a, b);
        res.layoutSimilarity = layoutSimilarity(a, b);
      } catch (err) {
        res.error = existsSync(join(runDir, name)) ? (err as Error).message : 'no screenshot';
      }
      out.push(res);
    }
  }
  return out;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export async function gradeBatch(o: GradeOptions): Promise<GradeSummary> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  const byTask = new Map<string, ReplayRun[]>();
  for (const r of o.runs) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  const summary: GradeSummary = { batchId: o.batchId, tasks: byTask.size, graded: [], pairs: [], judgeSpentUsd: 0, judgeCalls: 0, stopped: null, notes: [] };
  const judgeState: PanelState = { spentUsd: 0, calls: 0, stoppedForBudget: false };

  for (const [taskId, runs] of byTask) {
    const task = o.tasks.get(taskId);
    if (!task) {
      summary.notes.push(`task ${taskId}: not in the database any more; its runs were not graded`);
      continue;
    }
    log(`Grading ${taskId} (${runs.length} run(s))`);
    const taskNotes: string[] = [];
    const patches = new Map<string, string | null>();
    for (const r of runs) patches.set(r.id, r.patch?.path ? o.readPatch(r.patch.path) : '');

    let ws: GradingWorkspace | null = null;
    const grades: RunGrade[] = [];
    const eff = gradeEfficiency(runs.filter((r) => GRADABLE.has(r.status)), task.originalCostUsd);
    try {
      let checks: ProjectChecks | null = null;
      try {
        const settings = o.checksFile.projects[task.repoRoot ?? ''] ?? {};
        ws = await GradingWorkspace.open(
          task,
          { setupCommand: o.setupCommand ?? settings.setupCommand ?? o.checksFile.default.setupCommand ?? null, keepIgnored: settings.keepIgnored ?? o.checksFile.default.keepIgnored ?? DEFAULT_KEEP_IGNORED, setupTimeoutMs: o.setupTimeoutMs },
          o.workspace,
        );
        checks = applySettings(detectChecks(dirReader(ws.sb.work)), o.checksFile, task.repoRoot as string, o.setupCommand);
        taskNotes.push(...checks.notes);
      } catch (err) {
        taskNotes.push(`could not prepare the grading clone: ${(err as Error).message}`);
      }
      const hist = historyFor(task, task.repoRoot ? o.openRepo(task.repoRoot) : null, checks?.testFilePattern ?? '.^', o.futureWindowDays);
      taskNotes.push(...hist.notes);
      const tfc = checks?.testFileCommand ?? null;
      const isUi = task.taskType === 'ui' || checks?.visual?.source === 'user';
      const visualOn = o.visual.enabled && !!checks?.visual && !!o.visual.browser && isUi;
      const visualDir = join(o.visual.outDir, o.batchId, taskId.replace(/[^A-Za-z0-9._-]/g, '_'));

      // --- starting code and accepted code ---------------------------------
      let baseChecks: CheckResult[] = [];
      let accChecks: CheckResult[] = [];
      const kept: Calibrated = { files: hist.kept, accepted: new Map(), base: new Map() };
      const future: Calibrated = { files: hist.future, accepted: new Map(), base: new Map() };
      let apiTargets: ReturnType<typeof changedApi> = [];
      let accShots: { dir: string; error: string | null } | null = null;
      let noise: number | null = null;
      const apiFiles = hist.acceptedFiles.filter((f) => supportedForApi(f) && !isTestFile(f, checks?.testFilePattern));
      if (ws && checks) {
        await ws.reset('base');
        baseChecks = await runChecks(ws, checks, o.checkTimeoutMs);
        const baseApi = new Map<string, string>();
        for (const f of apiFiles) {
          const t = ws.readFile(f);
          if (t !== null) baseApi.set(f, t);
        }
        if (tfc) {
          ws.writeFiles(hist.kept);
          kept.base = await runTestFiles(ws, tfc, hist.kept.map((f) => f.path), o.checkTimeoutMs);
          await ws.reset('base');
          ws.writeFiles(hist.future);
          future.base = await runTestFiles(ws, tfc, hist.future.map((f) => f.path), o.checkTimeoutMs);
        }
        if (task.acceptedSha) {
          await ws.reset('accepted');
          accChecks = await runChecks(ws, checks, o.checkTimeoutMs);
          const accApi = new Map<string, string>();
          for (const f of apiFiles) {
            const t = ws.readFile(f);
            if (t !== null) accApi.set(f, t);
          }
          apiTargets = changedApi(baseApi, accApi);
          if (tfc) {
            kept.accepted = await runTestFiles(ws, tfc, hist.kept.map((f) => f.path), o.checkTimeoutMs);
          }
          if (visualOn && checks.visual && o.visual.browser) {
            accShots = await capture(ws, o.visual.browser, checks.visual, 'accepted', visualDir);
            const again = await capture(ws, o.visual.browser, checks.visual, 'accepted-again', visualDir);
            const n = compareShots(accShots.dir, again.dir, checks.visual.paths).map((x) => x.pixelDiff).filter((x): x is number => x !== null);
            noise = n.length ? Math.max(...n) : null;
          }
          if (tfc && hist.future.length) {
            ws.writeFiles(hist.future);
            future.accepted = await runTestFiles(ws, tfc, hist.future.map((f) => f.path), o.checkTimeoutMs);
          }
        }
      }

      // --- each run --------------------------------------------------------
      for (const run of runs) {
        const patchText = patches.get(run.id) ?? null;
        const g: RunGrade = {
          runId: run.id,
          batchId: o.batchId,
          taskId,
          setup: run.setup.id,
          company: run.setup.company,
          level: run.setup.level,
          runIndex: run.runIndex,
          gradedAt: now().toISOString(),
          runStatus: run.status,
          applied: false,
          exec: null,
          acceptance: null,
          visual: null,
          rules: { hits: [], violations: 0, coverage: [] },
          efficiency: eff.get(run.id) ?? { costUsd: run.costUsd, costSource: run.costSource, durationMs: run.durationMs, turns: run.turns, costRatio: null, timeRatio: null, vsOriginalCost: null },
          judgeWinRate: null,
          notes: [],
        };
        grades.push(g);
        if (!GRADABLE.has(run.status)) {
          g.notes.push(`run did not produce a result (${run.status})`);
          continue;
        }
        if (patchText === null) {
          g.notes.push('the run\'s patch file could not be read');
          continue;
        }
        const pf = parsePatch(patchText);
        g.rules = gradeRules({
          run,
          patch: pf,
          request: task.request,
          config: o.ruleConfigFor(task.projectPath),
          acceptedFiles: hist.acceptedFiles,
          agentCommands: run.agentRunId ? agentCommandsOf(o.agentRecordFor(run.agentRunId)) : null,
          ...(checks && { testFilePattern: checks.testFilePattern }),
        });
        if (!ws || !checks) continue;
        const why = await ws.applyPatch(patchText);
        if (why) {
          g.notes.push(`patch did not apply to the grading clone: ${why}`);
          continue;
        }
        g.applied = true;
        log(`  ${run.setup.id} run ${run.runIndex}: checks`);
        const runChecksRes = await runChecks(ws, checks, o.checkTimeoutMs);
        const comps: CheckComparison[] = runChecksRes.map((c, i) => {
          const b = baseChecks[i]?.status ?? null;
          const a = accChecks[i]?.status ?? null;
          const reference = task.acceptedSha ? a : b;
          return { ...c, base: b, accepted: a, counted: reference === 'pass' && c.status !== 'error' };
        });
        const counted = comps.filter((c) => c.counted);
        const exec: ExecGrade = {
          checks: comps,
          score: counted.length ? counted.filter((c) => c.status === 'pass').length / counted.length : null,
          futureTests: null,
          note: checks.checks.length === 0 ? 'no checks found for this project' : counted.length === 0 ? 'no check passes on your accepted code (missing --setup-command?), so none can be counted' : null,
        };
        // API shape on the run's result (accepted-changed files + files the run changed).
        const runApi = new Map<string, string>();
        for (const f of new Set([...apiFiles, ...pf.map((p) => p.path).filter((p) => supportedForApi(p) && !isTestFile(p, checks.testFilePattern))])) {
          const t = ws.readFile(f);
          if (t !== null) runApi.set(f, t);
        }
        const api = apiTargets.length ? matchApi(apiTargets, runApi) : null;
        // Kept tests, then future tests (each on a fresh copy of the run's result).
        let keptRes: TestOverlay | null = null;
        if (hist.kept.length) {
          if (!tfc) keptRes = overlayResult(kept, null, 'no command to run one test file (set testFileCommand in checks.json)');
          else {
            const cal = hist.kept.filter((f) => kept.accepted.get(f.path) === 'pass');
            ws.writeFiles(cal);
            keptRes = overlayResult(kept, await runTestFiles(ws, tfc, cal.map((f) => f.path), o.checkTimeoutMs), null);
          }
        }
        if (hist.future.length) {
          if (!tfc) exec.futureTests = overlayResult(future, null, 'no command to run one test file (set testFileCommand in checks.json)');
          else {
            const cal = hist.future.filter((f) => future.accepted.get(f.path) === 'pass');
            if (cal.length) {
              await ws.applyPatch(patchText);
              ws.writeFiles(cal);
            }
            exec.futureTests = overlayResult(future, cal.length ? await runTestFiles(ws, tfc, cal.map((f) => f.path), o.checkTimeoutMs) : new Map(), null);
          }
        }
        g.exec = exec;
        const accSet = new Set(hist.acceptedFiles);
        const parts = [keptRes?.score ?? null, api?.score ?? null].filter((x): x is number => x !== null);
        const acceptance: AcceptanceGrade = {
          keptTests: keptRes,
          api: api ? { targets: apiTargets.length, score: api.score, matches: api.matches } : null,
          fileOverlap: { accepted: accSet.size, run: pf.length, both: pf.filter((p) => accSet.has(p.path)).length },
          score: mean(parts),
          note: parts.length === 0 ? (hist.kept.length === 0 && apiTargets.length === 0 ? 'your accepted change has no test files and no public API change to compare' : 'nothing comparable could be measured') : null,
        };
        g.acceptance = acceptance;
        if (visualOn && checks.visual && o.visual.browser && accShots) {
          await ws.applyPatch(patchText);
          const shots = await capture(ws, o.visual.browser, checks.visual, run.id, visualDir);
          const sizes = compareShots(accShots.dir, shots.dir, checks.visual.paths);
          const diffs = sizes.map((s) => s.pixelDiff).filter((x): x is number => x !== null);
          const reliable = noise !== null && noise <= VISUAL_NOISE_LIMIT;
          const vg: VisualGrade = {
            sizes,
            noise,
            reliable,
            score: diffs.length ? 1 - (mean(diffs) as number) : null,
            note: accShots.error ? `your accepted code: ${accShots.error}` : shots.error ? shots.error : !reliable ? `your accepted code's screenshots differ from each other by ${noise === null ? '?' : (noise * 100).toFixed(1)}% (dynamic content), so pixel differences are not reliable` : null,
          };
          g.visual = vg;
        } else if (isUi) {
          g.notes.push(!o.visual.enabled ? 'visual check switched off' : !o.visual.browser ? 'visual check skipped: no Chrome/Chromium/Edge found (set BENCHSTICK_BROWSER)' : !checks.visual ? 'visual check skipped: no way to start the app (add "visual" in checks.json)' : 'visual check skipped');
        }
      }
      if (ws && !(await ws.realRepoUnchanged())) {
        summary.stopped = `Your repository ${task.repoRoot} changed while ${taskId} was graded. Grading only reads it, so either you edited it meanwhile or something escaped the sandbox. Stopped; check \`git status\` there.`;
      }
    } finally {
      ws?.close();
    }
    for (const g of grades) g.notes.unshift(...taskNotes.filter((n) => !g.notes.includes(n)));

    // --- judges ------------------------------------------------------------
    if (o.judge && !summary.stopped) {
      const rubric = o.judge.rubricFor(task.projectPath);
      const judgeable: JudgeableRun[] = runs.filter((r) => GRADABLE.has(r.status)).map((r) => ({ run: r, patch: patches.get(r.id) ?? null }));
      const pairs = await judgeTask(
        { id: taskId, request: task.request, batchId: o.batchId },
        judgeable,
        { ...o.judge.panel, rubric: judgeItems(rubric), rubricVersion: rubric?.version ?? null, log },
        judgeState,
      );
      const wr = winRates(pairs);
      for (const g of grades) g.judgeWinRate = wr.get(g.runId) ?? null;
      for (const p of pairs) o.savePair(p);
      summary.pairs.push(...pairs);
    }
    for (const g of grades) o.saveGrade(g);
    summary.graded.push(...grades);
    if (summary.stopped) break;
  }
  summary.judgeSpentUsd = judgeState.spentUsd;
  summary.judgeCalls = judgeState.calls;
  if (judgeState.stoppedForBudget) summary.notes.push('the judge budget ran out: some pairs were not judged (raise --judge-budget)');
  return summary;
}
