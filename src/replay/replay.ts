/**
 * Replay orchestrator: approved tasks x setups x N runs, under one budget.
 *
 * Order is interleaved (run 1 of every task x setup, then run 2, ...), so if
 * the budget runs out the setups still have equal coverage.
 *
 * For every run:
 *  1. Budget check (money: expected cost must fit; time: enough left).
 *  2. Fingerprint the user's real repository (read-only).
 *  3. Throwaway clone at the starting commit (sandbox.ts).
 *  4. Optional --setup-command (e.g. `npm ci`) inside the OS sandbox, with
 *     network, before the tool starts (not timed, not part of the result).
 *  5. Run the tool / neutral agent with the original request.
 *  6. Capture the patch (sandboxed git, config restored), delete the clone.
 *  7. Fingerprint the real repository again; ANY change aborts the batch.
 *  8. Charge the budget and store the run.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AgentRun } from '../agent/index.ts';
import type { ProviderAdapter } from '../adapters/providers/types.ts';
import type { PriceEntry } from '../pricing/prices.ts';
import { redactText } from '../privacy/redact.ts';
import { BudgetGuard } from './budget.ts';
import { ESTIMATE_HIGH, estimateRun } from './estimate.ts';
import type { Exec } from './exec.ts';
import { planIsolation, type IsolationTools } from './isolation.ts';
import { runCliTool, fetchHelp, type RunOutcome } from './runners/cli.ts';
import type { CliRunnerDef, CliRunnerId } from './runners/defs.ts';
import { runNeutral } from './runners/neutral.ts';
import { captureSandbox, createSandbox, destroySandbox, fingerprintRepo, markSetupDone, type Sandbox, type SandboxDeps } from './sandbox.ts';
import type { ReplayRun, ReplayTask, SetupSpec } from './types.ts';

export const DEFAULT_RUNS = 3;
export const DEFAULT_RUN_MINUTES = 30;
export const DEFAULT_RUN_MAX_USD = 5;

export interface ReplayOptions {
  tasks: readonly ReplayTask[];
  setups: readonly SetupSpec[];
  runs: number;
  budgetUsd: number;
  timeBudgetMs: number;
  perRunTimeMs: number;
  perRunMaxUsd: number;
  priceTable: readonly PriceEntry[];
  exec: Exec;
  isolation: IsolationTools;
  allowWeak: boolean;
  allowUnpriced: boolean;
  copyUserConfig: boolean;
  env: Readonly<Record<string, string | undefined>>;
  realHome: string;
  /** Raw patches go to <patchRoot>/<batchId>/. */
  patchRoot: string;
  runnerDefs: Record<CliRunnerId, CliRunnerDef>;
  /** Provider adapter for neutral-agent setups. */
  adapterFor: (setup: SetupSpec) => ProviderAdapter;
  keyEnvNames: string[];
  setupCommand?: string;
  /** Keep the clones (for debugging); default false. */
  keepSandboxes?: boolean;
  sandboxBaseDir?: string;
  batchId?: string;
  now?: () => number;
  minRunMs?: number;
  saveRun: (r: ReplayRun) => void;
  saveAgentRun?: (r: AgentRun) => void;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface ReplaySummary {
  batchId: string;
  runs: ReplayRun[];
  planned: number;
  stopped: { reason: 'money' | 'time' | 'real-repo-changed' | 'aborted'; message: string } | null;
  spentUsd: number;
  unknownCostRuns: number;
}

export class ReplayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayConfigError';
  }
}

interface Cell {
  task: ReplayTask;
  setup: SetupSpec;
  runIndex: number;
}

/** Interleaved schedule: run 1 of every (task, setup), then run 2, ... */
export function schedule(tasks: readonly ReplayTask[], setups: readonly SetupSpec[], runs: number): Cell[] {
  const out: Cell[] = [];
  for (let i = 1; i <= runs; i++) for (const task of tasks) for (const setup of setups) out.push({ task, setup, runIndex: i });
  return out;
}

