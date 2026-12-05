import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGoogleAdapter, googleThinkingConfig } from '../../src/adapters/providers/google.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { ProviderError, type ChatMessage, type ChatRequest, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { FAKE_KEY, fakeTransport, type CannedResponse } from '../helpers/fake-transport.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'providers', 'google');
const fx = (name: string): unknown => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as unknown;

const CONFIG = BUILTIN_PROVIDERS.find((p) => p.id === 'google') as ProviderConfig;
const ENV = { GEMINI_API_KEY: FAKE_KEY };

function setup(queue: Array<CannedResponse | Error>, env: Record<string, string | undefined> = ENV) {
  const ft = fakeTransport(queue);
  let n = 0;
  const adapter = createGoogleAdapter(CONFIG, { transport: ft.transport, env, newId: () => `syn_${++n}` });
  return { ft, adapter };
}

const TOOLS = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

function req(p: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'gemini-3-pro-preview',
    system: 'You are a coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'What does add() do?' }] }],
    tools: TOOLS,
    maxOutputTokens: 4096,
    ...p,
  };
}

async function rejectsWith(p: Promise<unknown>, check: (e: ProviderError) => void): Promise<void> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ProviderError, `expected ProviderError, got ${String(err)}`);
    assert.ok(!err.message.includes(FAKE_KEY), 'key leaked into error message');
    assert.ok(!String(err.stack).includes(FAKE_KEY), 'key leaked into stack');
    check(err);
    return;
  }
  assert.fail('expected rejection');
}

test('google: exact URL, headers (key in header, not URL) and body shape', async () => {
  const { ft, adapter } = setup([{ body: fx('text.json') }]);
  await adapter.chat(req({ model: 'models/gemini-3-pro-preview', effort: 'high' }));
  assert.equal(ft.requests.length, 1);
  const r = ft.requests[0]!;
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:generateContent');
  assert.ok(!r.url.includes(FAKE_KEY) && !r.url.includes('key='));
  assert.equal(r.headers['x-goog-api-key'], FAKE_KEY);
  assert.equal(r.headers['authorization'], undefined);
  assert.equal(r.headers['content-type'], 'application/json');
  assert.ok(!r.rawBody!.includes(FAKE_KEY));
  assert.deepEqual(r.body, {
    systemInstruction: { parts: [{ text: 'You are a coding agent.' }] },
    contents: [{ role: 'user', parts: [{ text: 'What does add() do?' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', description: 'Read a file', parameters: TOOLS[0]!.parameters }] }],
    generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'high' } },
  });
});

test('google: model id is URL-encoded', async () => {
  const { ft, adapter } = setup([{ body: fx('text.json') }]);
  await adapter.chat(req({ model: 'tunedModels/my model' }));
  assert.equal(ft.requests[0]!.url, 'https://generativelanguage.googleapis.com/v1beta/models/tunedModels%2Fmy%20model:generateContent');
});

test('google: missing key -> missing_key before any request', async () => {
  const { ft, adapter } = setup([{ body: fx('text.json') }], {});
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'missing_key'));
  assert.equal(ft.requests.length, 0);
});

test('google: text response, thought parts hidden, usage with cache + thoughts', async () => {
  const { adapter } = setup([{ body: fx('text.json') }]);
  const res = await adapter.chat(req());
  const texts = res.message.content.filter((p) => p.type === 'text');
  assert.deepEqual(texts, [{ type: 'text', text: 'The function returns the sum of both arguments.' }]);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.rawStopReason, 'STOP');
  assert.deepEqual(res.usage, {
    inputTokens: 200,
    cacheReadTokens: 1000,
    outputTokens: 340,
    reasoningTokens: 300,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  });
  assert.equal(res.responseModel, 'gemini-3-pro-preview');
  assert.equal(res.requestId, 'fake-google-resp-0001');
  assert.equal(res.providerCostUsd, null);
  assert.equal(res.effortApplied, false);
  const state = res.message.content.filter((p) => p.type === 'provider_state');
  assert.equal(state.length, 1);
  assert.equal(JSON.stringify(res).includes(FAKE_KEY), false);
});

