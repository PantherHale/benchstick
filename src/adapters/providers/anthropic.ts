/**
 * Anthropic Messages API adapter (raw HTTP, POST {baseUrl}/messages, non-streaming).
 *
 * Maps:
 * - ChatRequest -> {model, max_tokens, system, messages, tools[{name, description, input_schema}]}
 *   with headers x-api-key + anthropic-version: 2023-06-01.
 * - Effort -> thinking {type:"adaptive"} + output_config {effort} only on models that take
 *   adaptive thinking (see anthropicEffortSupport). Never sends budget_tokens, temperature,
 *   top_p, top_k or tool_choice (tool_choice is left to the API default, "auto").
 * - Our ToolResultParts -> tool_result blocks (one user message per input user message, order kept).
 * - Our ProviderStateParts (provider "anthropic", same model) -> the original thinking /
 *   redacted_thinking block, byte-for-byte as received, at its original position.
 * - Response content blocks -> TextPart / ToolCallPart / ProviderStatePart in order;
 *   stop_reason and usage (incl. 5m/1h cache-write breakdown) -> normalized fields.
 *
 * Honest limits:
 * - No streaming: very large max_tokens values can hit the HTTP timeout (default 10 min).
 * - Older models (Haiku 4.5, Sonnet/Opus 4.5 and earlier, claude-3*) get no thinking at all,
 *   so effortApplied=false for them even though some had budget_tokens or effort knobs.
 * - The model list in anthropicEffortSupport is hand-maintained; an unknown future model id
 *   gets no effort (reported honestly via effortApplied=false).
 * - Only text and tool blocks are mapped; server tools, citations, images are not used here.
 *   Unknown response block types are dropped.
 * - reasoningTokens is 0: Anthropic bills thinking inside output_tokens without a breakdown.
 */
import { DEFAULT_TIMEOUT_MS, isObj, num, postJson, requireApiKey } from './http-json.ts';
import {
  ProviderError,
  emptyProviderUsage,
  type AdapterDeps,
  type AssistantMessage,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ProviderAdapter,
  type ProviderConfig,
  type ProviderUsage,
  type StopReason,
} from './types.ts';

export const ANTHROPIC_VERSION = '2023-06-01';

/** Models that take thinking {type:"adaptive"} + output_config.effort (ids after date-suffix stripping). */
const ADAPTIVE_MODELS = new Set([
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
]);

/**
 * Which effort knob a model accepts.
 * - 'adaptive': send thinking {type:"adaptive"} + output_config {effort}. These are the current
 *   models (Opus 5.5 / Sonnet 5.5 / Haiku 5.5, Fable and Mythos 5.x, Opus 5, Opus 4.6-4.8,
 *   Sonnet 5, Sonnet 4.6). budget_tokens is rejected (400) on several of them, and Opus 5.5
 *   cannot disable thinking, so adaptive + effort is the one knob that works across all of them.
 * - 'none': older models (Haiku 4.5, Sonnet 4.5, Opus 4.5 and earlier, claude-3*) and unknown
 *   ids. We send neither thinking nor effort, to keep the comparison simple and honest.
 * Date suffixes ("-20251001") and Vertex-style "@date" suffixes are stripped before matching.
 */
export function anthropicEffortSupport(modelId: string): 'adaptive' | 'none' {
  const id = modelId
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/-\d{8}$/, '');
  if (ADAPTIVE_MODELS.has(id)) return 'adaptive';
  if (/^claude-(fable|mythos)-5(-\d+)?$/.test(id)) return 'adaptive';
  return 'none';
}

type Block = Record<string, unknown>;

