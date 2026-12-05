/**
 * The neutral minimal agent loop: every model runs with the same system
 * prompt, the same four tools, the same limits and the same effort. Only the
 * model changes. The returned AgentRun record carries hashes of the prompt,
 * tools and limits (and a combined configHash that is identical for every
 * model in a fair comparison) so a run can prove what it was given.
 *
 * Privacy: the model sees RAW tool output (it has to read real files). The
 * transcript stored in the run record is redacted: every text passes through
 * redactText, tool arguments through redactValue, and provider_state parts
 * (opaque, possibly encrypted reasoning blobs) are replaced by a size
 * placeholder. The provider API key never enters the record: adapters read it
 * from their own environment, and bash gets a scrubbed environment without
 * it (see bash.ts scrubEnv).
 */
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import type {
  AssistantMessage,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  Effort,
  ProviderAdapter,
  ProviderErrorKind,
  ProviderStatePart,
  ProviderUsage,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  UserMessage,
} from '../adapters/providers/types.ts';
import { ProviderError, emptyProviderUsage } from '../adapters/providers/types.ts';
import { withRetry, type RetryOptions } from '../adapters/providers/retry.ts';
import { costForCall } from '../pricing/cost.ts';
import type { PriceEntry } from '../pricing/prices.ts';
import { redactText, redactValue } from '../privacy/redact.ts';
import { emptyUsage } from '../types.ts';
import { scrubEnv, type BashWrapper } from './bash.ts';
import { hashValue, sha256Hex } from './hash.ts';
import { NEUTRAL_LIMITS, limitsHash, validateLimits, type AgentLimits } from './limits.ts';
import { AGENT_PROMPT_VERSION, NEUTRAL_SYSTEM_PROMPT, promptHash } from './prompt.ts';
import { TOOL_SPECS, executeTool, toolsHash, type ToolContext } from './tools.ts';

export type AgentStopReason =
  | 'end_turn'
  | 'max_turns'
  | 'token_limit'
  | 'cost_limit'
  | 'wall_time'
  | 'refusal'
  | 'max_tokens'
  | 'aborted'
  | 'provider_error'
  | 'error';

export type AgentEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'retry'; turn: number; attempt: number; delayMs: number; kind: ProviderErrorKind }
  | { type: 'response'; turn: number; stopReason: string; usage: ProviderUsage; costUsd: number | null }
  | { type: 'tool_call'; turn: number; name: string }
  | { type: 'tool_result'; turn: number; name: string; isError: boolean }
  | { type: 'stop'; reason: AgentStopReason };

export interface RunAgentOptions {
  adapter: ProviderAdapter;
  model: string;
  task: string;
  /** Repository directory the agent works in. */
  workspace: string;
  limits?: AgentLimits;
  /** Same for every model; default 'high'. */
  effort?: Effort;
  priceTable: readonly PriceEntry[];
  /** Local model (cost 0). Default: adapter.config.local. */
  local?: boolean;
  /** Run an unpriced, non-local model anyway: costUsd is null and the cost cap is NOT enforced. */
  allowUnpriced?: boolean;
  /** Clock (ms). Injectable for tests. */
  now?: () => number;
  retry?: RetryOptions;
  onEvent?: (e: AgentEvent) => void;
  signal?: AbortSignal;
  /** Extra env names to remove from bash's environment (besides adapter.config.apiKeyEnv and the secret pattern). */
  keyEnvNames?: string[];
  /** Base environment for bash (default process.env). Always scrubbed. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Run id (default random UUID). */
  id?: string;
  /**
   * P3 replay: run every bash command inside this OS sandbox wrapper (no
   * network, writes confined to the throwaway clone). Not part of the
   * configHash: it changes where commands run, not what the model is given.
   */
  bashWrap?: BashWrapper;
}

/** Transcript copy of a provider_state part: the blob itself is not stored. */
export interface ProviderStatePlaceholder {
  type: 'provider_state';
  provider: string;
  bytes: number;
}

export type TranscriptPart = TextPart | ToolCallPart | ToolResultPart | ProviderStatePlaceholder;

export interface TranscriptMessage {
  role: 'user' | 'assistant';
  content: TranscriptPart[];
}

/** Per model call diagnostics. */
export interface AgentCallRecord {
  turn: number;
  stopReason: string;
  rawStopReason: string;
  responseModel: string;
  requestId: string | null;
  usage: ProviderUsage;
  costUsd: number | null;
  providerCostUsd: number | null;
  effortApplied: boolean;
  durationMs: number;
}

