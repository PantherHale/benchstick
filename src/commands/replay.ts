/**
 * `benchstick run` (alias `replay`): Mode B. Replays approved tasks with every
 * chosen setup, N runs each, under a hard money + time budget.
 * `benchstick runners`: which coding tools are installed, their version, and
 * which of Benchstick's flags their --help does not mention.
 *
 * `--dry-run` switches the offline guard on FIRST: it only reads the database
 * and prints the estimate per setup, per company and in total. No clone, no
 * subprocess, no network.
 *
 * Safety rails of a real run (details in src/replay/*):
 *  - the user's repository is only read: every run works in a separate
 *    throwaway clone, with no remote, push/commit refused, deleted afterwards;
 *    the real repository is fingerprinted before and after each run;
 *  - an OS sandbox (bubblewrap on Linux, sandbox-exec on macOS) confines
 *    writes to the clone and hides the home folder; without one the run is
 *    refused unless --allow-weak-sandbox;
 *  - network: none for the neutral agent's commands; CLI tools only through
 *    an allowlist proxy to their model API;
 *  - only the tool's own API key is passed; the run gets an isolated HOME.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createAdapter } from '../adapters/providers/index.ts';
import { findProvider, loadProviders, benchstickDir } from '../adapters/providers/registry.ts';
import type { ProviderAdapter } from '../adapters/providers/types.ts';
import { createFetchTransport, type HttpTransport } from '../net/http.ts';
import { loadPriceOverrides, mergePriceTables } from '../pricing/overrides.ts';
import { BUILTIN_PRICES } from '../pricing/prices.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { estimateReplay, formatEstimate } from '../replay/estimate.ts';
import { execFile, type Exec } from '../replay/exec.ts';
import { detectIsolation, planIsolation, type IsolationTools } from '../replay/isolation.ts';
import { DEFAULT_RUN_MAX_USD, DEFAULT_RUN_MINUTES, DEFAULT_RUNS, runReplay, validateReplay } from '../replay/replay.ts';
import { fetchHelp } from '../replay/runners/cli.ts';
import { BUILTIN_RUNNERS, loadRunnerOverrides, runnerDef, unknownFlags, type CliRunnerId } from '../replay/runners/defs.ts';
import { parseSetups } from '../replay/setups.ts';
import { loadVariants } from '../replay/variants.ts';
import { Store } from '../store/db.ts';

export interface ReplayIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  exec?: Exec;
  transport?: () => HttpTransport;
  isolation?: IsolationTools;
  home?: string;
  /** Benchstick folder (default BENCHSTICK_HOME or ~/.benchstick). */
  ydir?: string;
  now?: () => number;
  sandboxBaseDir?: string;
  minRunMs?: number;
  /** Tests: do not switch the process-wide offline guard on for --dry-run. */
  skipOfflineGuard?: boolean;
}

const USAGE = `benchstick run --setups SPEC[,SPEC...] --budget USD [options]     (alias: benchstick replay)
benchstick runners                                                 installed tools and flag check

Setups:  claude-code:<model>   codex:<model>   gemini-cli:<model>   agent:<provider>:<model>
Options:
  --budget USD           hard money cap for the whole batch (required unless --dry-run)
  --time-budget MIN      hard time cap for the whole batch (default 120)
  --runs N               runs per setup per task (default ${DEFAULT_RUNS})
  --run-minutes MIN      time limit per run (default ${DEFAULT_RUN_MINUTES})
  --run-max-usd USD      cost cap per run, where the runner can enforce one (default ${DEFAULT_RUN_MAX_USD})
  --tasks ID[,ID...]     only these approved tasks (default: all approved)
  --dry-run              estimate cost per setup, per company and in total; runs nothing (offline)
  --setup-command CMD    run in each fresh clone before the tool starts (e.g. "npm ci"); has network
  --no-user-config       do not copy your tool settings/instructions/skills into the run
  --allow-weak-sandbox   run even without bubblewrap / sandbox-exec (files NOT confined)
  --allow-unpriced       run models with no price (their cost is unknown and NOT capped)
  --keep-sandboxes       keep the throwaway clones (debugging)
  --db FILE  --prices FILE  --providers-file FILE  --runners-file FILE  --variants-file FILE  --json
  Add-on variants: --setups claude-code:<model>,claude-code:<model>+<variant> (variants in ~/.benchstick/variants.json)
`;

const defaultIo = (): ReplayIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), env: process.env });

function num(name: string, v: string | undefined, dflt: number | undefined, opts: { min?: number; integer?: boolean } = {}): number | undefined {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < (opts.min ?? 0) || (opts.integer && !Number.isInteger(n))) throw new Error(`--${name} must be a ${opts.integer ? 'whole ' : ''}number >= ${opts.min ?? 0} (got ${JSON.stringify(v)})`);
  return n;
}

