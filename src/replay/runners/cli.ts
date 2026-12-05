/**
 * Runs one real coding tool (Claude Code, Codex CLI, Gemini CLI) headlessly
 * in a throwaway clone, inside the OS sandbox, with network only through the
 * allowlist proxy, an isolated HOME (so the run never writes into the user's
 * real ~/.claude, ~/.codex or ~/.gemini, and its own session logs never show
 * up in a later `benchstick scan`), and only that tool's API key.
 */
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { delimiter, dirname, join, sep } from 'node:path';
import { costForCall } from '../../pricing/cost.ts';
import type { PriceEntry } from '../../pricing/prices.ts';
import { redactText } from '../../privacy/redact.ts';
import type { Usage } from '../../types.ts';
import type { Exec } from '../exec.ts';
import { exposeForBinaries, planIsolation, type IsolationPlan, type IsolationTools } from '../isolation.ts';
import { proxyEnv, startAllowlistProxy } from '../proxy.ts';
import type { Sandbox } from '../sandbox.ts';
import type { CostSource, IsolationKind, RunStatus, SetupSpec } from '../types.ts';
import { fillArgs, parseGemini, supportedOptional, type CliRunnerDef } from './defs.ts';

export const OUTPUT_TAIL_CHARS = 4000;

export interface RunOutcome {
  status: RunStatus;
  exitCode: number | null;
  costUsd: number | null;
  costSource: CostSource;
  usage: Usage | null;
  turns: number | null;
  reportedModels: string[];
  blockedHosts: string[];
  isolation: IsolationKind;
  userConfig: boolean;
  outputTail: string;
  agentRunId: string | null;
  warnings: string[];
  error: string | null;
  /** The sandbox wrapper (network none) used again to capture the patch safely. */
  captureWrap: IsolationPlan['wrap'] | null;
}

export interface CliRunContext {
  def: CliRunnerDef;
  setup: SetupSpec;
  sandbox: Sandbox;
  prompt: string;
  timeMs: number;
  /** For tools with a native budget flag. */
  costCapUsd: number;
  priceTable: readonly PriceEntry[];
  exec: Exec;
  isolation: IsolationTools;
  allowWeak: boolean;
  /** The user's environment (PATH, API keys). */
  env: Readonly<Record<string, string | undefined>>;
  realHome: string;
  copyUserConfig: boolean;
  /** --help text per tool, cached by the caller (null = not fetched yet). */
  helpText: string | null;
  signal?: AbortSignal;
}

