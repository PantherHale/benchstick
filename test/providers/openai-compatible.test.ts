import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOpenAICompatibleAdapter } from '../../src/adapters/providers/openai-compatible.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { ProviderError, type ChatMessage, type ChatRequest, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { FAKE_KEY, fakeTransport, type CannedResponse } from '../helpers/fake-transport.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'providers', 'openai-compatible');
const fx = (name: string): unknown => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as unknown;

const prov = (id: string): ProviderConfig => BUILTIN_PROVIDERS.find((p) => p.id === id) as ProviderConfig;
const ENV = { XAI_API_KEY: FAKE_KEY, OPENROUTER_API_KEY: FAKE_KEY, DEEPSEEK_API_KEY: FAKE_KEY, MISTRAL_API_KEY: FAKE_KEY };

function setup(id: string, queue: Array<CannedResponse | Error>, env: Record<string, string | undefined> = ENV) {
  const ft = fakeTransport(queue);
  let n = 0;
  const adapter = createOpenAICompatibleAdapter(prov(id), { transport: ft.transport, env, newId: () => `syn_${++n}` });
  return { ft, adapter };
}

const TOOLS = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

function req(p: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'grok-4',
    system: 'You are a coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug.' }] }],
    tools: TOOLS,
    maxOutputTokens: 2048,
    ...p,
  };
}

async function rejectsWith(p: Promise<unknown>, check: (e: ProviderError) => void): Promise<void> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ProviderError, `expected ProviderError, got ${String(err)}`);
    assert.ok(!err.message.includes(FAKE_KEY), 'key leaked into error message');
    check(err);
    return;
  }
  assert.fail('expected rejection');
}

test('compat/xai: exact URL, bearer header, body; effort NOT sent', async () => {
  const { ft, adapter } = setup('xai', [{ body: fx('xai-tool-call.json') }]);
  const res = await adapter.chat(req({ effort: 'high' }));
  const r = ft.requests[0]!;
  assert.equal(r.url, 'https://api.x.ai/v1/chat/completions');
  assert.equal(r.method, 'POST');
  assert.equal(r.headers['authorization'], `Bearer ${FAKE_KEY}`);
  assert.deepEqual(r.body, {
    model: 'grok-4',
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Fix the bug.' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: TOOLS[0]!.parameters } }],
    max_tokens: 2048,
  });
  assert.ok(!r.rawBody!.includes('reasoning'));
  assert.equal(res.effortApplied, false);
});

test('compat/xai: tool calls parsed (raw args kept, bad JSON flagged), usage with cached tokens', async () => {
  const { adapter } = setup('xai', [{ body: fx('xai-tool-call.json') }]);
  const res = await adapter.chat(req());
  assert.deepEqual(res.message.content, [
    { type: 'text', text: 'Let me look.' },
    { type: 'tool_call', id: 'call_fake_xai_1', name: 'read_file', arguments: { path: 'src/add.ts' }, rawArguments: '{"path":"src/add.ts"}' },
    {
      type: 'tool_call',
      id: 'call_fake_xai_2',
      name: 'list_dir',
      arguments: {},
      rawArguments: 'not json',
      argumentsError: (res.message.content[2] as { argumentsError: string }).argumentsError,
    },
  ]);
  assert.match((res.message.content[2] as { argumentsError: string }).argumentsError, /not valid JSON/);
  assert.equal(res.stopReason, 'tool_use');
  assert.equal(res.rawStopReason, 'tool_calls');
  assert.deepEqual(res.usage, {
    inputTokens: 300,
    cacheReadTokens: 600,
    outputTokens: 250,
    reasoningTokens: 200,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  });
  assert.equal(res.providerCostUsd, null);
  assert.equal(res.responseModel, 'grok-4-0709');
  assert.equal(res.requestId, 'fake-xai-resp-0001');
  assert.equal(JSON.stringify(res).includes(FAKE_KEY), false);
});

