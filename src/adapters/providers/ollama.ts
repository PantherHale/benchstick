/**
 * Ollama native chat adapter (POST {baseUrl}/api/chat, stream:false).
 *
 * Maps:
 * - system -> {role:'system'}; user text -> {role:'user'}; assistant ->
 *   {role:'assistant', content, tool_calls:[{function:{name, arguments}}]}
 *   (arguments as an object); tool results -> {role:'tool', content,
 *   tool_name} ("ERROR: " prefix when isError: Ollama has no error flag).
 * - maxOutputTokens -> options.num_predict.
 * - effort -> `think: 'low'|'medium'|'high'` only for gpt-oss models (the
 *   only family documented to take levels); other models get nothing and
 *   effortApplied=false (thinking-capable models keep their own default).
 * - usage: prompt_eval_count -> inputTokens, eval_count -> outputTokens. No
 *   cache fields (Ollama reports none; its KV-cache reuse is not exposed).
 *
 * Honest limits:
 * - Ollama tool calls carry no ids: ids are synthesized locally and results
 *   are matched back by tool name only.
 * - Tool-call arguments normally arrive as an object; some model templates
 *   produce a JSON string, which is parsed (both are handled).
 * - `message.thinking` is kept as a ProviderStatePart but NOT echoed back.
 * - eval_count may or may not include thinking tokens depending on the
 *   Ollama version; reasoningTokens is left 0 (not reported separately).
 * - Usage counts are omitted by Ollama when the prompt was fully cached; they
 *   then read as 0.
 */
import { isObj, num, parseArguments, postJson, requireApiKey, safeMessage } from './http-json.ts';
import {
  ProviderError,
  emptyProviderUsage,
  type AdapterDeps,
  type AssistantMessage,
  type ChatRequest,
  type ChatResponse,
  type Effort,
  type ProviderAdapter,
  type ProviderConfig,
  type StopReason,
  type ToolCallPart,
} from './types.ts';

/**
 * Effort -> Ollama `think` value, or null when not applied. Only gpt-oss
 * accepts levels ("low" | "medium" | "high"); other thinking models take a
 * boolean, which cannot express a level, so we leave them alone.
 */
export function ollamaThink(model: string, effort: Effort): Effort | null {
  const m = model.toLowerCase();
  return /(^|\/)gpt-oss([:\-]|$)/.test(m) ? effort : null;
}

export function buildOllamaBody(req: ChatRequest): { body: Record<string, unknown>; effortApplied: boolean } {
  const messages: Array<Record<string, unknown>> = [];
  if (req.system !== '') messages.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.role === 'user') {
      const texts: string[] = [];
      for (const p of m.content) {
        if (p.type === 'tool_result') {
          messages.push({ role: 'tool', content: p.isError ? `ERROR: ${p.content}` : p.content, tool_name: p.name });
        } else texts.push(p.text);
      }
      if (texts.length > 0) messages.push({ role: 'user', content: texts.join('\n') });
      continue;
    }
    const texts: string[] = [];
    const toolCalls: unknown[] = [];
    for (const p of m.content) {
      if (p.type === 'text') texts.push(p.text);
      else if (p.type === 'tool_call') toolCalls.push({ function: { name: p.name, arguments: p.arguments } });
    }
    const msg: Record<string, unknown> = { role: 'assistant', content: texts.join('') };
    if (toolCalls.length > 0) msg.tool_calls = toolCalls;
    messages.push(msg);
  }
  const body: Record<string, unknown> = { model: req.model, messages };
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
  body.stream = false;
  body.options = { num_predict: req.maxOutputTokens };
  let effortApplied = false;
  if (req.effort) {
    const think = ollamaThink(req.model, req.effort);
    if (think) {
      body.think = think;
      effortApplied = true;
    }
  }
  return { body, effortApplied };
}

export function createOllamaAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  let counter = 0;
  const newId = deps.newId ?? (() => `call_${++counter}`);
  return {
    config,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const key = requireApiKey(config, deps.env);
      const { body, effortApplied } = buildOllamaBody(req);
      const headers: Record<string, string> = {};
      if (key !== null) headers.authorization = `Bearer ${key}`;
      const { json } = await postJson({
        config,
        transport: deps.transport,
        url: `${config.baseUrl}/api/chat`,
        headers,
        body,
        secret: key,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return parseOllamaResponse(config, req, json, key, newId, effortApplied);
    },
  };
}

function bad(config: ProviderConfig, msg: string, key: string | null): ProviderError {
  return new ProviderError(config.id, 'bad_response', safeMessage(msg, key));
}

function parseOllamaResponse(
  config: ProviderConfig,
  req: ChatRequest,
  json: unknown,
  key: string | null,
  newId: () => string,
  effortApplied: boolean,
): ChatResponse {
  if (!isObj(json)) throw bad(config, 'response is not a JSON object', key);
  if (json.error !== undefined && json.error !== null) {
    const msg = typeof json.error === 'string' ? json.error : JSON.stringify(json.error);
    throw bad(config, `error in 200 response: ${msg}`, key);
  }
  if (!isObj(json.message)) throw bad(config, 'response has no message', key);
  const msg = json.message;

  const content: AssistantMessage['content'] = [];
  if (typeof msg.thinking === 'string' && msg.thinking !== '') {
    content.push({ type: 'provider_state', provider: 'ollama', model: req.model, data: { thinking: msg.thinking } });
  }
  if (typeof msg.content === 'string' && msg.content !== '') content.push({ type: 'text', text: msg.content });
  let calls = 0;
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isObj(tc) || !isObj(tc.function)) continue;
      const fn = tc.function;
      const part: ToolCallPart = {
        type: 'tool_call',
        id: typeof tc.id === 'string' && tc.id !== '' ? tc.id : newId(),
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments: {},
      };
      if (isObj(fn.arguments)) part.arguments = fn.arguments;
      else if (typeof fn.arguments === 'string') {
        const parsed = parseArguments(fn.arguments);
        part.arguments = parsed.args;
        part.rawArguments = fn.arguments;
        if (parsed.error) part.argumentsError = parsed.error;
      } else if (fn.arguments !== undefined && fn.arguments !== null) {
        part.argumentsError = 'arguments are not a JSON object';
      }
      content.push(part);
      calls++;
    }
  }

  const raw = typeof json.done_reason === 'string' ? json.done_reason : '';
  let stopReason: StopReason;
  if (raw === 'stop') stopReason = calls > 0 ? 'tool_use' : 'end_turn';
  else if (raw === 'length') stopReason = 'max_tokens';
  else stopReason = 'other';

  const usage = emptyProviderUsage();
  usage.inputTokens = num(json.prompt_eval_count);
  usage.outputTokens = num(json.eval_count);

  return {
    message: { role: 'assistant', content },
    stopReason,
    rawStopReason: raw,
    usage,
    providerCostUsd: null,
    responseModel: typeof json.model === 'string' ? json.model : req.model,
    requestId: null,
    effortApplied,
  };
}
