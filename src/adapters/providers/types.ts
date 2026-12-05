/**
 * Provider adapter contract: one normalized chat-with-tools interface over
 * every model API (Anthropic Messages, OpenAI Responses, Gemini
 * generateContent, OpenAI-compatible Chat Completions, Ollama /api/chat).
 *
 * Adapters do no network I/O of their own: they get an HttpTransport
 * (src/net/http.ts in production, fakes in tests). They read API keys from
 * the environment object they are given, at call time, and never store,
 * log or return them.
 *
 * Usage convention (matches src/types.ts Usage, so src/pricing/cost.ts can
 * price any provider):
 * - inputTokens     = UNCACHED input tokens (providers that report a total
 *                     including cached tokens are converted).
 * - cacheReadTokens = input tokens served from cache.
 * - cacheWrite*     = cache writes (Anthropic only; 0 elsewhere).
 * - outputTokens    = ALL billed output tokens, reasoning/thinking included.
 * - reasoningTokens = the reasoning part of outputTokens, informational only.
 */
import type { Usage } from '../../types.ts';

/** Which wire protocol an adapter speaks. */
export type ProviderKind = 'anthropic' | 'openai' | 'google' | 'openai-compatible' | 'ollama';

export interface ProviderConfig {
  /** Short id used on the command line: "anthropic", "openai", "xai", "openrouter", "ollama", ... */
  id: string;
  kind: ProviderKind;
  displayName: string;
  /** Base URL WITHOUT trailing slash, e.g. "https://api.openai.com/v1". */
  baseUrl: string;
  /** Name of the environment variable holding the API key; null = no key (local servers). */
  apiKeyEnv: string | null;
  /**
   * The company whose models this provider serves, for neutrality checks
   * (P4: a model never judges its own company). Routers serve many companies:
   * their models' company comes from the model id prefix ("openai/gpt-x").
   */
  company: string;
  /** True for providers that run on the user's machine (Ollama, LM Studio...): cost 0, no key. */
  local: boolean;
  /** True when the router passes many companies' models ("openai/gpt-x"). */
  router?: boolean;
  /** Where the config came from. */
  source: 'builtin' | 'user';
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. Keep it simple: object/string/integer/boolean. */
  parameters: Record<string, unknown>;
}

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ToolCallPart {
  type: 'tool_call';
  /** Provider call id (synthesized when the provider has none, e.g. Gemini, Ollama). */
  id: string;
  name: string;
  /** Parsed arguments. {} when they could not be parsed (see argumentsError). */
  arguments: Record<string, unknown>;
  /** Set when the model produced arguments that are not a JSON object. */
  argumentsError?: string;
  /** Raw arguments text as received, when the provider sends a string. */
  rawArguments?: string;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  /** Tool name (Gemini and Ollama match results by name). */
  name: string;
  content: string;
  isError: boolean;
}

/**
 * Provider-private state that must be sent back on the next request to keep
 * the model's reasoning (Anthropic thinking blocks with signatures, OpenAI
 * reasoning items, Gemini thought signatures). Opaque to everything but the
 * adapter that produced it. Adapters echo back only parts whose `provider`
 * equals their own kind AND whose `model` equals the request model; others
 * are dropped.
 */
export interface ProviderStatePart {
  type: 'provider_state';
  provider: ProviderKind;
  model: string;
  data: unknown;
}

export interface UserMessage {
  role: 'user';
  content: Array<TextPart | ToolResultPart>;
}

export interface AssistantMessage {
  role: 'assistant';
  content: Array<TextPart | ToolCallPart | ProviderStatePart>;
}

export type ChatMessage = UserMessage | AssistantMessage;

/**
 * One reasoning-effort level for every model. Adapters map it to the
 * provider's own knob when the model has one and report whether they did
 * (`ChatResponse.effortApplied`).
 */
export type Effort = 'low' | 'medium' | 'high';

export interface ChatRequest {
  /** Model id as the provider expects it (no "provider:" prefix). */
  model: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  effort?: Effort;
  /** Per-request timeout; adapters default to 10 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface ProviderUsage extends Usage {
  reasoningTokens: number;
}

export interface ChatResponse {
  message: AssistantMessage;
  stopReason: StopReason;
  /** The provider's own stop/finish reason string, for diagnostics. */
  rawStopReason: string;
  usage: ProviderUsage;
  /** Cost the provider itself reported (OpenRouter `usage.cost`), else null. */
  providerCostUsd: number | null;
  /** Model id the provider says served the request (may differ from the requested alias). */
  responseModel: string;
  /** Provider request id header/body field, for support tickets. Never secret. */
  requestId: string | null;
  /** Whether `effort` was sent to the provider (false when the model has no such knob). */
  effortApplied: boolean;
}

export interface ProviderAdapter {
  readonly config: ProviderConfig;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

export type ProviderErrorKind =
  | 'missing_key'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'bad_request'
  | 'rate_limit'
  | 'overloaded'
  | 'server'
  | 'timeout'
  | 'network'
  | 'offline'
  | 'policy'
  | 'bad_response';

export class ProviderError extends Error {
  readonly provider: string;
  readonly kind: ProviderErrorKind;
  readonly status: number | null;
  readonly retryable: boolean;
  /** From retry-after / retry-after-ms headers, when present. */
  readonly retryAfterMs: number | null;
  constructor(
    provider: string,
    kind: ProviderErrorKind,
    message: string,
    opts: { status?: number | null; retryable?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(`[${provider}] ${message}`);
    this.name = 'ProviderError';
    this.provider = provider;
    this.kind = kind;
    this.status = opts.status ?? null;
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

/** Dependencies an adapter needs. Everything injectable for tests. */
export interface AdapterDeps {
  transport: import('../../net/http.ts').HttpTransport;
  /** Environment to read API keys from (default process.env at the call site). */
  env: Readonly<Record<string, string | undefined>>;
  /** Used to synthesize tool-call ids when a provider has none. */
  newId?: () => string;
}

export function emptyProviderUsage(): ProviderUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  };
}
