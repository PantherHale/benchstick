import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOpenAIAdapter, openaiIsReasoningModel } from '../../src/adapters/providers/openai.ts';
import { withRetry } from '../../src/adapters/providers/retry.ts';
import { ProviderError, type ChatRequest, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { TransportError } from '../../src/net/http.ts';
import { FAKE_KEY, fakeTransport, type CannedResponse } from '../helpers/fake-transport.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'providers', 'openai');
const fx = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as Record<string, unknown>;

const config: ProviderConfig = {
  id: 'openai',
  kind: 'openai',
  displayName: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  apiKeyEnv: 'OPENAI_API_KEY',
  company: 'openai',
  local: false,
  source: 'builtin',
};
const env = { OPENAI_API_KEY: FAKE_KEY };
const MODEL = 'gpt-5.2';

function baseReq(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: MODEL,
    system: 'You are a careful coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read src/main.ts' }] }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    maxOutputTokens: 4096,
    ...over,
  };
}

function setup(queue: Array<CannedResponse | Error>, e: Record<string, string | undefined> = env) {
  const ft = fakeTransport(queue);
  const adapter = createOpenAIAdapter(config, { transport: ft.transport, env: e });
  return { ft, adapter };
}

async function catchErr(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ProviderError, `expected ProviderError, got ${String(err)}`);
    return err;
  }
  assert.fail('expected rejection');
}

test('request: exact URL, headers and body shape (reasoning model with effort)', async () => {
  const { ft, adapter } = setup([{ body: fx('text.json') }]);
  await adapter.chat(baseReq({ effort: 'high' }));
  const r = ft.requests[0]!;
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://api.openai.com/v1/responses');
  assert.equal(r.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(r.headers['content-type'], 'application/json');
  assert.deepEqual(r.body, {
    model: MODEL,
    instructions: 'You are a careful coding agent.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Read src/main.ts' }] }],
    max_output_tokens: 4096,
    store: false,
    tools: [
      {
        type: 'function',
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        strict: false,
      },
    ],
    include: ['reasoning.encrypted_content'],
    reasoning: { effort: 'high' },
  });
  assert.ok(!r.rawBody!.includes(FAKE_KEY));
});

test('key is read from env at call time; missing key -> missing_key before any request', async () => {
  const e: Record<string, string | undefined> = { OPENAI_API_KEY: '  ' };
  const { ft, adapter } = setup([{ body: fx('text.json') }], e);
  const err = await catchErr(adapter.chat(baseReq()));
  assert.equal(err.kind, 'missing_key');
  assert.equal(ft.requests.length, 0);
  e.OPENAI_API_KEY = FAKE_KEY;
  await adapter.chat(baseReq());
  assert.equal(ft.requests[0]!.headers.authorization, `Bearer ${FAKE_KEY}`);
});

test('parse: reasoning, text and function_call in order; usage converts cached input', async () => {
  const { adapter } = setup([{ body: fx('reasoning-tool-call.json'), headers: { 'x-request-id': 'req_FAKE_hdr' } }]);
  const res = await adapter.chat(baseReq());
  const output = fx('reasoning-tool-call.json').output as unknown[];
  assert.deepEqual(res.message.content, [
    { type: 'provider_state', provider: 'openai', model: MODEL, data: output[0] },
    { type: 'text', text: 'Let me look at the file.' },
    { type: 'tool_call', id: 'call_FAKE01eeeeeeeeeeeeeeee', name: 'read_file', arguments: { path: 'src/main.ts' }, rawArguments: '{"path":"src/main.ts"}' },
  ]);
  assert.equal(res.stopReason, 'tool_use');
  assert.equal(res.rawStopReason, 'completed');
  assert.deepEqual(res.usage, {
    inputTokens: 904,
    outputTokens: 700,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 4096,
    reasoningTokens: 512,
  });
  assert.equal(res.requestId, 'req_FAKE_hdr');
  assert.equal(res.responseModel, 'gpt-5.2-2026-01-01');
  assert.equal(res.providerCostUsd, null);
  assert.ok(!JSON.stringify(res).includes(FAKE_KEY));
});

test('usage: cached > input never yields negative input; requestId falls back to body id', async () => {
  const body = { ...fx('text.json'), usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 50 }, output_tokens: 1 } };
  const { adapter } = setup([{ body }]);
  const res = await adapter.chat(baseReq({ model: 'gpt-4.1' }));
  assert.equal(res.usage.inputTokens, 0);
  assert.equal(res.usage.cacheReadTokens, 50);
  assert.equal(res.usage.reasoningTokens, 0);
  assert.equal(res.requestId, 'resp_FAKE02aaaaaaaaaaaaaaaaaaaa');
  assert.equal(res.stopReason, 'end_turn');
});

