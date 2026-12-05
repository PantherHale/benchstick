/**
 * Google Gemini API adapter (generateContent, non-streaming).
 *
 * Maps:
 * - ChatRequest -> POST {baseUrl}/models/{model}:generateContent with the key
 *   in the `x-goog-api-key` header (never in the URL query, so it cannot leak
 *   through URL logging or error text).
 * - system -> systemInstruction; user/assistant -> contents with role
 *   'user'/'model'; ToolSpec -> tools[0].functionDeclarations; tool results ->
 *   functionResponse parts in a 'user' content, matched by function name (and
 *   by id when Gemini gave the call a real id).
 * - effort -> generationConfig.thinkingConfig (see googleThinkingConfig).
 * - Thought signatures: Gemini 3 attaches `thoughtSignature` to parts and
 *   requires them back on the same part. The adapter stores the ORIGINAL
 *   candidate parts of every assistant turn in one ProviderStatePart and, when
 *   that turn is re-sent to the same model, sends those parts verbatim. For a
 *   different model the turn is rebuilt from Text/ToolCall parts (signatures
 *   are model-specific and dropped).
 * - usage: promptTokenCount includes cached tokens, so uncached input =
 *   promptTokenCount + toolUsePromptTokenCount - cachedContentTokenCount;
 *   thoughtsTokenCount is billed as output and added to outputTokens.
 *
 * Honest limits:
 * - No streaming, no multimodal parts, no code execution / grounding tools.
 * - Gemini function calls usually carry no id; ids are synthesized locally
 *   and are NOT sent back (results match by name). Two parallel calls to the
 *   same function therefore rely on Gemini's ordering, as in Google's docs.
 * - The effort mapping is a best guess from public docs (see below); other
 *   model families (gemini-2.0, gemma...) get no thinking config.
 * - Verbatim echo trusts that the stored parts are still valid for the API;
 *   they come from the API itself, so they should be.
 */
import { isObj, num, postJson, requireApiKey, safeMessage } from './http-json.ts';
import {
  ProviderError,
  emptyProviderUsage,
  type AdapterDeps,
  type AssistantMessage,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type Effort,
  type ProviderAdapter,
  type ProviderConfig,
  type ProviderStatePart,
  type StopReason,
  type TextPart,
  type ToolCallPart,
} from './types.ts';

/** Model id without a leading "models/". */
export function normalizeGeminiModel(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

/**
 * Effort -> Gemini thinkingConfig, or null when not applied.
 *
 * - gemini-3*: `thinkingLevel`. Gemini 3 Pro documents only 'low' | 'high';
 *   Gemini 3 Flash also accepts 'medium'. So medium -> 'medium' for ids that
 *   contain "flash", else 'high' (the closer of the two Pro levels to the
 *   default). low -> 'low', high -> 'high'. UNVERIFIED offline: whether newer
 *   Pro variants accept 'medium' too.
 * - gemini-2.5*: `thinkingBudget` tokens: low 1024 / medium 8192 / high 24576.
 *   24576 is the documented Flash maximum; Pro allows up to 32768, so high is
 *   slightly conservative for Pro.
 * - anything else: null (no thinking knob we can rely on).
 */
export function googleThinkingConfig(model: string, effort: Effort): Record<string, unknown> | null {
  const m = normalizeGeminiModel(model).toLowerCase();
  if (m.startsWith('gemini-3')) {
    const level = effort === 'low' ? 'low' : effort === 'high' ? 'high' : m.includes('flash') ? 'medium' : 'high';
    return { thinkingLevel: level };
  }
  if (m.startsWith('gemini-2.5')) {
    const budget = effort === 'low' ? 1024 : effort === 'medium' ? 8192 : 24576;
    return { thinkingBudget: budget };
  }
  return null;
}

const REFUSAL_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);

interface GoogleStateData {
  parts: unknown[];
}

function stateParts(part: ProviderStatePart, model: string): unknown[] | null {
  if (part.provider !== 'google' || part.model !== model) return null;
  const d = part.data as Partial<GoogleStateData> | null | undefined;
  return d && Array.isArray(d.parts) ? d.parts : null;
}

/** Call ids that Gemini itself produced (seen as functionCall.id in stored response parts). */
function realCallIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const p of m.content) {
      if (p.type !== 'provider_state' || p.provider !== 'google') continue;
      const d = p.data as Partial<GoogleStateData> | null | undefined;
      if (!d || !Array.isArray(d.parts)) continue;
      for (const gp of d.parts) {
        if (isObj(gp) && isObj(gp.functionCall) && typeof gp.functionCall.id === 'string') ids.add(gp.functionCall.id);
      }
    }
  }
  return ids;
}

