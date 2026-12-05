/**
 * `benchstick agent run`: run the neutral minimal agent with ONE model on ONE
 * task in a workspace folder, and store the (redacted) run record.
 *
 * This is the only CLI command that uses the network, and only to the
 * provider you name. Safety rails, stated plainly:
 * - `--offline` switches on the offline guard FIRST: the run fails before any
 *   request (useful to prove nothing else leaks; useless for remote models).
 * - `--local-only` refuses any non-loopback URL (for Ollama / LM Studio /
 *   vLLM on this machine). A process-level check, not a firewall.
 * - API keys come only from the environment variable the provider names;
 *   they are never printed, stored in the database, or passed to the agent's
 *   bash tool (its environment is scrubbed of *_API_KEY / *_TOKEN / ...).
 * - The bash tool is NOT sandboxed in P2 (P3 adds throwaway worktrees and
 *   containers). It runs real commands with your permissions inside
 *   --workspace. Point it at a scratch copy, never at work you care about.
 */
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { createFetchTransport, type HttpTransport } from '../net/http.ts';
import { createAdapter } from '../adapters/providers/index.ts';
import { companyOf, findProvider, loadProviders, parseModelRef, benchstickDir } from '../adapters/providers/registry.ts';
import { ProviderError, type Effort } from '../adapters/providers/types.ts';
import { BUILTIN_PRICES } from '../pricing/prices.ts';
import { loadPriceOverrides, mergePriceTables } from '../pricing/overrides.ts';
import { runAgent, withLimitOverrides, type AgentLimits, type AgentRun } from '../agent/index.ts';
import { Store } from '../store/db.ts';

export interface AgentCommandIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  /** Tests inject a fake transport; production uses fetch. */
  transport?: (opts: { localOnly: boolean }) => HttpTransport;
  /** Home folder (tests). Default os.homedir(). */
  home?: string;
}

const USAGE = `benchstick agent run --model <provider:model> --workspace DIR (--task TEXT | --task-file FILE)
  [--effort low|medium|high]   same for every model (default high)
  [--max-turns N] [--max-cost USD] [--time-limit MINUTES]   limits apply equally to every model
  [--allow-unpriced]           run a model with no known price (cost cap NOT enforced)
  [--offline]                  block all network first (the run will fail: proves nothing leaks)
  [--local-only]               refuse any non-loopback host (local models)
  [--db FILE] [--no-save] [--json] [--providers-file FILE] [--prices FILE]

The agent's bash tool runs real commands in --workspace with your permissions
(no sandbox until P3). Use a scratch copy.
`;

const defaultIo = (): AgentCommandIo => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
});