export interface AgentRun {
  id: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  /** adapter.config.id */
  provider: string;
  company: string;
  model: string;
  /** Distinct models the provider reported serving the requests. */
  responseModels: string[];
  effort: Effort;
  /** Whether the provider honoured `effort` on all, some or none of the calls. */
  effortApplied: 'all' | 'some' | 'none';
  promptVersion: string;
  promptHash: string;
  toolsHash: string;
  limits: AgentLimits;
  limitsHash: string;
  /** sha256 of promptHash + toolsHash + limitsHash + effort: identical for every model in a fair comparison. */
  configHash: string;
  workspace: string;
  taskHash: string;
  stopReason: AgentStopReason;
  turns: number;
  usage: ProviderUsage;
  /** Sum of input + cache read + cache write + output tokens over all calls (what maxTotalTokens caps). */
  totalTokens: number;
  /** From the price table (0 for local models); null when the model is unpriced (allowUnpriced). */
  costUsd: number | null;
  /** Sum of provider-reported costs (cross-check only), null when the provider reports none. */
  providerReportedCostUsd: number | null;
  local: boolean;
  toolCalls: number;
  toolErrors: number;
  warnings: string[];
  error?: { kind: string; message: string; status: number | null };
  calls: AgentCallRecord[];
  transcript: TranscriptMessage[];
}

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentConfigError';
  }
}

/** Combined fairness hash: identical for every model run with the same prompt, tools, limits and effort. */
export function configHash(parts: { promptHash: string; toolsHash: string; limitsHash: string; effort: Effort }): string {
  return hashValue({ promptHash: parts.promptHash, toolsHash: parts.toolsHash, limitsHash: parts.limitsHash, effort: parts.effort });
}

function addProviderUsage(a: ProviderUsage, b: ProviderUsage): ProviderUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
    cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

function callTokens(u: ProviderUsage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;
}

function companyOf(adapter: ProviderAdapter, model: string): string {
  const c = adapter.config;
  if (c.router) {
    const slash = model.indexOf('/');
    if (slash > 0) return model.slice(0, slash).toLowerCase();
  }
  return c.company;
}

function stateBytes(p: ProviderStatePart): number {
  let s: string | undefined;
  try {
    s = JSON.stringify(p.data);
  } catch {
    s = undefined;
  }
  return s === undefined ? 0 : Buffer.byteLength(s, 'utf8');
}

/** Redacted transcript copy of one message (storage only; the model gets the raw one). */
export function redactMessage(m: ChatMessage): TranscriptMessage {
  const content: TranscriptPart[] = [];
  for (const p of m.content) {
    switch (p.type) {
      case 'text':
        content.push({ type: 'text', text: redactText(p.text) });
        break;
      case 'tool_call': {
        const c: ToolCallPart = { type: 'tool_call', id: p.id, name: p.name, arguments: redactValue(p.arguments) };
        if (p.argumentsError !== undefined) c.argumentsError = redactText(p.argumentsError);
        if (p.rawArguments !== undefined) c.rawArguments = redactText(p.rawArguments);
        content.push(c);
        break;
      }
      case 'tool_result':
        content.push({ type: 'tool_result', callId: p.callId, name: p.name, content: redactText(p.content), isError: p.isError });
        break;
      case 'provider_state':
        content.push({ type: 'provider_state', provider: p.provider, bytes: stateBytes(p) });
        break;
    }
  }
  return { role: m.role, content };
}

function errorMessage(err: unknown): string {
  // Message only: never the stack, never request headers.
  const msg = err instanceof Error ? err.message : String(err);
  return redactText(msg.length > 2000 ? msg.slice(0, 2000) + ' ...' : msg);
}

/**
 * Run the neutral agent on one task. Throws AgentConfigError before any model
 * call when the configuration cannot be run fairly (unpriced model without
 * allowUnpriced, bad workspace, invalid limits). Everything that happens
 * after the start is recorded in the returned AgentRun instead of thrown.
 */