test('google: tool calls parsed with synthesized ids, toolUsePromptTokenCount counted as input', async () => {
  const { adapter } = setup([{ body: fx('tool-call.json') }]);
  const res = await adapter.chat(req());
  const calls = res.message.content.filter((p) => p.type === 'tool_call');
  assert.deepEqual(calls, [
    { type: 'tool_call', id: 'syn_1', name: 'read_file', arguments: { path: 'src/add.ts' } },
    { type: 'tool_call', id: 'syn_2', name: 'list_dir', arguments: { path: 'src' } },
  ]);
  assert.equal(res.stopReason, 'tool_use');
  assert.equal(res.usage.inputTokens, 520);
  assert.equal(res.usage.outputTokens, 150);
  assert.equal(res.usage.reasoningTokens, 120);
});

test('google: multi-turn round trip echoes original parts (thoughtSignature) verbatim for same model', async () => {
  const original = fx('tool-call.json') as { candidates: Array<{ content: { parts: unknown[] } }> };
  const { ft, adapter } = setup([{ body: original }, { body: fx('text.json') }]);
  const first = await adapter.chat(req());
  const calls = first.message.content.filter((p) => p.type === 'tool_call');
  const messages: ChatMessage[] = [
    ...req().messages,
    first.message,
    {
      role: 'user',
      content: calls.map((c, i) => ({ type: 'tool_result' as const, callId: c.id, name: c.name, content: `out ${i}`, isError: i === 1 })),
    },
  ];
  await adapter.chat(req({ messages }));
  const body = ft.requests[1]!.body as { contents: Array<{ role: string; parts: unknown[] }> };
  assert.equal(body.contents.length, 3);
  assert.deepEqual(body.contents[1], { role: 'model', parts: original.candidates[0]!.content.parts });
  assert.ok(JSON.stringify(body.contents[1]).includes('FAKE-SIG-call-0002'));
  assert.deepEqual(body.contents[2], {
    role: 'user',
    parts: [
      { functionResponse: { name: 'read_file', response: { output: 'out 0' } } },
      { functionResponse: { name: 'list_dir', response: { error: 'out 1' } } },
    ],
  });
});

test('google: assistant turn is rebuilt (no signatures) for a different model', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-call.json') }, { body: fx('text.json') }]);
  const first = await adapter.chat(req());
  const messages: ChatMessage[] = [
    ...req().messages,
    first.message,
    { role: 'user', content: [{ type: 'tool_result', callId: 'syn_1', name: 'read_file', content: 'x', isError: false }] },
  ];
  await adapter.chat(req({ model: 'gemini-2.5-pro', messages }));
  const body = ft.requests[1]!.body as { contents: Array<{ role: string; parts: unknown[] }> };
  assert.deepEqual(body.contents[1], {
    role: 'model',
    parts: [
      { text: "I'll read the file first." },
      { functionCall: { name: 'read_file', args: { path: 'src/add.ts' } } },
      { functionCall: { name: 'list_dir', args: { path: 'src' } } },
    ],
  });
  assert.ok(!JSON.stringify(body).includes('thoughtSignature'));
});

test('google: real Gemini call ids are kept and echoed on functionResponse', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-call-with-id.json') }, { body: fx('text.json') }]);
  const first = await adapter.chat(req({ model: 'gemini-2.5-flash' }));
  const call = first.message.content.find((p) => p.type === 'tool_call');
  assert.equal(call?.type === 'tool_call' ? call.id : null, 'fake-gemini-call-xyz');
  const messages: ChatMessage[] = [
    ...req().messages,
    first.message,
    { role: 'user', content: [{ type: 'tool_result', callId: 'fake-gemini-call-xyz', name: 'read_file', content: 'ok', isError: false }] },
  ];
  // Different model: rebuilt, id still known as real from stored state.
  await adapter.chat(req({ model: 'gemini-2.5-pro', messages }));
  const body = ft.requests[1]!.body as { contents: Array<{ role: string; parts: unknown[] }> };
  assert.deepEqual(body.contents[1]!.parts, [{ functionCall: { name: 'read_file', args: { path: 'a.ts' }, id: 'fake-gemini-call-xyz' } }]);
  assert.deepEqual(body.contents[2]!.parts, [{ functionResponse: { name: 'read_file', response: { output: 'ok' }, id: 'fake-gemini-call-xyz' } }]);
});