function positiveNumber(name: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number (got ${JSON.stringify(v)})`);
  return n;
}

/** Refuse obviously dangerous workspaces: the filesystem root, the home folder, or a parent of it. */
export function checkWorkspace(dir: string, home: string = homedir()): string {
  const abs = resolve(dir);
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    throw new Error(`--workspace ${abs} does not exist`);
  }
  if (!isDir) throw new Error(`--workspace ${abs} is not a directory`);
  const h = resolve(home);
  const root = resolve(sep);
  if (abs === root || abs === h || (h + sep).startsWith(abs + sep)) {
    throw new Error(`--workspace ${abs} is your home folder or contains it; the agent runs real commands there. Use a scratch folder.`);
  }
  return abs;
}

export async function runAgentCommand(argv: string[], io: AgentCommandIo = defaultIo()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      model: { type: 'string' },
      workspace: { type: 'string' },
      task: { type: 'string' },
      'task-file': { type: 'string' },
      effort: { type: 'string' },
      'max-turns': { type: 'string' },
      'max-cost': { type: 'string' },
      'time-limit': { type: 'string' },
      'allow-unpriced': { type: 'boolean' },
      offline: { type: 'boolean' },
      'local-only': { type: 'boolean' },
      db: { type: 'string' },
      'no-save': { type: 'boolean' },
      json: { type: 'boolean' },
      'providers-file': { type: 'string' },
      prices: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const sub = positionals[1];
  if (values.help || sub !== 'run') {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  // Offline first, before anything is resolved or any request object exists.
  if (values.offline) enableOfflineGuard();

  if (!values.model) throw new Error('--model provider:model is required');
  if (!values.workspace) throw new Error('--workspace DIR is required (a scratch folder: the agent runs real commands there)');
  if ((values.task === undefined) === (values['task-file'] === undefined)) throw new Error('give exactly one of --task or --task-file');
  const task = values.task ?? readFileSync(values['task-file'] as string, 'utf8');
  if (task.trim() === '') throw new Error('the task is empty');
  const effort = (values.effort ?? 'high') as Effort;
  if (!['low', 'medium', 'high'].includes(effort)) throw new Error('--effort must be low, medium or high');

  const workspace = checkWorkspace(values.workspace, io.home);
  const ref = parseModelRef(values.model);
  const providers = loadProviders(values['providers-file']);
  const cfg = findProvider(providers, ref.provider);
  const localOnly = values['local-only'] === true;

  const overrides: Partial<AgentLimits> = {};
  const mt = positiveNumber('max-turns', values['max-turns']);
  const mc = positiveNumber('max-cost', values['max-cost']);
  const tl = positiveNumber('time-limit', values['time-limit']);
  if (mt !== undefined) overrides.maxTurns = Math.floor(mt);
  if (mc !== undefined) overrides.maxCostUsd = mc;
  if (tl !== undefined) overrides.wallTimeMs = Math.round(tl * 60_000);
  const limits = withLimitOverrides(overrides);

  const priceTable = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(values.prices));
  const transport = (io.transport ?? ((o: { localOnly: boolean }) => createFetchTransport(o)))({ localOnly });
  const adapter = createAdapter(cfg, { transport, env: io.env });
  const keyEnvNames = providers.map((p) => p.apiKeyEnv).filter((x): x is string => x !== null);

  io.err(`Running ${cfg.id}:${ref.model} (company ${companyOf(cfg, ref.model)}) in ${workspace}. The bash tool is not sandboxed.\n`);
  let run: AgentRun;
  try {
    run = await runAgent({
      adapter,
      model: ref.model,
      task,
      workspace,
      limits,
      effort,
      priceTable,
      local: cfg.local,
      keyEnvNames,
      allowUnpriced: values['allow-unpriced'] === true,
      retry: { onRetry: (e, attempt, delay) => io.err(`retry ${attempt} after ${e.kind} in ${Math.round(delay / 1000)}s\n`) },
    });
  } catch (err) {
    if (err instanceof ProviderError) {
      io.err(`benchstick: ${err.message}\n`);
      return 3;
    }
    throw err;
  }

  if (!values['no-save']) {
    const dbPath = values.db ?? join(io.home ? join(io.home, '.benchstick') : benchstickDir(), 'benchstick.db');
    const store = new Store(dbPath);
    try {
      store.saveAgentRun({
        id: run.id,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        provider: run.provider,
        company: run.company,
        model: run.model,
        configHash: run.configHash,
        stopReason: run.stopReason,
        costUsd: run.costUsd,
        record: run,
      });
    } finally {
      store.close();
    }
  }

  if (run.error) io.err(`benchstick: run stopped by ${run.stopReason}: ${run.error.kind}: ${run.error.message}\n`);
  if (values.json) {
    io.out(`${JSON.stringify(run, null, 2)}\n`);
  } else {
    io.out(
      `Stop: ${run.stopReason}${run.error ? ` (${run.error.kind}: ${run.error.message})` : ''}\n` +
        `Turns: ${run.turns}, tool calls: ${run.toolCalls} (${run.toolErrors} errors)\n` +
        `Tokens: ${run.usage.inputTokens} in, ${run.usage.cacheReadTokens} cached, ${run.usage.outputTokens} out\n` +
        `Cost: ${run.costUsd === null ? 'unknown (unpriced model)' : `$${run.costUsd.toFixed(4)}`}` +
        (run.providerReportedCostUsd !== null ? ` (provider says $${run.providerReportedCostUsd.toFixed(4)})` : '') +
        '\n' +
        `Config hash: ${run.configHash} (identical for every model run with the same prompt, tools, limits and effort)\n` +
        (run.warnings.length ? `Warnings:\n${run.warnings.map((w) => `  - ${w}`).join('\n')}\n` : ''),
    );
  }
  return run.stopReason === 'error' || run.stopReason === 'provider_error' ? 3 : 0;
}