export async function runRunnersCommand(argv: string[], io: ReplayIo = defaultIo()): Promise<number> {
  const { values } = parseArgs({ args: argv, allowPositionals: true, options: { 'runners-file': { type: 'string' }, json: { type: 'boolean' } } });
  const ydir = io.ydir ?? benchstickDir();
  const overrides = loadRunnerOverrides(values['runners-file'] ?? join(ydir, 'runners.json'));
  const exec = io.exec ?? execFile;
  const home = io.home ?? homedir();
  const rows = [];
  for (const id of Object.keys(BUILTIN_RUNNERS) as CliRunnerId[]) {
    const def = runnerDef(id, overrides);
    const h = await fetchHelp(def, exec, io.env, home);
    rows.push({
      tool: id,
      command: def.command,
      installed: h.binary !== null,
      binary: h.binary,
      version: h.version,
      keySet: def.keyEnv.filter((k) => io.env[k]).length > 0,
      keyEnv: def.keyEnv,
      flagsNotInHelp: h.binary ? unknownFlags(def, h.text) : [],
    });
  }
  const iso = io.isolation ?? detectIsolation(io.env);
  let sandbox: string;
  try {
    sandbox = planIsolation(iso, { writable: ['/x'], hide: [], expose: [], network: 'none', cwd: '/x' }, { allowWeak: false }).describe;
  } catch {
    sandbox = iso.unshare ? 'weak only (unshare: no network, files NOT confined); install bubblewrap' : 'none found; install bubblewrap (Linux)';
  }
  if (values.json) {
    io.out(`${JSON.stringify({ runners: rows, sandbox }, null, 2)}\n`);
    return 0;
  }
  for (const r of rows) {
    io.out(
      `${r.tool.padEnd(12)} ${r.installed ? `installed (${r.version ?? 'version unknown'})` : `not found (\`${r.command}\` on PATH)`}` +
        `  key ${r.keySet ? 'set' : `NOT set (${r.keyEnv.join(' or ')})`}\n` +
        (r.flagsNotInHelp.length ? `             flags its --help does not mention: ${r.flagsNotInHelp.join(' ')} (fix in runners.json if runs fail)\n` : ''),
    );
  }
  io.out(`OS sandbox: ${sandbox}\n`);
  io.out('Flags and output formats were written from each tool\'s docs and are not verified against these versions.\n');
  return 0;
}

export async function runReplayCommand(argv: string[], io: ReplayIo = defaultIo()): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      setups: { type: 'string' },
      budget: { type: 'string' },
      'time-budget': { type: 'string' },
      runs: { type: 'string' },
      'run-minutes': { type: 'string' },
      'run-max-usd': { type: 'string' },
      tasks: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'setup-command': { type: 'string' },
      'no-user-config': { type: 'boolean' },
      'allow-weak-sandbox': { type: 'boolean' },
      'allow-unpriced': { type: 'boolean' },
      'keep-sandboxes': { type: 'boolean' },
      db: { type: 'string' },
      prices: { type: 'string' },
      'providers-file': { type: 'string' },
      'variants-file': { type: 'string' },
      'runners-file': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const dryRun = values['dry-run'] === true;
  if (dryRun && !io.skipOfflineGuard) enableOfflineGuard();
  if (!values.setups) throw new Error('--setups is required (e.g. --setups claude-code:claude-opus-5-5,codex:gpt-6.2-sol)');
  const budget = num('budget', values.budget, undefined);
  if (budget === undefined && !dryRun) throw new Error('--budget USD is required: a hard money cap for the whole batch (try --dry-run first)');
  const runs = num('runs', values.runs, DEFAULT_RUNS, { min: 1, integer: true }) as number;
  const timeBudgetMin = num('time-budget', values['time-budget'], 120, { min: 1 }) as number;
  const runMinutes = num('run-minutes', values['run-minutes'], DEFAULT_RUN_MINUTES, { min: 1 }) as number;
  const runMaxUsd = num('run-max-usd', values['run-max-usd'], DEFAULT_RUN_MAX_USD, { min: 0.01 }) as number;

  const ydir = io.ydir ?? benchstickDir();
  const providers = loadProviders(values['providers-file'] ?? join(ydir, 'providers.json'));
  const setups = parseSetups(values.setups, providers, loadVariants(values['variants-file'] ?? join(ydir, 'variants.json')));
  const priceTable = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(values.prices ?? join(ydir, 'prices.json')));
  const store = new Store(values.db ?? join(ydir, 'benchstick.db'));
  try {
    let approved = store.loadReplayTasks('approved').map((s) => s.task);
    if (values.tasks) {
      const want = values.tasks.split(',').map((s) => s.trim()).filter(Boolean);
      const missing = want.filter((id) => !approved.some((t) => t.id === id));
      if (missing.length) throw new Error(`Not approved (or unknown): ${missing.join(', ')}. Approve with \`benchstick harvest --approve\`.`);
      approved = approved.filter((t) => want.includes(t.id));
    }

    if (dryRun) {
      if (approved.length === 0) throw new Error('No approved tasks. Run `benchstick harvest` and approve some first.');
      const est = estimateReplay(approved, setups, runs, priceTable);
      if (values.json) io.out(`${JSON.stringify(est, null, 2)}\n`);
      else {
        io.out(`Tasks: ${approved.length} approved. Setups: ${setups.map((s) => `${s.id} (${s.level === 'model' ? 'neutral agent' : 'real tool'})`).join(', ')}\n`);
        io.out(formatEstimate(est, budget ?? null));
      }
      return 0;
    }

    validateReplay({ tasks: approved, setups, runs, priceTable, allowUnpriced: values['allow-unpriced'] === true });
    const isolation = io.isolation ?? detectIsolation(io.env);
    const allowWeak = values['allow-weak-sandbox'] === true;
    // Fail before anything starts when there is no acceptable sandbox.
    planIsolation(isolation, { writable: ['/'], hide: [], expose: [], network: 'none', cwd: '/' }, { allowWeak });

    const runnerDefs = {
      'claude-code': runnerDef('claude-code', loadRunnerOverrides(values['runners-file'] ?? join(ydir, 'runners.json'))),
      codex: runnerDef('codex', loadRunnerOverrides(values['runners-file'] ?? join(ydir, 'runners.json'))),
      'gemini-cli': runnerDef('gemini-cli', loadRunnerOverrides(values['runners-file'] ?? join(ydir, 'runners.json'))),
    };
    const adapters = new Map<string, ProviderAdapter>();
    const adapterFor = (s: (typeof setups)[number]): ProviderAdapter => {
      let a = adapters.get(s.provider);
      if (!a) {
        const cfg = findProvider(providers, s.provider);
        const transport = io.transport ? io.transport() : createFetchTransport({ localOnly: cfg.local });
        a = createAdapter(cfg, { transport, env: io.env });
        adapters.set(s.provider, a);
      }
      return a;
    };
    const keyEnvNames = providers.map((p) => p.apiKeyEnv).filter((x): x is string => x !== null);
    const est = estimateReplay(approved, setups, runs, priceTable);
    io.err(
      `Replaying ${approved.length} task(s) x ${setups.length} setup(s) x ${runs} run(s) = ${est.total.runs} run(s). ` +
        `Budget $${(budget as number).toFixed(2)} / ${timeBudgetMin} min (expected $${(est.total.expected ?? 0).toFixed(2)}, high $${(est.total.high ?? 0).toFixed(2)}).\n`,
    );
    const summary = await runReplay({
      tasks: approved,
      setups,
      runs,
      budgetUsd: budget as number,
      timeBudgetMs: timeBudgetMin * 60_000,
      perRunTimeMs: runMinutes * 60_000,
      perRunMaxUsd: runMaxUsd,
      priceTable,
      exec: io.exec ?? execFile,
      isolation,
      allowWeak,
      allowUnpriced: values['allow-unpriced'] === true,
      copyUserConfig: values['no-user-config'] !== true,
      env: io.env,
      realHome: io.home ?? homedir(),
      patchRoot: join(ydir, 'replay'),
      runnerDefs,
      adapterFor,
      keyEnvNames,
      ...(values['setup-command'] !== undefined && { setupCommand: values['setup-command'] }),
      keepSandboxes: values['keep-sandboxes'] === true,
      ...(io.sandboxBaseDir && { sandboxBaseDir: io.sandboxBaseDir }),
      ...(io.now && { now: io.now }),
      ...(io.minRunMs !== undefined && { minRunMs: io.minRunMs }),
      saveRun: (r) => store.saveReplayRun(r),
      saveAgentRun: (r) =>
        store.saveAgentRun({
          id: r.id,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          provider: r.provider,
          company: r.company,
          model: r.model,
          configHash: r.configHash,
          stopReason: r.stopReason,
          costUsd: r.costUsd,
          record: r,
        }),
      log: (l) => io.err(`${l}\n`),
    });
    if (values.json) {
      io.out(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      const by = new Map<string, number>();
      for (const r of summary.runs) by.set(r.status, (by.get(r.status) ?? 0) + 1);
      io.out(
        `Batch ${summary.batchId}: ${summary.runs.length} of ${summary.planned} run(s) done (${[...by].map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}).\n` +
          `Spent $${summary.spentUsd.toFixed(2)} of $${(budget as number).toFixed(2)}` +
          (summary.unknownCostRuns ? ` (${summary.unknownCostRuns} run(s) with unknown cost charged at their high estimate)` : '') +
          '.\n' +
          (summary.stopped ? `Stopped early: ${summary.stopped.message}\n` : '') +
          `Patches: ${join(ydir, 'replay', summary.batchId)}\n`,
      );
    }
    return summary.stopped?.reason === 'real-repo-changed' ? 4 : 0;
  } finally {
    store.close();
  }
}
