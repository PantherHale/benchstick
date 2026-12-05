/**
 * OpenAI Responses API adapter (raw HTTP, POST {baseUrl}/responses, non-streaming, store:false).
 *
 * Why Responses and not Chat Completions: reasoning models keep their reasoning across tool
 * turns only when the reasoning items are sent back, which Chat Completions cannot do. With
 * store:false we ask for `reasoning.encrypted_content` and echo those items back ourselves, so
 * nothing is kept server-side between requests and reasoning models are not handicapped.
 *
 * Maps:
 * - ChatRequest -> {model, instructions, input[], tools[{type:"function", name, description,
 *   parameters, strict:false}], max_output_tokens, store:false}; for reasoning models (see
 *   openaiIsReasoningModel) also include:["reasoning.encrypted_content"] and, when effort is
 *   given, reasoning:{effort}.
 * - User text -> {role:"user", content:[{type:"input_text"}]}; ToolResultPart ->
 *   {type:"function_call_output", call_id, output}. The API has no error flag on tool output,
 *   so error results are sent as "ERROR: <content>".
 * - Assistant text -> {type:"message", role:"assistant", content:[{type:"output_text"}]};
 *   ToolCallPart -> {type:"function_call", call_id, name, arguments (JSON string)};
 *   ProviderStatePart (provider "openai", same model) -> the original reasoning item, unchanged,
 *   at its original position. Other providers' / models' state is dropped.
 * - Output items message/function_call/reasoning -> TextPart/ToolCallPart/ProviderStatePart.
 * - Usage: input_tokens includes cached tokens, so inputTokens = input - cached.
 *
 * Honest limits:
 * - No streaming: long reasoning runs can hit the HTTP timeout (default 10 min).
 * - The reasoning-model list is a prefix heuristic; non-reasoning ids get effortApplied=false.
 * - Refusals come back as text plus stopReason "refusal" (the refusal text is kept as text).
 * - Built-in tools, images, files and annotations are not used or mapped.
 */
import { DEFAULT_TIMEOUT_MS, isObj, num, parseArguments, postJson, requireApiKey, safeMessage } from './http-json.ts';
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

/**
 * True for OpenAI reasoning models, which accept `reasoning: {effort}` and return reasoning
 * items: ids starting gpt-5, gpt-6, o1, o3, o4 or codex. Everything else (gpt-4.1, gpt-4o, ...)
 * gets no effort (effortApplied=false). A heuristic on the id prefix: a future non-reasoning
 * "gpt-5-something" would be misclassified and the API would reject the request (400).
 */
export function openaiIsReasoningModel(modelId: string): boolean {
  return /^(gpt-5|gpt-6|o1|o3|o4|codex)/.test(modelId.trim().toLowerCase());
}

type Item = Record<string, unknown>;

/** Build the wire `input` array. Exported for tests. */
export function toOpenAIInput(messages: ChatMessage[], model: string): Item[] {
  const out: Item[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      for (const p of m.content) {
        if (p.type === 'text') {
          out.push({ role: 'user', content: [{ type: 'input_text', text: p.text }] });
        } else {
          out.push({ type: 'function_call_output', call_id: p.callId, output: p.isError ? `ERROR: ${p.content}` : p.content });
        }
      }
    } else {
      for (const p of m.content) {
        if (p.type === 'text') {
          out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: p.text }] });
        } else if (p.type === 'tool_call') {
          out.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: p.rawArguments ?? JSON.stringify(p.arguments),
          });
        } else if (p.provider === 'openai' && p.model === model && isObj(p.data)) {
          // Reasoning item (with encrypted_content) echoed back unchanged, in place.
          out.push(p.data);
        }
        // provider_state from other providers / models: dropped.
      }
    }
  }
  return out;
}