export function findOnPath(command: string, pathVar: string | undefined): string | null {
  if (command.includes('/')) return existsSync(command) ? command : null;
  for (const dir of (pathVar ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, command);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Spread a run's total usage over `calls` calls so long-context tiers are applied per call. */
export function priceUsage(model: string, usage: Usage, calls: number, table: readonly PriceEntry[]): number | null {
  const n = Math.max(1, Math.round(calls));
  const per: Usage = {
    inputTokens: usage.inputTokens / n,
    outputTokens: usage.outputTokens / n,
    cacheWriteTokens: usage.cacheWriteTokens / n,
    cacheWrite5mTokens: usage.cacheWrite5mTokens / n,
    cacheWrite1hTokens: usage.cacheWrite1hTokens / n,
    cacheReadTokens: usage.cacheReadTokens / n,
  };
  const c = costForCall(model, per, table);
  return c === null ? null : c * n;
}

/** Minimal environment for a tool: no secrets except its own API key. */
export function toolEnv(
  ctx: Pick<CliRunContext, 'def' | 'env' | 'sandbox'>,
  proxyPort: number,
): { env: Record<string, string>; keysFound: string[] } {
  const { def, env, sandbox } = ctx;
  const out: Record<string, string> = {
    PATH: env['PATH'] ?? '/usr/bin:/bin',
    HOME: sandbox.home,
    TMPDIR: sandbox.tmp,
    TMP: sandbox.tmp,
    TEMP: sandbox.tmp,
    XDG_CONFIG_HOME: join(sandbox.home, '.config'),
    XDG_CACHE_HOME: join(sandbox.home, '.cache'),
    XDG_DATA_HOME: join(sandbox.home, '.local', 'share'),
    XDG_STATE_HOME: join(sandbox.home, '.local', 'state'),
    LANG: env['LANG'] ?? 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    CI: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const [k, v] of Object.entries(def.env)) out[k] = v.replace(/\{home\}/g, sandbox.home);
  const keysFound: string[] = [];
  for (const k of def.keyEnv) {
    const v = env[k];
    if (v) {
      out[k] = v;
      keysFound.push(k);
    }
  }
  // Codex reads CODEX_API_KEY in exec mode; mirror OPENAI_API_KEY into it when only that is set.
  if (def.id === 'codex' && !out['CODEX_API_KEY'] && out['OPENAI_API_KEY']) out['CODEX_API_KEY'] = out['OPENAI_API_KEY'];
  Object.assign(out, proxyEnv(proxyPort));
  return { env: out, keysFound };
}

/** Copy the user's tool config (instructions, skills, settings; never credentials) into the run HOME. */
export function copyUserConfig(def: CliRunnerDef, realHome: string, runHome: string): string[] {
  const copied: string[] = [];
  for (const rel of def.userConfig) {
    const from = join(realHome, rel);
    if (!existsSync(from)) continue;
    const to = join(runHome, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true, dereference: true, errorOnExist: false });
    copied.push(rel);
  }
  return copied;
}

function tail(s: string): string {
  return redactText(s.length > OUTPUT_TAIL_CHARS ? s.slice(-OUTPUT_TAIL_CHARS) : s);
}

/** Fetch `<tool> --help` once (outside the sandbox, no keys, isolated HOME); '' when it fails. */
export async function fetchHelp(def: CliRunnerDef, exec: Exec, env: Readonly<Record<string, string | undefined>>, home: string): Promise<{ text: string; version: string | null; binary: string | null }> {
  const binary = findOnPath(def.command, env['PATH']);
  if (!binary) return { text: '', version: null, binary: null };
  const e = { PATH: env['PATH'] ?? '/usr/bin:/bin', HOME: home, TERM: 'dumb', NO_COLOR: '1' };
  const h = await exec(binary, def.helpArgs, { cwd: '/', env: e, timeoutMs: 30_000 });
  const v = await exec(binary, def.versionArgs, { cwd: '/', env: e, timeoutMs: 30_000 });
  return {
    text: `${h.stdout}\n${h.stderr}`,
    version: v.exitCode === 0 ? (v.stdout.trim().split('\n')[0] ?? '').slice(0, 200) || null : null,
    binary,
  };
}

function failed(status: RunStatus, error: string, extra: Partial<RunOutcome> = {}): RunOutcome {
  return {
    status,
    exitCode: null,
    costUsd: null,
    costSource: 'unknown',
    usage: null,
    turns: null,
    reportedModels: [],
    blockedHosts: [],
    isolation: 'none',
    userConfig: false,
    outputTail: '',
    agentRunId: null,
    warnings: [],
    error,
    captureWrap: null,
    ...extra,
  };
}

export async function runCliTool(ctx: CliRunContext): Promise<RunOutcome> {
  const { def, setup, sandbox } = ctx;
  const binary = findOnPath(def.command, ctx.env['PATH']);
  if (!binary) return failed('failed', `${def.displayName} (\`${def.command}\`) is not installed or not on PATH`);
  if (!setup.local && !def.keyEnv.some((k) => ctx.env[k])) {
    return failed('failed', `${def.displayName} needs ${def.keyEnv.join(' or ')} in your environment (replay uses API keys, not your logged-in session)`);
  }
  const warnings: string[] = [];
  let configCopied: string[] = [];
  if (ctx.copyUserConfig) {
    try {
      configCopied = copyUserConfig(def, ctx.realHome, sandbox.home);
    } catch (err) {
      warnings.push(`could not copy your ${def.displayName} config: ${(err as Error).message}`);
    }
  }

  const proxy = await startAllowlistProxy({ hosts: def.apiHosts });
  try {
    const node = findOnPath('node', ctx.env['PATH']);
    const req = {
      writable: [sandbox.work, sandbox.home, sandbox.tmp],
      hide: ctx.realHome && ctx.realHome !== '/' ? [ctx.realHome] : [],
      expose: exposeForBinaries([binary, ...(node ? [node] : [])], ctx.realHome),
      network: 'model-api' as const,
      proxyPort: proxy.port,
      cwd: sandbox.work,
    };
    const plan = planIsolation(ctx.isolation, req, { allowWeak: ctx.allowWeak });
    const capturePlan = planIsolation(ctx.isolation, { ...req, network: 'none' }, { allowWeak: ctx.allowWeak });
    if (plan.network === 'proxy-cooperative') warnings.push('network limited cooperatively (HTTPS_PROXY); a program that ignores proxy settings could reach other hosts');
    if (!plan.filesConfined) warnings.push('files were NOT confined by an OS sandbox (--allow-weak-sandbox)');

    const optional = ctx.helpText === null ? [] : supportedOptional(def, ctx.helpText);
    const values = {
      prompt: ctx.prompt,
      model: setup.model,
      workspace: sandbox.work,
      maxBudgetUsd: ctx.costCapUsd.toFixed(2),
      home: sandbox.home,
    };
    if (setup.variant) {
      // P8 add-on variant: files go into the run's isolated HOME, flags are appended.
      for (const c of setup.variant.copy) {
        const dest = join(sandbox.home, c.to);
        if (!dest.startsWith(sandbox.home + sep)) return failed('failed', `variant "${setup.variant.name}": copy target leaves the run HOME`);
        try {
          cpSync(c.from, dest, { recursive: true, dereference: false, errorOnExist: false });
        } catch (err) {
          return failed('failed', `variant "${setup.variant.name}": could not copy ${c.from}: ${(err as Error).message}`);
        }
      }
    }
    const args = [
      ...fillArgs(def.args, values),
      ...optional.flatMap((o) => fillArgs(o.args, values)),
      ...(setup.variant ? fillArgs(setup.variant.args, values) : []),
    ];
    const { env } = toolEnv(ctx, proxy.port);
    const w = plan.wrap(binary, args);
    const r = await ctx.exec(w.file, w.args, { cwd: sandbox.work, env, timeoutMs: ctx.timeMs, ...(ctx.signal && { signal: ctx.signal }) });

    const parsed = def.parse(r.stdout, r.stderr);
    let costUsd: number | null = null;
    let costSource: CostSource = 'unknown';
    if (setup.local) {
      costUsd = 0;
      costSource = 'local-free';
    } else if (parsed.toolCostUsd !== null) {
      costUsd = parsed.toolCostUsd;
      costSource = 'tool-reported';
    } else if (parsed.usage) {
      if (def.id === 'gemini-cli') {
        // Price each model the tool used (it may route some calls to a smaller model).
        const g = parseGemini(r.stdout);
        let sum: number | null = 0;
        for (const m of g.perModel) {
          const c = priceUsage(m.model, m.usage, m.requests || 1, ctx.priceTable);
          sum = c === null || sum === null ? null : sum + c;
        }
        costUsd = sum;
      } else {
        costUsd = priceUsage(setup.model, parsed.usage, parsed.turns ?? 1, ctx.priceTable);
      }
      if (costUsd !== null) costSource = 'price-table';
    }
    const reported = parsed.models.length > 0 ? parsed.models : [];
    const unexpected = reported.filter((m) => m !== setup.model && !m.startsWith(setup.model));
    if (unexpected.length > 0) warnings.push(`tool reported model(s) ${unexpected.join(', ')} besides ${setup.model}`);

    let status: RunStatus = 'completed';
    let error: string | null = null;
    if (r.spawnError) {
      status = 'sandbox_error';
      error = `could not start ${def.displayName}: ${r.spawnError}`;
    } else if (r.timedOut) {
      status = 'timeout';
      error = `stopped after ${Math.round(ctx.timeMs / 1000)}s (time limit)`;
    } else if (r.aborted) {
      status = 'failed';
      error = 'aborted';
    } else if (parsed.isError || r.exitCode !== 0) {
      status = /budget|max_budget|cost/i.test(parsed.errorMessage ?? '') ? 'cost_limit' : 'failed';
      error = redactText(parsed.errorMessage ?? `exit code ${r.exitCode ?? r.signal}`).slice(0, 500);
    }
    return {
      status,
      exitCode: r.exitCode,
      costUsd,
      costSource,
      usage: parsed.usage,
      turns: parsed.turns,
      reportedModels: reported,
      blockedHosts: proxy.blocked(),
      isolation: plan.kind,
      userConfig: configCopied.length > 0,
      outputTail: tail(`${r.stdout}\n--- stderr ---\n${r.stderr}`),
      agentRunId: null,
      warnings,
      error,
      captureWrap: capturePlan.wrap,
    };
  } catch (err) {
    return failed('sandbox_error', redactText((err as Error).message), { warnings });
  } finally {
    await proxy.close();
  }
}