/** Checks that need no I/O; throws ReplayConfigError before anything starts. */
export function validateReplay(o: Pick<ReplayOptions, 'tasks' | 'setups' | 'runs' | 'priceTable' | 'allowUnpriced'>): void {
  if (o.tasks.length === 0) throw new ReplayConfigError('No approved tasks. Run `benchstick harvest`, then approve tasks with `benchstick harvest --approve <id>`.');
  for (const t of o.tasks) {
    if (!t.replayable || !t.repoRoot || !t.baseSha) throw new ReplayConfigError(`Task ${t.id} is not replayable (${t.issues.filter((i) => i.severity === 'blocker').map((i) => i.code).join(', ') || 'missing data'})`);
  }
  if (!Number.isInteger(o.runs) || o.runs < 1 || o.runs > 20) throw new ReplayConfigError('--runs must be a whole number from 1 to 20');
  const unpriced = o.setups.filter((s) => !s.local && estimateRun(o.tasks[0] as ReplayTask, s, o.priceTable).usd === null);
  if (unpriced.length > 0 && !o.allowUnpriced) {
    throw new ReplayConfigError(
      `No price for ${unpriced.map((s) => s.id).join(', ')}, so the money budget cannot be enforced for them. Add prices to ~/.benchstick/prices.json or pass --allow-unpriced (their cost is then unknown and NOT capped).`,
    );
  }
}

function baseRun(batchId: string, cell: Cell, startedAt: string): ReplayRun {
  return {
    id: randomUUID(),
    batchId,
    taskId: cell.task.id,
    setup: cell.setup,
    runIndex: cell.runIndex,
    startedAt,
    endedAt: startedAt,
    durationMs: 0,
    status: 'failed',
    exitCode: null,
    costUsd: null,
    costSource: 'unknown',
    usage: null,
    turns: null,
    reportedModels: [],
    patch: null,
    committed: false,
    blockedHosts: [],
    isolation: 'none',
    userConfig: false,
    outputTail: '',
    agentRunId: null,
    warnings: [],
    error: null,
  };
}

