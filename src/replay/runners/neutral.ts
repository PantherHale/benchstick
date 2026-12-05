/**
 * Runs Benchstick's neutral agent (P2) in a throwaway clone: the model is
 * called from this process (through the provider adapter and the one HTTP
 * transport), and every bash command the model asks for runs inside the OS
 * sandbox with NO network and writes confined to the clone.
 *
 * Limits: the P2 neutral limits, except wall time = this run's time slot and
 * cost cap = min(per-run cap, money left in the batch budget). Both are
 * recorded in the run record (and in its configHash, so neutral runs with
 * different caps are not silently compared as identical setups).
 */
import { runAgent, withLimitOverrides, type AgentRun } from '../../agent/index.ts';
import type { ProviderAdapter } from '../../adapters/providers/types.ts';
import type { PriceEntry } from '../../pricing/prices.ts';
import type { IsolationTools } from '../isolation.ts';
import { planIsolation } from '../isolation.ts';
import type { Sandbox } from '../sandbox.ts';
import type { SetupSpec } from '../types.ts';
import type { RunOutcome } from './cli.ts';

export interface NeutralRunContext {
  adapter: ProviderAdapter;
  setup: SetupSpec;
  sandbox: Sandbox;
  prompt: string;
  timeMs: number;
  costCapUsd: number;
  priceTable: readonly PriceEntry[];
  isolation: IsolationTools;
  allowWeak: boolean;
  allowUnpriced: boolean;
  env: Readonly<Record<string, string | undefined>>;
  realHome: string;
  keyEnvNames: string[];
  runId: string;
  signal?: AbortSignal;
}

export async function runNeutral(ctx: NeutralRunContext): Promise<{ outcome: RunOutcome; agentRun: AgentRun | null }> {
  const sb = ctx.sandbox;
  const warnings: string[] = [];
  const plan = planIsolation(
    ctx.isolation,
    {
      writable: [sb.work, sb.home, sb.tmp],
      hide: ctx.realHome && ctx.realHome !== '/' ? [ctx.realHome] : [],
      expose: [],
      network: 'none',
      cwd: sb.work,
    },
    { allowWeak: ctx.allowWeak },
  );
  if (!plan.filesConfined) warnings.push('bash commands were NOT confined to the clone by an OS sandbox (--allow-weak-sandbox)');
  if (plan.network !== 'none') warnings.push('bash commands were NOT cut off from the network (no sandbox available)');

  // The model's bash sees a clean environment: no keys, isolated HOME/TMPDIR.
  const env: Record<string, string> = {
    PATH: ctx.env['PATH'] ?? '/usr/bin:/bin',
    HOME: sb.home,
    TMPDIR: sb.tmp,
    LANG: ctx.env['LANG'] ?? 'C.UTF-8',
    TERM: 'dumb',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const limits = withLimitOverrides({
    wallTimeMs: Math.max(1, Math.round(ctx.timeMs)),
    maxCostUsd: Math.max(0.0001, ctx.costCapUsd),
  });
  let run: AgentRun;
  try {
    run = await runAgent({
      adapter: ctx.adapter,
      model: ctx.setup.model,
      task: ctx.prompt,
      workspace: sb.work,
      limits,
      priceTable: ctx.priceTable,
      local: ctx.setup.local,
      allowUnpriced: ctx.allowUnpriced,
      keyEnvNames: ctx.keyEnvNames,
      env,
      id: ctx.runId,
      bashWrap: (command) => plan.wrap('bash', ['-c', command]),
      ...(ctx.signal && { signal: ctx.signal }),
    });
  } catch (err) {
    return {
      agentRun: null,
      outcome: {
        status: 'failed',
        exitCode: null,
        costUsd: null,
        costSource: 'unknown',
        usage: null,
        turns: null,
        reportedModels: [],
        blockedHosts: [],
        isolation: plan.kind,
        userConfig: false,
        outputTail: '',
        agentRunId: null,
        warnings,
        error: (err as Error).message,
        captureWrap: plan.wrap,
      },
    };
  }
  const status =
    run.stopReason === 'end_turn'
      ? 'completed'
      : run.stopReason === 'wall_time'
        ? 'timeout'
        : run.stopReason === 'cost_limit'
          ? 'cost_limit'
          : 'failed';
  const lastText = [...run.transcript]
    .reverse()
    .find((m) => m.role === 'assistant')
    ?.content.flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('\n');
  return {
    agentRun: run,
    outcome: {
      status,
      exitCode: null,
      costUsd: run.costUsd,
      costSource: ctx.setup.local ? 'local-free' : run.costUsd === null ? 'unknown' : 'price-table',
      usage: run.usage,
      turns: run.turns,
      reportedModels: run.responseModels,
      blockedHosts: [],
      isolation: plan.kind,
      userConfig: false,
      outputTail: (lastText ?? '').slice(-4000),
      agentRunId: run.id,
      warnings: [...warnings, ...run.warnings],
      error: run.error ? `${run.error.kind}: ${run.error.message}` : status === 'failed' ? `stopped: ${run.stopReason}` : null,
      captureWrap: plan.wrap,
    },
  };
}
