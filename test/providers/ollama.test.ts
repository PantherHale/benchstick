import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOllamaAdapter, ollamaThink } from '../../src/adapters/providers/ollama.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { ProviderError, type ChatMessage, type ChatRequest, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { FAKE_KEY, fakeTransport, type CannedResponse } from '../helpers/fake-transport.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'providers', 'ollama');
const fx = (name: string): unknown => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as unknown;

const CONFIG = BUILTIN_PROVIDERS.find((p) => p.id === 'ollama') as ProviderConfig;

function setup(queue: Array<CannedResponse | Error>, config: ProviderConfig = CONFIG, env: Record<string, string | undefined> = {}) {
  const ft = fakeTransport(queue);
  let n = 0;
  const adapter = createOllamaAdapter(config, { transport: ft.transport, env, newId: () => `syn_${++n}` });
  return { ft, adapter };
}

const TOOLS = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

function req(p: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'qwen3-coder:30b',
    system: 'You are a coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug.' }] }],
    tools: TOOLS,
    maxOutputTokens: 1024,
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

test('ollama: exact URL, no auth header, body shape; effort not applied for non-gpt-oss', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-call-object.json') }]);
  const res = await adapter.chat(req({ effort: 'high' }));
  const r = ft.requests[0]!;
  assert.equal(r.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(r.headers['authorization'], undefined);
  assert.deepEqual(r.body, {
    model: 'qwen3-coder:30b',
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Fix the bug.' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: TOOLS[0]!.parameters } }],
    stream: false,
    options: { num_predict: 1024 },
  });
  assert.equal(res.effortApplied, false);
});

test('ollama: object arguments, synthesized id, usage', async () => {
  const { adapter } = setup([{ body: fx('tool-call-object.json') }]);
  const res = await adapter.chat(req());
  assert.deepEqual(res.message.content, [{ type: 'tool_call', id: 'syn_1', name: 'read_file', arguments: { path: 'src/add.ts' } }]);
  assert.equal(res.stopReason, 'tool_use');
  assert.deepEqual(res.usage, {
    inputTokens: 321,
    outputTokens: 45,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
  });
  assert.equal(res.responseModel, 'qwen3-coder:30b');
  assert.equal(res.requestId, null);
  assert.equal(res.providerCostUsd, null);
});

test('ollama: string arguments parsed, thinking kept as state; gpt-oss gets think level', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-call-string.json') }]);
  const res = await adapter.chat(req({ model: 'gpt-oss:20b', effort: 'medium' }));
  assert.equal((ft.requests[0]!.body as Record<string, unknown>).think, 'medium');
  assert.equal(res.effortApplied, true);
  assert.deepEqual(res.message.content, [
    { type: 'provider_state', provider: 'ollama', model: 'gpt-oss:20b', data: { thinking: 'I should list the directory.' } },
    { type: 'tool_call', id: 'syn_1', name: 'list_dir', arguments: { path: 'src' }, rawArguments: '{"path":"src"}' },
  ]);
});

test('ollama: think helper', () => {
  assert.equal(ollamaThink('gpt-oss:20b', 'low'), 'low');
  assert.equal(ollamaThink('gpt-oss', 'high'), 'high');
  assert.equal(ollamaThink('library/gpt-oss:120b', 'medium'), 'medium');
  assert.equal(ollamaThink('qwen3:8b', 'high'), null);
  assert.equal(ollamaThink('not-gpt-ossy', 'high'), null);
});

test('ollama: multi-turn round trip (tool_calls as objects, tool_name on results, thinking not echoed)', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-call-string.json') }, { body: fx('text.json') }]);
  const first = await adapter.chat(req({ model: 'gpt-oss:20b' }));
  const messages: ChatMessage[] = [
    ...req().messages,
    first.message,
    {
      role: 'user',
      content: [
        { type: 'tool_result', callId: 'syn_1', name: 'list_dir', content: 'add.ts', isError: false },
        { type: 'tool_result', callId: 'syn_x', name: 'read_file', content: 'ENOENT', isError: true },
      ],
    },
  ];
  const res = await adapter.chat(req({ model: 'gpt-oss:20b', messages }));
  const body = ft.requests[1]!.body as { messages: unknown[] };
  assert.deepEqual(body.messages.slice(2), [
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_dir', arguments: { path: 'src' } } }] },
    { role: 'tool', content: 'add.ts', tool_name: 'list_dir' },
    { role: 'tool', content: 'ERROR: ENOENT', tool_name: 'read_file' },
  ]);
  assert.ok(!ft.requests[1]!.rawBody!.includes('I should list the directory.'));
  assert.equal(res.stopReason, 'end_turn');
  assert.deepEqual(res.message.content, [{ type: 'text', text: 'The bug is fixed.' }]);
});

test('ollama: length -> max_tokens, unknown -> other', async () => {
  const { adapter } = setup([{ body: fx('length.json') }, { body: { model: 'm', message: { role: 'assistant', content: 'x' }, done_reason: 'unload' } }]);
  assert.equal((await adapter.chat(req())).stopReason, 'max_tokens');
  const b = await adapter.chat(req());
  assert.equal(b.stopReason, 'other');
  assert.equal(b.usage.inputTokens, 0);
});

test('ollama: user config with a key env sends bearer and requires the key', async () => {
  const cfg: ProviderConfig = { ...CONFIG, id: 'ollama-cloud', baseUrl: 'https://ollama.example.test', apiKeyEnv: 'OLLAMA_API_KEY', local: false, source: 'user' };
  const missing = setup([{ body: fx('text.json') }], cfg, {});
  await rejectsWith(missing.adapter.chat(req()), (e) => assert.equal(e.kind, 'missing_key'));
  assert.equal(missing.ft.requests.length, 0);
  const ok = setup([{ body: fx('text.json') }, { status: 401, body: { error: `bad key ${FAKE_KEY}` } }], cfg, { OLLAMA_API_KEY: FAKE_KEY });
  const res = await ok.adapter.chat(req());
  assert.equal(ok.ft.requests[0]!.headers['authorization'], `Bearer ${FAKE_KEY}`);
  assert.equal(JSON.stringify(res).includes(FAKE_KEY), false);
  await rejectsWith(ok.adapter.chat(req()), (e) => assert.equal(e.kind, 'auth'));
});

test('ollama: HTTP errors and bad bodies', async () => {
  const { adapter } = setup([
    { status: 404, body: { error: "model 'nope' not found" } },
    { status: 429, headers: { 'retry-after': '2' }, body: { error: 'busy' } },
    { status: 500, body: { error: 'llama runner crashed' } },
    { status: 503, body: { error: 'server busy' } },
    { status: 200, body: 'garbage' },
    { status: 200, body: { error: 'something failed' } },
  ]);
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'not_found');
    assert.match(e.message, /not found/);
  });
  await rejectsWith(adapter.chat(req()), (e) => {
    assert.equal(e.kind, 'rate_limit');
    assert.equal(e.retryAfterMs, 2000);
  });
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'server'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'overloaded'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'bad_response'));
  await rejectsWith(adapter.chat(req()), (e) => assert.equal(e.kind, 'bad_response'));
});