export async function runReplay(o: ReplayOptions): Promise<ReplaySummary> {
  validateReplay(o);
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const batchId = o.batchId ?? `${new Date(now()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const guard = new BudgetGuard({ maxUsd: o.budgetUsd, maxMs: o.timeBudgetMs, now, ...(o.minRunMs !== undefined && { minRunMs: o.minRunMs }) });
  const cells = schedule(o.tasks, o.setups, o.runs);
  const deps: SandboxDeps = { exec: o.exec, env: o.env, ...(o.sandboxBaseDir && { baseDir: o.sandboxBaseDir }) };
  const runs: ReplayRun[] = [];
  const help = new Map<CliRunnerId, string>();
  let stopped: ReplaySummary['stopped'] = null;

  for (const cell of cells) {
    if (o.signal?.aborted) {
      stopped = { reason: 'aborted', message: 'stopped by the user' };
      break;
    }
    const { task, setup } = cell;
    const est = estimateRun(task, setup, o.priceTable).usd;
    const expected = setup.local ? 0 : (est ?? 0);
    const decision = guard.canStart(expected);
    if (!decision.ok) {
      stopped = { reason: decision.reason, message: decision.message };
      log(`Stopping: ${decision.message}.`);
      break;
    }
    const label = `${task.id} x ${setup.id} (run ${cell.runIndex}/${o.runs})`;
    log(`Starting ${label}`);
    const started = now();
    const run = baseRun(batchId, cell, new Date(started).toISOString());
    let sb: Sandbox | null = null;
    let outcome: RunOutcome | null = null;
    let agentRun: AgentRun | null = null;
    let realChanged = false;
    try {
      sb = await createSandbox(task.repoRoot as string, task.baseSha as string, deps);
      const before = await fingerprintRepo(task.repoRoot as string, deps, sb.home);

      if (o.setupCommand) {
        const hide = o.realHome && o.realHome !== '/' ? [o.realHome] : [];
        const plan = planIsolation(o.isolation, { writable: [sb.work, sb.home, sb.tmp], hide, expose: [], network: 'open', cwd: sb.work }, { allowWeak: o.allowWeak });
        const w = plan.wrap('bash', ['-c', o.setupCommand]);
        const r = await o.exec(w.file, w.args, {
          cwd: sb.work,
          env: { PATH: o.env['PATH'] ?? '/usr/bin:/bin', HOME: sb.home, TMPDIR: sb.tmp, LANG: 'C.UTF-8', CI: '1' },
          timeoutMs: guard.runTimeMs(o.perRunTimeMs),
        });
        if (r.exitCode !== 0) throw new Error(`setup command failed (exit ${r.exitCode ?? r.signal}): ${redactText(r.stderr.slice(-500))}`);
        const noNet = planIsolation(o.isolation, { writable: [sb.work, sb.home, sb.tmp], hide, expose: [], network: 'none', cwd: sb.work }, { allowWeak: o.allowWeak });
        await markSetupDone(sb, deps, noNet.wrap);
      }

      const timeMs = guard.runTimeMs(o.perRunTimeMs);
      const costCap = guard.runCostCap(o.perRunMaxUsd);
      if (setup.runner === 'agent') {
        const res = await runNeutral({
          adapter: o.adapterFor(setup),
          setup,
          sandbox: sb,
          prompt: task.request,
          timeMs,
          costCapUsd: costCap,
          priceTable: o.priceTable,
          isolation: o.isolation,
          allowWeak: o.allowWeak,
          allowUnpriced: o.allowUnpriced,
          env: o.env,
          realHome: o.realHome,
          keyEnvNames: o.keyEnvNames,
          runId: randomUUID(),
          ...(o.signal && { signal: o.signal }),
        });
        outcome = res.outcome;
        agentRun = res.agentRun;
      } else {
        const def = o.runnerDefs[setup.runner];
        if (!help.has(setup.runner)) help.set(setup.runner, (await fetchHelp(def, o.exec, o.env, sb.home)).text);
        outcome = await runCliTool({
          def,
          setup,
          sandbox: sb,
          prompt: task.request,
          timeMs,
          costCapUsd: costCap,
          priceTable: o.priceTable,
          exec: o.exec,
          isolation: o.isolation,
          allowWeak: o.allowWeak,
          env: o.env,
          realHome: o.realHome,
          copyUserConfig: o.copyUserConfig,
          helpText: help.get(setup.runner) ?? '',
          ...(o.signal && { signal: o.signal }),
        });
      }

      if (outcome.captureWrap || outcome.status !== 'sandbox_error') {
        const cap = await captureSandbox(sb, deps, {
          ...(outcome.captureWrap && { wrap: outcome.captureWrap }),
          patchDir: join(o.patchRoot, batchId),
          patchName: `${run.id}.patch`,
        });
        run.patch = cap.patch;
        run.committed = cap.committed;
      }
      const after = await fingerprintRepo(task.repoRoot as string, deps, sb.home);
      realChanged = after !== before;
    } catch (err) {
      run.status = 'sandbox_error';
      run.error = redactText((err as Error).message).slice(0, 1000);
    } finally {
      if (sb && !o.keepSandboxes) {
        try {
          destroySandbox(sb);
        } catch (err) {
          run.warnings.push(`could not delete the clone: ${(err as Error).message}`);
        }
      }
    }
    if (outcome) {
      run.status = run.status === 'sandbox_error' && run.error ? 'sandbox_error' : outcome.status;
      run.exitCode = outcome.exitCode;
      run.costUsd = outcome.costUsd;
      run.costSource = outcome.costSource;
      run.usage = outcome.usage;
      run.turns = outcome.turns;
      run.reportedModels = outcome.reportedModels;
      run.blockedHosts = outcome.blockedHosts;
      run.isolation = outcome.isolation;
      run.userConfig = outcome.userConfig;
      run.outputTail = outcome.outputTail;
      run.agentRunId = outcome.agentRunId;
      run.warnings.push(...outcome.warnings);
      run.error = run.error ?? outcome.error;
    }
    const ended = now();
    run.endedAt = new Date(ended).toISOString();
    run.durationMs = Math.max(0, ended - started);
    guard.record(run.costUsd, setup.local ? 0 : (est ?? 0) * ESTIMATE_HIGH);
    if (agentRun && o.saveAgentRun) o.saveAgentRun(agentRun);
    o.saveRun(run);
    runs.push(run);
    log(
      `  ${run.status}` +
        (run.costUsd !== null ? `, $${run.costUsd.toFixed(4)} (${run.costSource})` : ', cost unknown') +
        (run.patch ? `, ${run.patch.files.length} file(s) changed` : '') +
        (run.error ? `: ${run.error}` : '') +
        ` | spent $${guard.spentUsd().toFixed(2)} of $${o.budgetUsd.toFixed(2)}`,
    );
    if (realChanged) {
      stopped = {
        reason: 'real-repo-changed',
        message: `Your repository ${task.repoRoot} changed during run ${run.id} (HEAD, refs or working tree). Replay never writes there, so either you edited it meanwhile or something escaped the sandbox. Stopped; check \`git status\` there.`,
      };
      run.warnings.push(stopped.message);
      o.saveRun(run);
      log(`!!! ${stopped.message}`);
      break;
    }
  }

  return { batchId, runs, planned: cells.length, stopped, spentUsd: guard.spentUsd(), unknownCostRuns: guard.unknownCostRuns() };
}