/** Build the wire `messages` array. Exported for tests. */
export function toAnthropicMessages(messages: ChatMessage[], model: string): Array<{ role: 'user' | 'assistant'; content: Block[] }> {
  const out: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  for (const m of messages) {
    const content: Block[] = [];
    if (m.role === 'user') {
      for (const p of m.content) {
        if (p.type === 'text') content.push({ type: 'text', text: p.text });
        else content.push({ type: 'tool_result', tool_use_id: p.callId, content: p.content, is_error: p.isError });
      }
    } else {
      for (const p of m.content) {
        if (p.type === 'text') content.push({ type: 'text', text: p.text });
        else if (p.type === 'tool_call') content.push({ type: 'tool_use', id: p.id, name: p.name, input: p.arguments });
        else if (p.provider === 'anthropic' && p.model === model && isObj(p.data)) {
          // Passed back exactly as received (signature included), in place.
          content.push(p.data);
        }
        // provider_state from other providers / models: dropped.
      }
    }
    if (content.length > 0) out.push({ role: m.role, content });
  }
  return out;
}

function mapStop(raw: string): StopReason {
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function mapUsage(u: unknown): ProviderUsage {
  const usage = emptyProviderUsage();
  if (!isObj(u)) return usage;
  usage.inputTokens = num(u.input_tokens);
  usage.outputTokens = num(u.output_tokens);
  usage.cacheReadTokens = num(u.cache_read_input_tokens);
  usage.cacheWriteTokens = num(u.cache_creation_input_tokens);
  if (isObj(u.cache_creation)) {
    usage.cacheWrite5mTokens = num(u.cache_creation.ephemeral_5m_input_tokens);
    usage.cacheWrite1hTokens = num(u.cache_creation.ephemeral_1h_input_tokens);
  }
  usage.reasoningTokens = 0;
  return usage;
}

export function createAnthropicAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  return {
    config,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const key = requireApiKey(config, deps.env);
      const effortApplied = req.effort !== undefined && anthropicEffortSupport(req.model) === 'adaptive';
      const body: Record<string, unknown> = {
        model: req.model,
        max_tokens: req.maxOutputTokens,
        system: req.system,
        messages: toAnthropicMessages(req.messages, req.model),
      };
      if (req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      }
      if (effortApplied) {
        body.thinking = { type: 'adaptive' };
        body.output_config = { effort: req.effort };
      }
      const headers: Record<string, string> = { 'anthropic-version': ANTHROPIC_VERSION };
      if (key !== null) headers['x-api-key'] = key;

      const { json, headers: resHeaders } = await postJson({
        config,
        transport: deps.transport,
        url: `${config.baseUrl}/messages`,
        headers,
        body,
        timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(req.signal ? { signal: req.signal } : {}),
        secret: key,
      });

      if (!isObj(json)) throw new ProviderError(config.id, 'bad_response', 'response body is not a JSON object');
      if (json.type === 'error' || isObj(json.error)) {
        throw new ProviderError(config.id, 'bad_response', 'response body is an error object despite a 2xx status');
      }
      if (!Array.isArray(json.content)) throw new ProviderError(config.id, 'bad_response', 'response has no content array');

      const message: AssistantMessage = { role: 'assistant', content: [] };
      for (const b of json.content as unknown[]) {
        if (!isObj(b)) continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          message.content.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool_use') {
          message.content.push({
            type: 'tool_call',
            id: typeof b.id === 'string' ? b.id : '',
            name: typeof b.name === 'string' ? b.name : '',
            arguments: isObj(b.input) ? b.input : {},
            ...(isObj(b.input) ? {} : { argumentsError: 'tool_use input is not a JSON object' }),
          });
        } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
          message.content.push({ type: 'provider_state', provider: 'anthropic', model: req.model, data: b });
        }
      }

      const rawStop = typeof json.stop_reason === 'string' ? json.stop_reason : 'unknown';
      const requestId = resHeaders['request-id'] ?? (typeof json.id === 'string' ? json.id : null);
      return {
        message,
        stopReason: mapStop(rawStop),
        rawStopReason: rawStop,
        usage: mapUsage(json.usage),
        providerCostUsd: null,
        responseModel: typeof json.model === 'string' ? json.model : req.model,
        requestId,
        effortApplied,
      };
    },
  };
}