test('invalid function_call arguments -> argumentsError, rawArguments kept', async () => {
  const body = fx('reasoning-tool-call.json');
  const output = body.output as Array<Record<string, unknown>>;
  output[2]!.arguments = '{"path": "src/ma';
  const { adapter } = setup([{ body }]);
  const res = await adapter.chat(baseReq());
  const call = res.message.content.find((p) => p.type === 'tool_call');
  assert.ok(call && call.type === 'tool_call');
  assert.deepEqual(call.arguments, {});
  assert.match(call.argumentsError ?? '', /not valid JSON/);
  assert.equal(call.rawArguments, '{"path": "src/ma');
});

test('stop reasons: end_turn, max_tokens, content_filter refusal, refusal part, other', async () => {
  const failed = { ...fx('text.json'), status: 'cancelled' };
  const { adapter } = setup([
    { body: fx('text.json') },
    { body: fx('incomplete-max-tokens.json') },
    { body: fx('incomplete-content-filter.json') },
    { body: fx('refusal.json') },
    { body: failed },
  ]);
  const a = await adapter.chat(baseReq());
  assert.equal(a.stopReason, 'end_turn');
  assert.equal(a.rawStopReason, 'completed');
  const b = await adapter.chat(baseReq());
  assert.equal(b.stopReason, 'max_tokens');
  assert.equal(b.rawStopReason, 'incomplete:max_output_tokens');
  assert.equal(b.message.content[0]?.type, 'provider_state');
  const c = await adapter.chat(baseReq());
  assert.equal(c.stopReason, 'refusal');
  assert.equal(c.rawStopReason, 'incomplete:content_filter');
  const d = await adapter.chat(baseReq());
  assert.equal(d.stopReason, 'refusal');
  assert.deepEqual(d.message.content, [{ type: 'text', text: "I can't help with that." }]);
  const e = await adapter.chat(baseReq());
  assert.equal(e.stopReason, 'other');
  assert.equal(e.rawStopReason, 'cancelled');
});

test('multi-turn: reasoning item echoed unchanged and in place; foreign provider_state dropped', async () => {
  const { ft, adapter } = setup([{ body: fx('reasoning-tool-call.json') }, { body: fx('text.json') }]);
  const req = baseReq({ effort: 'medium' });
  const first = await adapter.chat(req);
  const reasoningItem = (fx('reasoning-tool-call.json').output as unknown[])[0];
  await adapter.chat({
    ...req,
    messages: [
      ...req.messages,
      {
        role: 'assistant',
        content: [
          { type: 'provider_state', provider: 'anthropic', model: MODEL, data: { type: 'thinking', signature: 'x' } },
          ...first.message.content,
          { type: 'provider_state', provider: 'openai', model: 'o3', data: { type: 'reasoning', id: 'rs_other' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', callId: 'call_FAKE01eeeeeeeeeeeeeeee', name: 'read_file', content: 'export function main() {}', isError: false },
          { type: 'tool_result', callId: 'call_FAKE_other', name: 'read_file', content: 'ENOENT', isError: true },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'Now summarize.' }] },
    ],
  });
  const body = ft.requests[1]!.body as { input: unknown[] };
  assert.deepEqual(body.input, [
    { role: 'user', content: [{ type: 'input_text', text: 'Read src/main.ts' }] },
    reasoningItem,
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Let me look at the file.' }] },
    { type: 'function_call', call_id: 'call_FAKE01eeeeeeeeeeeeeeee', name: 'read_file', arguments: '{"path":"src/main.ts"}' },
    { type: 'function_call_output', call_id: 'call_FAKE01eeeeeeeeeeeeeeee', output: 'export function main() {}' },
    { type: 'function_call_output', call_id: 'call_FAKE_other', output: 'ERROR: ENOENT' },
    { role: 'user', content: [{ type: 'input_text', text: 'Now summarize.' }] },
  ]);
  assert.ok(ft.requests[1]!.rawBody!.includes(JSON.stringify(reasoningItem)));
});

test('function_call without rawArguments is JSON.stringified', async () => {
  const { ft, adapter } = setup([{ body: fx('text.json') }]);
  await adapter.chat(
    baseReq({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        { role: 'assistant', content: [{ type: 'tool_call', id: 'call_A', name: 'read_file', arguments: { path: 'a.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', callId: 'call_A', name: 'read_file', content: 'x', isError: false }] },
      ],
    }),
  );
  const input = (ft.requests[0]!.body as { input: Array<Record<string, unknown>> }).input;
  assert.equal(input[1]!.arguments, '{"path":"a.ts"}');
});

test('effort applied vs not applied per model', async () => {
  const cases: Array<[string, boolean]> = [
    ['gpt-5.2', true],
    ['gpt-5-mini', true],
    ['gpt-6', true],
    ['o3', true],
    ['o4-mini', true],
    ['o1', true],
    ['codex-mini-latest', true],
    ['gpt-4.1', false],
    ['gpt-4o', false],
  ];
  for (const [model, applied] of cases) {
    assert.equal(openaiIsReasoningModel(model), applied, model);
    const { ft, adapter } = setup([{ body: fx('text.json') }]);
    const res = await adapter.chat(baseReq({ model, effort: 'low' }));
    assert.equal(res.effortApplied, applied, model);
    const b = ft.requests[0]!.body as Record<string, unknown>;
    if (applied) assert.deepEqual(b.reasoning, { effort: 'low' });
    else assert.ok(!('reasoning' in b) && !('include' in b), model);
  }
  const { ft, adapter } = setup([{ body: fx('text.json') }]);
  const res = await adapter.chat(baseReq());
  assert.equal(res.effortApplied, false);
  const b = ft.requests[0]!.body as Record<string, unknown>;
  assert.ok(!('reasoning' in b));
  assert.deepEqual(b.include, ['reasoning.encrypted_content']);
});

test('HTTP errors map to kind / retryable / retryAfterMs', async () => {
  const { adapter } = setup([
    { status: 401, body: { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } } },
    { status: 400, body: { error: { message: "Unsupported parameter: 'temperature'", type: 'invalid_request_error', code: null } } },
    { status: 429, headers: { 'retry-after-ms': '1500' }, body: fx('error-rate-limit.json') },
    { status: 529, body: { error: { message: 'overloaded' } } },
    { status: 500, body: { error: { message: 'The server had an error while processing your request.' } } },
  ]);
  const e401 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e401.kind, 'auth');
  assert.equal(e401.retryable, false);
  const e400 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e400.kind, 'bad_request');
  assert.equal(e400.retryable, false);
  const e429 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e429.kind, 'rate_limit');
  assert.equal(e429.retryable, true);
  assert.equal(e429.retryAfterMs, 1500);
  const e529 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e529.kind, 'overloaded');
  assert.equal(e529.retryable, true);
  const e500 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e500.kind, 'server');
  assert.equal(e500.retryable, true);
  assert.equal(e500.status, 500);
});