export function buildGoogleBody(req: ChatRequest): { body: Record<string, unknown>; effortApplied: boolean } {
  const model = req.model;
  const realIds = realCallIds(req.messages);
  const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = [];
  for (const m of req.messages) {
    if (m.role === 'user') {
      const parts: unknown[] = [];
      for (const p of m.content) {
        if (p.type === 'text') parts.push({ text: p.text });
        else {
          const fr: Record<string, unknown> = {
            name: p.name,
            response: p.isError ? { error: p.content } : { output: p.content },
          };
          if (realIds.has(p.callId)) fr.id = p.callId;
          parts.push({ functionResponse: fr });
        }
      }
      if (parts.length > 0) contents.push({ role: 'user', parts });
      continue;
    }
    let verbatim: unknown[] | null = null;
    for (const p of m.content) {
      if (p.type === 'provider_state') {
        const sp = stateParts(p, model);
        if (sp) {
          verbatim = sp;
          break;
        }
      }
    }
    if (verbatim) {
      if (verbatim.length > 0) contents.push({ role: 'model', parts: verbatim });
      continue;
    }
    const parts: unknown[] = [];
    for (const p of m.content) {
      if (p.type === 'text') {
        if (p.text !== '') parts.push({ text: p.text });
      } else if (p.type === 'tool_call') {
        const fc: Record<string, unknown> = { name: p.name, args: p.arguments };
        if (realIds.has(p.id)) fc.id = p.id;
        parts.push({ functionCall: fc });
      }
    }
    if (parts.length > 0) contents.push({ role: 'model', parts });
  }

  const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxOutputTokens };
  let effortApplied = false;
  if (req.effort) {
    const tc = googleThinkingConfig(model, req.effort);
    if (tc) {
      generationConfig.thinkingConfig = tc;
      effortApplied = true;
    }
  }
  const body: Record<string, unknown> = {};
  if (req.system !== '') body.systemInstruction = { parts: [{ text: req.system }] };
  body.contents = contents;
  if (req.tools.length > 0) {
    body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
  }
  body.generationConfig = generationConfig;
  return { body, effortApplied };
}

export function createGoogleAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  let counter = 0;
  const newId = deps.newId ?? (() => `call_${++counter}`);
  return {
    config,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const key = requireApiKey(config, deps.env);
      const { body, effortApplied } = buildGoogleBody(req);
      const url = `${config.baseUrl}/models/${encodeURIComponent(normalizeGeminiModel(req.model))}:generateContent`;
      const headers: Record<string, string> = {};
      if (key !== null) headers['x-goog-api-key'] = key;
      const { json } = await postJson({
        config,
        transport: deps.transport,
        url,
        headers,
        body,
        secret: key,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return parseGoogleResponse(config, req, json, key, newId, effortApplied);
    },
  };
}

function badResponse(config: ProviderConfig, msg: string, key: string | null): ProviderError {
  return new ProviderError(config.id, 'bad_response', safeMessage(msg, key));
}

function parseGoogleResponse(
  config: ProviderConfig,
  req: ChatRequest,
  json: unknown,
  key: string | null,
  newId: () => string,
  effortApplied: boolean,
): ChatResponse {
  if (!isObj(json)) throw badResponse(config, 'response is not a JSON object', key);
  if (json.error !== undefined) {
    const e = json.error;
    const msg = isObj(e) && typeof e.message === 'string' ? e.message : JSON.stringify(e);
    throw badResponse(config, `error in 200 response: ${msg}`, key);
  }

  const usage = emptyProviderUsage();
  const um = isObj(json.usageMetadata) ? json.usageMetadata : {};
  const cached = num(um.cachedContentTokenCount);
  const thoughts = num(um.thoughtsTokenCount);
  usage.inputTokens = Math.max(0, num(um.promptTokenCount) + num(um.toolUsePromptTokenCount) - cached);
  usage.cacheReadTokens = cached;
  usage.outputTokens = num(um.candidatesTokenCount) + thoughts;
  usage.reasoningTokens = thoughts;

  const responseModel = typeof json.modelVersion === 'string' ? json.modelVersion : req.model;
  const requestId = typeof json.responseId === 'string' ? json.responseId : null;
  const base = { usage, providerCostUsd: null, responseModel, requestId, effortApplied };

  const candidates = Array.isArray(json.candidates) ? json.candidates : [];
  const cand = candidates[0];
  if (!isObj(cand)) {
    const pf = isObj(json.promptFeedback) ? json.promptFeedback : null;
    if (pf && typeof pf.blockReason === 'string') {
      return { ...base, message: { role: 'assistant', content: [] }, stopReason: 'refusal', rawStopReason: pf.blockReason };
    }
    throw badResponse(config, 'response has no candidates', key);
  }

  const content: AssistantMessage['content'] = [];
  const rawParts = isObj(cand.content) && Array.isArray(cand.content.parts) ? (cand.content.parts as unknown[]) : [];
  if (rawParts.length > 0) {
    const state: ProviderStatePart = { type: 'provider_state', provider: 'google', model: req.model, data: { parts: rawParts } satisfies GoogleStateData };
    content.push(state);
  }
  let calls = 0;
  for (const p of rawParts) {
    if (!isObj(p)) continue;
    if (p.thought === true) continue;
    if (isObj(p.functionCall)) {
      const fc = p.functionCall;
      const tc: ToolCallPart = {
        type: 'tool_call',
        id: typeof fc.id === 'string' && fc.id !== '' ? fc.id : newId(),
        name: typeof fc.name === 'string' ? fc.name : '',
        arguments: isObj(fc.args) ? fc.args : {},
      };
      if (fc.args !== undefined && fc.args !== null && !isObj(fc.args)) tc.argumentsError = 'arguments are not a JSON object';
      content.push(tc);
      calls++;
    } else if (typeof p.text === 'string') {
      const tp: TextPart = { type: 'text', text: p.text };
      content.push(tp);
    }
  }

  const raw = typeof cand.finishReason === 'string' ? cand.finishReason : '';
  let stopReason: StopReason;
  if (raw === 'STOP') stopReason = calls > 0 ? 'tool_use' : 'end_turn';
  else if (raw === 'MAX_TOKENS') stopReason = 'max_tokens';
  else if (REFUSAL_REASONS.has(raw)) stopReason = 'refusal';
  else stopReason = 'other';

  return { ...base, message: { role: 'assistant', content }, stopReason, rawStopReason: raw };
}
