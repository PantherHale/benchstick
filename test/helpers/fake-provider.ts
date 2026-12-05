/**
 * Scripted ProviderAdapter for agent tests: returns queued ChatResponses in
 * order (or throws queued ProviderErrors) and records a deep copy of every
 * ChatRequest it receives. No network.
 */
import type {
  AssistantMessage,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderConfig,
  ProviderUsage,
  StopReason,
  ToolCallPart,
} from '../../src/adapters/providers/types.ts';
import { ProviderError, emptyProviderUsage } from '../../src/adapters/providers/types.ts';

export type ScriptStep = ChatResponse | ProviderError | ((req: ChatRequest) => ChatResponse | Promise<ChatResponse>);

export interface FakeProvider {
  adapter: ProviderAdapter;
  /** Deep copies of the requests received (signal omitted). */
  requests: ChatRequest[];
  pending(): number;
}

export function fakeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'fakeprov',
    kind: 'openai-compatible',
    displayName: 'Fake Provider',
    baseUrl: 'https://fake.invalid/v1',
    apiKeyEnv: 'FAKEPROV_KEY',
    company: 'fakeco',
    local: false,
    source: 'builtin',
    ...overrides,
  };
}

export function fakeProvider(script: ScriptStep[], config: Partial<ProviderConfig> = {}): FakeProvider {
  const queue = script.slice();
  const requests: ChatRequest[] = [];
  const cfg = fakeConfig(config);
  const adapter: ProviderAdapter = {
    config: cfg,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const { signal: _signal, ...rest } = req;
      requests.push(structuredClone(rest));
      const step = queue.shift();
      if (step === undefined) throw new Error('fake provider: script exhausted');
      if (step instanceof ProviderError) throw step;
      if (typeof step === 'function') return step(req);
      return structuredClone(step);
    },
  };
  return { adapter, requests, pending: () => queue.length };
}

export function usage(input: number, output: number, extra: Partial<ProviderUsage> = {}): ProviderUsage {
  return { ...emptyProviderUsage(), inputTokens: input, outputTokens: output, ...extra };
}

export interface ResponseOpts {
  stopReason?: StopReason;
  usage?: ProviderUsage;
  responseModel?: string;
  providerCostUsd?: number | null;
  effortApplied?: boolean;
}

export function response(content: AssistantMessage['content'], o: ResponseOpts = {}): ChatResponse {
  const hasCalls = content.some((p) => p.type === 'tool_call');
  return {
    message: { role: 'assistant', content },
    stopReason: o.stopReason ?? (hasCalls ? 'tool_use' : 'end_turn'),
    rawStopReason: o.stopReason ?? (hasCalls ? 'tool_use' : 'end_turn'),
    usage: o.usage ?? usage(100, 10),
    providerCostUsd: o.providerCostUsd ?? null,
    responseModel: o.responseModel ?? 'fake-model',
    requestId: 'req_1',
    effortApplied: o.effortApplied ?? true,
  };
}

export function textResponse(text: string, o: ResponseOpts = {}): ChatResponse {
  return response([{ type: 'text', text }], o);
}

export function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCallPart {
  return { type: 'tool_call', id, name, arguments: args };
}

export function toolResponse(calls: ToolCallPart[], o: ResponseOpts = {}): ChatResponse {
  return response(calls, o);
}