test('google: effort mapping helper and application', async () => {
  assert.deepEqual(googleThinkingConfig('gemini-3-pro-preview', 'low'), { thinkingLevel: 'low' });
  assert.deepEqual(googleThinkingConfig('gemini-3-pro-preview', 'medium'), { thinkingLevel: 'high' });
  assert.deepEqual(googleThinkingConfig('gemini-3-flash-preview', 'medium'), { thinkingLevel: 'medium' });
  assert.deepEqual(googleThinkingConfig('models/gemini-3-flash', 'high'), { thinkingLevel: 'high' });
  assert.deepEqual(googleThinkingConfig('gemini-2.5-flash', 'low'), { thinkingBudget: 1024 });
  assert.deepEqual(googleThinkingConfig('gemini-2.5-pro', 'medium'), { thinkingBudget: 8192 });
  assert.deepEqual(googleThinkingConfig('gemini-2.5-pro', 'high'), { thinkingBudget: 24576 });
  assert.equal(googleThinkingConfig('gemini-2.0-flash', 'high'), null);

  const { ft, adapter } = setup([{ body: fx('max-tokens.json') }, { body: fx('max-tokens.json') }]);
  const a = await adapter.chat(req({ model: 'gemini-2.5-flash', effort: 'medium' }));
  assert.equal(a.effortApplied, true);
  assert.deepEqual((ft.requests[0]!.body as { generationConfig: unknown }).generationConfig, { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 8192 } });
  const b = await adapter.chat(req({ model: 'gemini-2.0-flash', effort: 'medium' }));
  assert.equal(b.effortApplied, false);
  assert.deepEqual((ft.requests[1]!.body as { generationConfig: unknown }).generationConfig, { maxOutputTokens: 4096 });
});

test('google: stop mapping MAX_TOKENS, SAFETY, prompt blocked', async () => {
  const { adapter } = setup([{ body: fx('max-tokens.json') }, { body: fx('safety.json') }, { body: fx('prompt-blocked.json') }]);
  const a = await adapter.chat(req());
  assert.equal(a.stopReason, 'max_tokens');
  const b = await adapter.chat(req());
  assert.equal(b.stopReason, 'refusal');
  assert.deepEqual(b.message.content, []);
  const c = await adapter.chat(req());
  assert.equal(c.stopReason, 'refusal');
  assert.equal(c.rawStopReason, 'PROHIBITED_CONTENT');
  assert.deepEqual(c.message, { role: 'assistant', content: [] });
  assert.equal(c.usage.inputTokens, 30);
});

test('google: HTTP errors map to kinds; key echoed by server is scrubbed', async () => {
  const { adapter } = setup([
    { status: 401, body: { error: { code: 401, message: `API key not valid: ${FAKE_KEY}`, status: 'UNAUTHENTICATED' } } },
    { status: 429, headers: { 'retry-after': '7' }, body: { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } } },
    { status: 500, body: { error: { code: 500, message: 'internal' } } },
    { status: 503, body: { error: { code: 503, message: 'overloaded' } } },
    { status: 200, body: '<html>not json</html>' },
  ]);
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'auth');
    assert.equal(e.status, 401);
    assert.equal(e.retryable, false);
    assert.match(e.message, /API key not valid/);
  });
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'rate_limit');
    assert.equal(e.retryable, true);
    assert.equal(e.retryAfterMs, 7000);
  });
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'server'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'overloaded'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'bad_response'));
});

test('google: no candidates and no block reason -> bad_response', async () => {
  const { adapter } = setup([{ body: { usageMetadata: {} } }]);
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'bad_response'));
});
