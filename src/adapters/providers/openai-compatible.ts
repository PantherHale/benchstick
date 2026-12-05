/**
 * OpenAI-compatible Chat Completions adapter (xAI, OpenRouter, DeepSeek,
 * Mistral, Moonshot, LM Studio, vLLM, and any user-configured endpoint).
 *
 * Maps:
 * - ChatRequest -> POST {baseUrl}/chat/completions with
 *   `authorization: Bearer <key>` when the provider has a key env (none for
 *   keyless local servers).
 * - system -> a leading {role:'system'} message; ToolCallParts -> assistant
 *   `tool_calls` (raw argument text echoed back unchanged when we have it);
 *   ToolResultParts -> {role:'tool', tool_call_id, content}. Chat Completions
 *   has no error flag on tool results, so failed results are sent as
 *   "ERROR: <content>".
 * - effort: NOT sent to generic endpoints (parameters differ and some, e.g.
 *   xAI grok-4, reject `reasoning_effort`), so effortApplied=false. On a
 *   router (OpenRouter) `reasoning: {effort}` is sent, which OpenRouter
 *   normalizes per model, plus `usage: {include: true}` so the response
 *   carries `usage.cost` (-> providerCostUsd).
 * - usage: prompt_tokens includes cached tokens (OpenAI-style
 *   prompt_tokens_details.cached_tokens, or DeepSeek's
 *   prompt_cache_hit_tokens), converted to uncached input + cache reads.
 *
 * Honest limits:
 * - Reasoning text (`reasoning_content` / `reasoning`) is kept as a
 *   ProviderStatePart for the record but is NOT echoed back: several
 *   endpoints reject it in input. Endpoints that want it back within a
 *   tool-calling turn (e.g. some DeepSeek thinking modes) lose that context.
 * - OpenRouter's optional HTTP-Referer / X-Title attribution headers are
 *   never sent: they would tell OpenRouter (and its public rankings) which
 *   app/site the user runs, which a private benchmark should not disclose.
 * - No streaming, no multimodal input, only function tools.
 * - Cache-write tokens are not reported by these APIs; cacheWrite* stay 0.
 */
import { isObj, num, parseArguments, postJson, requireApiKey, safeMessage } from './http-json.ts';
import {
  ProviderError,
  emptyProviderUsage,
  type AdapterDeps,
  type AssistantMessage,
  type ChatRequest,
  type ChatResponse,
  type ProviderAdapter,
  type ProviderConfig,
  type StopReason,
  type ToolCallPart,
} from './types.ts';

export function buildOpenAICompatibleBody(config: ProviderConfig, req: ChatRequest): { body: Record<string, unknown>; effortApplied: boolean } {
  const messages: Array<Record<string, unknown>> = [];
  if (req.system !== '') messages.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.role === 'user') {
      // Tool results first: they must directly follow the assistant tool_calls.
      const texts: string[] = [];
      for (const p of m.content) {
        if (p.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: p.callId, content: p.isError ? `ERROR: ${p.content}` : p.content });
        } else texts.push(p.text);
      }
      if (texts.length > 0) messages.push({ role: 'user', content: texts.join('\n') });
      continue;
    }
    const texts: string[] = [];
    const toolCalls: unknown[] = [];
    for (const p of m.content) {
      if (p.type === 'text') texts.push(p.text);
      else if (p.type === 'tool_call') {
        toolCalls.push({
          id: p.id,
          type: 'function',
          function: { name: p.name, arguments: p.rawArguments ?? JSON.stringify(p.arguments) },
        });
      }
      // provider_state (reasoning text) is deliberately not echoed back.
    }
    const msg: Record<string, unknown> = { role: 'assistant', content: texts.length > 0 ? texts.join('') : null };
    if (toolCalls.length > 0) msg.tool_calls = toolCalls;
    if (texts.length === 0 && toolCalls.length === 0) msg.content = '';
    messages.push(msg);
  }
  const body: Record<string, unknown> = { model: req.model, messages };
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
  body.max_tokens = req.maxOutputTokens;
  let effortApplied = false;
  if (config.router) {
    if (req.effort) {
      body.reasoning = { effort: req.effort };
      effortApplied = true;
    }
    body.usage = { include: true };
  }
  return { body, effortApplied };
}