function mapUsage(u: unknown): ProviderUsage {
  const usage = emptyProviderUsage();
  if (!isObj(u)) return usage;
  const input = num(u.input_tokens);
  const cached = isObj(u.input_tokens_details) ? num(u.input_tokens_details.cached_tokens) : 0;
  usage.inputTokens = Math.max(0, input - cached);
  usage.cacheReadTokens = cached;
  usage.outputTokens = num(u.output_tokens);
  usage.reasoningTokens = isObj(u.output_tokens_details) ? num(u.output_tokens_details.reasoning_tokens) : 0;
  return usage;
}

export function createOpenAIAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  return {
    config,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const key = requireApiKey(config, deps.env);
      const reasoning = openaiIsReasoningModel(req.model);
      const effortApplied = req.effort !== undefined && reasoning;
      const body: Record<string, unknown> = {
        model: req.model,
        instructions: req.system,
        input: toOpenAIInput(req.messages, req.model),
        max_output_tokens: req.maxOutputTokens,
        store: false,
      };
      if (req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          strict: false,
        }));
      }
      if (reasoning) body.include = ['reasoning.encrypted_content'];
      if (effortApplied) body.reasoning = { effort: req.effort };

      const headers: Record<string, string> = {};
      if (key !== null) headers.authorization = `Bearer ${key}`;

      const { json, headers: resHeaders } = await postJson({
        config,
        transport: deps.transport,
        url: `${config.baseUrl}/responses`,
        headers,
        body,
        timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(req.signal ? { signal: req.signal } : {}),
        secret: key,
      });

      if (!isObj(json)) throw new ProviderError(config.id, 'bad_response', 'response body is not a JSON object');
      if (isObj(json.error)) {
        const code = typeof json.error.code === 'string' ? ` (${safeMessage(json.error.code.slice(0, 80), key)})` : '';
        const msg = typeof json.error.message === 'string' ? `: ${safeMessage(json.error.message, key)}` : '';
        throw new ProviderError(config.id, 'bad_response', `response carries an error object despite a 2xx status${code}${msg}`);
      }
      if (!Array.isArray(json.output)) throw new ProviderError(config.id, 'bad_response', 'response has no output array');

      const message: AssistantMessage = { role: 'assistant', content: [] };
      let sawCall = false;
      let sawRefusal = false;
      for (const item of json.output as unknown[]) {
        if (!isObj(item)) continue;
        if (item.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content as unknown[]) {
            if (!isObj(part)) continue;
            if (part.type === 'output_text' && typeof part.text === 'string') {
              message.content.push({ type: 'text', text: part.text });
            } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
              message.content.push({ type: 'text', text: part.refusal });
              sawRefusal = true;
            }
          }
        } else if (item.type === 'function_call') {
          sawCall = true;
          const raw = typeof item.arguments === 'string' ? item.arguments : '';
          const parsed = parseArguments(raw);
          message.content.push({
            type: 'tool_call',
            id: typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : '',
            name: typeof item.name === 'string' ? item.name : '',
            arguments: parsed.args,
            ...(parsed.error !== undefined ? { argumentsError: parsed.error } : {}),
            rawArguments: raw,
          });
        } else if (item.type === 'reasoning') {
          message.content.push({ type: 'provider_state', provider: 'openai', model: req.model, data: item });
        }
      }

      const status = typeof json.status === 'string' ? json.status : 'unknown';
      const reason = isObj(json.incomplete_details) && typeof json.incomplete_details.reason === 'string' ? json.incomplete_details.reason : null;
      let stopReason: StopReason;
      let rawStopReason = status;
      if (status === 'completed') {
        stopReason = sawRefusal ? 'refusal' : sawCall ? 'tool_use' : 'end_turn';
      } else if (status === 'incomplete') {
        rawStopReason = `incomplete:${reason ?? 'unknown'}`;
        stopReason = reason === 'max_output_tokens' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'other';
      } else {
        stopReason = 'other';
      }

      return {
        message,
        stopReason,
        rawStopReason,
        usage: mapUsage(json.usage),
        providerCostUsd: null,
        responseModel: typeof json.model === 'string' ? json.model : req.model,
        requestId: resHeaders['x-request-id'] ?? (typeof json.id === 'string' ? json.id : null),
        effortApplied,
      };
    },
  };
}