export async function runAgent(opts: RunAgentOptions): Promise<AgentRun> {
  const now = opts.now ?? Date.now;
  const limits: AgentLimits = { ...(opts.limits ?? NEUTRAL_LIMITS) };
  try {
    validateLimits(limits);
  } catch (err) {
    throw new AgentConfigError((err as Error).message);
  }
  const effort: Effort = opts.effort ?? 'high';
  const adapter = opts.adapter;
  const model = opts.model;
  const local = opts.local ?? adapter.config.local;
  const warnings: string[] = [];

  let workspace: string;
  try {
    workspace = realpathSync(opts.workspace);
    if (!statSync(workspace).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    throw new AgentConfigError(`Workspace ${opts.workspace} is not an accessible directory: ${(err as Error).message}`);
  }

  const priced = local || costForCall(model, emptyUsage(), opts.priceTable) !== null;
  if (!priced) {
    if (opts.allowUnpriced !== true) {
      throw new AgentConfigError(
        `Model "${model}" (provider "${adapter.config.id}") has no price in the price table, so the $${limits.maxCostUsd} cost cap ` +
          'cannot be enforced. Add a price entry for it to ~/.benchstick/prices.json (see src/pricing/overrides.ts for the format), ' +
          'or explicitly allow unpriced models (allowUnpriced) to run without a cost cap.',
      );
    }
    warnings.push(`Model "${model}" is unpriced: costUsd is null and the cost cap ($${limits.maxCostUsd}) was NOT enforced.`);
  }
  const enforceCost = priced;

  const pHash = promptHash(NEUTRAL_SYSTEM_PROMPT);
  const tHash = toolsHash();
  const lHash = limitsHash(limits);
  const cHash = configHash({ promptHash: pHash, toolsHash: tHash, limitsHash: lHash, effort });

  const bashEnv = scrubEnv(opts.env ?? process.env, [adapter.config.apiKeyEnv, ...(opts.keyEnvNames ?? [])]);
  const emit = (e: AgentEvent): void => {
    try {
      opts.onEvent?.(e);
    } catch {
      // A broken progress callback must not break the run.
    }
  };

  const startMs = now();
  const startedAt = new Date().toISOString();
  const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: opts.task }] }];
  const transcript: TranscriptMessage[] = [redactMessage(history[0] as ChatMessage)];
  const calls: AgentCallRecord[] = [];
  const responseModels = new Set<string>();
  let usage = emptyProviderUsage();
  let totalTokens = 0;
  let costUsd = 0;
  let providerCost: number | null = null;
  let lastCallCost = 0;
  let turns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let effortCalls = 0;
  let stopReason: AgentStopReason | null = null;
  let error: AgentRun['error'];

  while (stopReason === null) {
    // --- limits checked before every call ---------------------------------
    if (opts.signal?.aborted) {
      stopReason = 'aborted';
      break;
    }
    const elapsed = now() - startMs;
    if (elapsed >= limits.wallTimeMs) {
      stopReason = 'wall_time';
      break;
    }
    if (turns >= limits.maxTurns) {
      stopReason = 'max_turns';
      break;
    }
    if (totalTokens >= limits.maxTotalTokens) {
      stopReason = 'token_limit';
      break;
    }
    // Budget estimate for one more turn: the last call's cost (0 before the first call).
    if (enforceCost && (costUsd >= limits.maxCostUsd || costUsd + lastCallCost > limits.maxCostUsd)) {
      stopReason = 'cost_limit';
      break;
    }

    const turn = turns + 1;
    emit({ type: 'turn_start', turn });
    const req: ChatRequest = {
      model,
      system: NEUTRAL_SYSTEM_PROMPT,
      messages: history.slice(),
      tools: TOOL_SPECS.slice(),
      maxOutputTokens: limits.maxOutputTokensPerTurn,
      effort,
      timeoutMs: Math.max(1, limits.wallTimeMs - elapsed),
    };
    if (opts.signal) req.signal = opts.signal;

    const callStart = now();
    let res: ChatResponse;
    try {
      res = await withRetry(() => adapter.chat(req), {
        ...opts.retry,
        onRetry: (err, attempt, delayMs) => {
          emit({ type: 'retry', turn, attempt, delayMs, kind: err.kind });
          opts.retry?.onRetry?.(err, attempt, delayMs);
        },
      });
    } catch (err) {
      if (opts.signal?.aborted) {
        stopReason = 'aborted';
      } else if (err instanceof ProviderError) {
        stopReason = 'provider_error';
        error = { kind: err.kind, message: errorMessage(err), status: err.status };
      } else {
        stopReason = 'error';
        error = { kind: 'internal', message: errorMessage(err), status: null };
      }
      break;
    }
    turns = turn;

    // --- accounting --------------------------------------------------------
    usage = addProviderUsage(usage, res.usage);
    totalTokens += callTokens(res.usage);
    responseModels.add(res.responseModel);
    if (res.effortApplied) effortCalls++;
    let callCost: number | null;
    if (local) callCost = 0;
    else callCost = costForCall(model, res.usage, opts.priceTable);
    if (callCost !== null) {
      costUsd += callCost;
      lastCallCost = callCost;
    }
    if (res.providerCostUsd !== null) providerCost = (providerCost ?? 0) + res.providerCostUsd;
    calls.push({
      turn,
      stopReason: res.stopReason,
      rawStopReason: redactText(res.rawStopReason),
      responseModel: res.responseModel,
      requestId: res.requestId,
      usage: res.usage,
      costUsd: callCost,
      providerCostUsd: res.providerCostUsd,
      effortApplied: res.effortApplied,
      durationMs: now() - callStart,
    });
    emit({ type: 'response', turn, stopReason: res.stopReason, usage: res.usage, costUsd: callCost });

    // The whole assistant message, provider_state parts included, goes back to the model.
    const assistant: AssistantMessage = { role: 'assistant', content: res.message.content.slice() };
    history.push(assistant);
    transcript.push(redactMessage(assistant));

    if (res.stopReason === 'refusal') {
      stopReason = 'refusal';
      break;
    }
    const toolCallParts = assistant.content.filter((p): p is ToolCallPart => p.type === 'tool_call');
    if (toolCallParts.length === 0) {
      if (res.stopReason === 'max_tokens') {
        stopReason = 'max_tokens';
      } else {
        if (res.stopReason !== 'end_turn') {
          warnings.push(`Turn ${turn}: model stopped without tool calls (stop reason "${res.stopReason}" / "${redactText(res.rawStopReason)}").`);
        }
        stopReason = 'end_turn';
      }
      break;
    }

    // --- tools: in order, all results in ONE user message -------------------
    const results: ToolResultPart[] = [];
    for (const call of toolCallParts) {
      toolCalls++;
      emit({ type: 'tool_call', turn, name: call.name });
      const remaining = limits.wallTimeMs - (now() - startMs);
      const ctx: ToolContext = {
        workspace,
        limits,
        env: bashEnv,
        bashTimeoutMs: Math.max(1, Math.min(limits.bashTimeoutMs, remaining)),
      };
      if (opts.signal) ctx.signal = opts.signal;
      if (opts.bashWrap) ctx.bashWrap = opts.bashWrap;
      const r = await executeTool(call, ctx);
      if (r.isError) toolErrors++;
      emit({ type: 'tool_result', turn, name: call.name, isError: r.isError });
      results.push({ type: 'tool_result', callId: call.id, name: call.name, content: r.content, isError: r.isError });
    }
    const userMsg: UserMessage = { role: 'user', content: results };
    history.push(userMsg);
    transcript.push(redactMessage(userMsg));
  }

  const finalReason: AgentStopReason = stopReason ?? 'error';
  emit({ type: 'stop', reason: finalReason });

  if (providerCost !== null && enforceCost && !local && costUsd > 0) {
    const diff = Math.abs(providerCost - costUsd) / costUsd;
    if (diff > 0.25) {
      warnings.push(
        `Provider-reported cost $${providerCost.toFixed(4)} differs from the price-table cost $${costUsd.toFixed(4)} by ${(diff * 100).toFixed(0)}%; the price table may be out of date.`,
      );
    }
  }

  const endMs = now();
  const run: AgentRun = {
    id: opts.id ?? randomUUID(),
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    provider: adapter.config.id,
    company: companyOf(adapter, model),
    model,
    responseModels: [...responseModels].sort(),
    effort,
    effortApplied: turns === 0 || effortCalls === 0 ? 'none' : effortCalls === turns ? 'all' : 'some',
    promptVersion: AGENT_PROMPT_VERSION,
    promptHash: pHash,
    toolsHash: tHash,
    limits,
    limitsHash: lHash,
    configHash: cHash,
    workspace,
    taskHash: sha256Hex(opts.task),
    stopReason: finalReason,
    turns,
    usage,
    totalTokens,
    costUsd: enforceCost ? costUsd : null,
    providerReportedCostUsd: providerCost,
    local,
    toolCalls,
    toolErrors,
    warnings,
    calls,
    transcript,
  };
  if (error) run.error = error;
  return run;
}

/** sha256 of a stored (redacted) transcript, for tamper-evidence of saved runs. */
export function transcriptHash(t: TranscriptMessage[]): string {
  return hashValue(t);
}