export function createOpenAICompatibleAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  let counter = 0;
  const newId = deps.newId ?? (() => `call_${++counter}`);
  return {
    config,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const key = requireApiKey(config, deps.env);
      const { body, effortApplied } = buildOpenAICompatibleBody(config, req);
      const headers: Record<string, string> = {};
      if (key !== null) headers.authorization = `Bearer ${key}`;
      const { json, headers: resHeaders } = await postJson({
        config,
        transport: deps.transport,
        url: `${config.baseUrl}/chat/completions`,
        headers,
        body,
        secret: key,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return parseResponse(config, req, json, resHeaders, key, newId, effortApplied);
    },
  };
}

function bad(config: ProviderConfig, msg: string, key: string | null): ProviderError {
  return new ProviderError(config.id, 'bad_response', safeMessage(msg, key));
}

function parseResponse(
  config: ProviderConfig,
  req: ChatRequest,
  json: unknown,
  resHeaders: Record<string, string>,
  key: string | null,
  newId: () => string,
  effortApplied: boolean,
): ChatResponse {
  if (!isObj(json)) throw bad(config, 'response is not a JSON object', key);
  if (json.error !== undefined && json.error !== null) {
    const e = json.error;
    const msg = isObj(e) && typeof e.message === 'string' ? e.message : typeof e === 'string' ? e : JSON.stringify(e);
    throw bad(config, `error in 200 response: ${msg}`, key);
  }
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const choice = choices[0];
  if (!isObj(choice) || !isObj(choice.message)) throw bad(config, 'response has no choices[0].message', key);
  const msg = choice.message;

  const content: AssistantMessage['content'] = [];
  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : null;
  if (reasoning !== null && reasoning !== '') {
    content.push({ type: 'provider_state', provider: 'openai-compatible', model: req.model, data: { reasoning_content: reasoning } });
  }
  if (typeof msg.content === 'string' && msg.content !== '') content.push({ type: 'text', text: msg.content });
  let calls = 0;
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isObj(tc) || !isObj(tc.function)) continue;
      const fn = tc.function;
      const name = typeof fn.name === 'string' ? fn.name : '';
      const part: ToolCallPart = { type: 'tool_call', id: typeof tc.id === 'string' && tc.id !== '' ? tc.id : newId(), name, arguments: {} };
      if (typeof fn.arguments === 'string') {
        const parsed = parseArguments(fn.arguments);
        part.arguments = parsed.args;
        part.rawArguments = fn.arguments;
        if (parsed.error) part.argumentsError = parsed.error;
      } else if (isObj(fn.arguments)) {
        part.arguments = fn.arguments;
      }
      content.push(part);
      calls++;
    }
  }

  const raw = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
  let stopReason: StopReason;
  if (raw === 'stop') stopReason = calls > 0 ? 'tool_use' : 'end_turn';
  else if (raw === 'tool_calls' || raw === 'function_call') stopReason = 'tool_use';
  else if (raw === 'length') stopReason = 'max_tokens';
  else if (raw === 'content_filter') stopReason = 'refusal';
  else stopReason = 'other';

  const usage = emptyProviderUsage();
  const u = isObj(json.usage) ? json.usage : {};
  const ptd = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const ctd = isObj(u.completion_tokens_details) ? u.completion_tokens_details : {};
  const cached = typeof ptd.cached_tokens === 'number' ? num(ptd.cached_tokens) : num(u.prompt_cache_hit_tokens);
  usage.inputTokens = Math.max(0, num(u.prompt_tokens) - cached);
  usage.cacheReadTokens = cached;
  usage.outputTokens = num(u.completion_tokens);
  usage.reasoningTokens = num(ctd.reasoning_tokens);
  const providerCostUsd = typeof u.cost === 'number' && Number.isFinite(u.cost) ? u.cost : null;

  const requestId = typeof json.id === 'string' ? json.id : (resHeaders['x-request-id'] ?? null);
  return {
    message: { role: 'assistant', content },
    stopReason,
    rawStopReason: raw,
    usage,
    providerCostUsd,
    responseModel: typeof json.model === 'string' ? json.model : req.model,
    requestId,
    effortApplied,
  };
}