test('key never appears in thrown errors even when the server echoes it', async () => {
  const { adapter } = setup([
    { status: 401, body: { error: { message: `Incorrect API key provided: ${FAKE_KEY}.`, code: 'invalid_api_key' } } },
    { status: 200, body: `not json ${FAKE_KEY}` },
    { status: 200, body: { status: 'failed', error: { code: 'server_error', message: `echo ${FAKE_KEY}` }, output: [] } },
    new TransportError('network', `reset after ${FAKE_KEY}`),
  ]);
  for (let i = 0; i < 4; i++) {
    const err = await catchErr(adapter.chat(baseReq()));
    assert.ok(!err.message.includes(FAKE_KEY), err.message);
    assert.ok(!String(err.stack).includes(FAKE_KEY));
  }
});

test('error object in a 200 body -> bad_response; non-JSON -> bad_response', async () => {
  const { adapter } = setup([{ body: fx('error-in-200.json') }, { status: 200, body: '<html>Bad gateway</html>' }]);
  const a = await catchErr(adapter.chat(baseReq()));
  assert.equal(a.kind, 'bad_response');
  assert.match(a.message, /server_error/);
  const b = await catchErr(adapter.chat(baseReq()));
  assert.equal(b.kind, 'bad_response');
});

test('transport timeout -> timeout, retryable', async () => {
  const { adapter } = setup([new TransportError('timeout', 'request to https://api.openai.com timed out after 1000 ms')]);
  const err = await catchErr(adapter.chat(baseReq()));
  assert.equal(err.kind, 'timeout');
  assert.equal(err.retryable, true);
});

test('withRetry: 429 then success with a fake sleep', async () => {
  const { ft, adapter } = setup([
    { status: 429, headers: { 'retry-after': '2' }, body: fx('error-rate-limit.json') },
    { body: fx('text.json') },
  ]);
  const sleeps: number[] = [];
  const res = await withRetry(() => adapter.chat(baseReq()), {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
  });
  assert.equal(res.message.content[0]?.type, 'text');
  assert.equal(ft.requests.length, 2);
  assert.deepEqual(sleeps, [2000]);
});