test('compat: multi-turn round trip (tool_calls with raw args, tool messages, ERROR prefix)', async () => {
  const { ft, adapter } = setup('xai', [{ body: fx('xai-tool-call.json') }, { body: fx('length.json') }]);
  const first = await adapter.chat(req());
  const messages: ChatMessage[] = [
    ...req().messages,
    first.message,
    {
      role: 'user',
      content: [
        { type: 'tool_result', callId: 'call_fake_xai_1', name: 'read_file', content: 'export const add = ...', isError: false },
        { type: 'tool_result', callId: 'call_fake_xai_2', name: 'list_dir', content: 'bad arguments', isError: true },
        { type: 'text', text: 'Keep going.' },
      ],
    },
  ];
  await adapter.chat(req({ messages }));
  const body = ft.requests[1]!.body as { messages: unknown[] };
  assert.deepEqual(body.messages.slice(2), [
    {
      role: 'assistant',
      content: 'Let me look.',
      tool_calls: [
        { id: 'call_fake_xai_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/add.ts"}' } },
        { id: 'call_fake_xai_2', type: 'function', function: { name: 'list_dir', arguments: 'not json' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_fake_xai_1', content: 'export const add = ...' },
    { role: 'tool', tool_call_id: 'call_fake_xai_2', content: 'ERROR: bad arguments' },
    { role: 'user', content: 'Keep going.' },
  ]);
});

test('compat: assistant with only tool calls sends content null; args without raw are stringified', async () => {
  const { ft, adapter } = setup('xai', [{ body: fx('length.json') }]);
  await adapter.chat(
    req({
      messages: [
        ...req().messages,
        { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'read_file', arguments: { path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', callId: 'c1', name: 'read_file', content: 'A', isError: false }] },
      ],
    }),
  );
  const body = ft.requests[0]!.body as { messages: unknown[] };
  assert.deepEqual(body.messages[2], {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }],
  });
});

test('compat/openrouter: reasoning.effort + usage.include sent, cost mapped, no attribution headers, reasoning kept but not echoed', async () => {
  const { ft, adapter } = setup('openrouter', [{ body: fx('openrouter-cost.json') }, { body: fx('openrouter-cost.json') }]);
  const res = await adapter.chat(req({ model: 'deepseek/deepseek-v3.2', effort: 'medium' }));
  const r = ft.requests[0]!;
  assert.equal(r.url, 'https://openrouter.ai/api/v1/chat/completions');
  const body = r.body as Record<string, unknown>;
  assert.deepEqual(body.reasoning, { effort: 'medium' });
  assert.deepEqual(body.usage, { include: true });
  const names = Object.keys(r.headers).map((h) => h.toLowerCase());
  assert.ok(!names.includes('http-referer') && !names.includes('referer') && !names.includes('x-title'));
  assert.equal(res.effortApplied, true);
  assert.equal(res.providerCostUsd, 0.000123);
  assert.equal(res.usage.inputTokens, 60);
  assert.equal(res.usage.cacheReadTokens, 40);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.requestId, 'gen-fake-openrouter-0001');
  assert.deepEqual(res.message.content, [
    { type: 'provider_state', provider: 'openai-compatible', model: 'deepseek/deepseek-v3.2', data: { reasoning_content: 'Thinking about it briefly.' } },
    { type: 'text', text: 'Done.' },
  ]);

  await adapter.chat(req({ model: 'deepseek/deepseek-v3.2', messages: [...req().messages, res.message, { role: 'user', content: [{ type: 'text', text: 'ok' }] }] }));
  const second = ft.requests[1]!;
  assert.ok(!second.rawBody!.includes('Thinking about it briefly.'));
  assert.deepEqual((second.body as { messages: unknown[] }).messages[2], { role: 'assistant', content: 'Done.' });
  // No effort -> no reasoning field, usage.include still sent.
  const third = setup('openrouter', [{ body: fx('openrouter-cost.json') }]);
  const r3 = await third.adapter.chat(req({ model: 'x/y' }));
  assert.equal((third.ft.requests[0]!.body as Record<string, unknown>).reasoning, undefined);
  assert.deepEqual((third.ft.requests[0]!.body as Record<string, unknown>).usage, { include: true });
  assert.equal(r3.effortApplied, false);
});

test('compat/deepseek: prompt_cache_hit_tokens mapping and reasoning_content state', async () => {
  const { ft, adapter } = setup('deepseek', [{ body: fx('deepseek-cache.json') }]);
  const res = await adapter.chat(req({ model: 'deepseek-reasoner', effort: 'low' }));
  assert.equal(ft.requests[0]!.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal((ft.requests[0]!.body as Record<string, unknown>).reasoning, undefined);
  assert.equal(res.effortApplied, false);
  assert.equal(res.usage.inputTokens, 500);
  assert.equal(res.usage.cacheReadTokens, 1500);
  assert.equal(res.usage.outputTokens, 300);
  assert.equal(res.usage.reasoningTokens, 120);
  assert.equal(res.message.content[0]?.type, 'provider_state');
  assert.equal(res.stopReason, 'end_turn');
});

test('compat: stop mapping length / content_filter', async () => {
  const { adapter } = setup('mistral', [{ body: fx('length.json') }, { body: fx('content-filter.json') }]);
  const a = await adapter.chat(req());
  assert.equal(a.stopReason, 'max_tokens');
  const b = await adapter.chat(req());
  assert.equal(b.stopReason, 'refusal');
  assert.deepEqual(b.message.content, []);
});

test('compat: missing key -> missing_key before any request', async () => {
  const { ft, adapter } = setup('xai', [{ body: fx('length.json') }], {});
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'missing_key'));
  assert.equal(ft.requests.length, 0);
});

test('compat/lmstudio + vllm: keyless local providers send no auth header', async () => {
  for (const id of ['lmstudio', 'vllm']) {
    const { ft, adapter } = setup(id, [{ body: fx('length.json') }], {});
    await adapter.chat(req({ model: 'local-model' }));
    const r = ft.requests[0]!;
    assert.equal(r.url, `${prov(id).baseUrl}/chat/completions`);
    assert.equal(r.headers['authorization'], undefined);
  }
});

test('compat: HTTP errors, key scrubbed, non-JSON and error-on-200 -> bad_response', async () => {
  const { adapter } = setup('xai', [
    { status: 401, body: { error: { message: `Incorrect API key provided: ${FAKE_KEY}` } } },
    { status: 429, headers: { 'Retry-After': '3' }, body: { error: { message: 'slow down' } } },
    { status: 500, body: 'internal error' },
    { status: 503, body: { error: { message: 'overloaded' } } },
    { status: 200, body: 'not json at all' },
    { status: 200, body: fx('error-200.json') },
  ]);
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'auth');
    assert.match(e.message, /Incorrect API key/);
  });
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'rate_limit');
    assert.equal(e.retryAfterMs, 3000);
    assert.equal(e.retryable, true);
  });
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'server'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'overloaded'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'bad_response'));
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'bad_response');
    assert.match(e.message, /upstream provider failed/);
  });
});

test('compat: missing tool-call id is synthesized; stop with tool_calls -> tool_use', async () => {
  const { adapter } = setup('mistral', [
    {
      body: {
        id: 'fake-1',
        model: 'm',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, cost: 'nope' },
      },
    },
  ]);
  const res = await adapter.chat(req());
  assert.equal(res.stopReason, 'tool_use');
  assert.equal(res.message.content[0]?.type === 'tool_call' ? res.message.content[0].id : null, 'syn_1');
  assert.equal(res.providerCostUsd, null);
});
