import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { anthropicEffortSupport, createAnthropicAdapter } from '../../src/adapters/providers/anthropic.ts';
import { withRetry } from '../../src/adapters/providers/retry.ts';
import { ProviderError, type ChatRequest, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { TransportError } from '../../src/net/http.ts';
import { FAKE_KEY, fakeTransport, type CannedResponse } from '../helpers/fake-transport.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'providers', 'anthropic');
const fx = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as Record<string, unknown>;

const config: ProviderConfig = {
  id: 'anthropic',
  kind: 'anthropic',
  displayName: 'Anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  company: 'anthropic',
  local: false,
  source: 'builtin',
};
const env = { ANTHROPIC_API_KEY: FAKE_KEY };

function baseReq(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'claude-opus-5-5',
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
  const adapter = createAnthropicAdapter(config, { transport: ft.transport, env: e });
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

test('request: exact URL, headers and body shape', async () => {
  const { ft, adapter } = setup([{ body: fx('end-turn.json'), headers: { 'request-id': 'req_FAKE_hdr' } }]);
  await adapter.chat(baseReq({ effort: 'high', timeoutMs: 1234 }));
  assert.equal(ft.requests.length, 1);
  const r = ft.requests[0]!;
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(r.headers['x-api-key'], FAKE_KEY);
  assert.equal(r.headers['anthropic-version'], '2023-06-01');
  assert.equal(r.headers['content-type'], 'application/json');
  assert.equal(r.timeoutMs, 1234);
  assert.deepEqual(r.body, {
    model: 'claude-opus-5-5',
    max_tokens: 4096,
    system: 'You are a careful coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read src/main.ts' }] }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
  });
  const b = r.body as Record<string, unknown>;
  for (const k of ['temperature', 'top_p', 'top_k', 'tool_choice']) assert.ok(!(k in b), `${k} must not be sent`);
  assert.ok(!JSON.stringify(b).includes('budget_tokens'));
  assert.ok(!r.rawBody!.includes(FAKE_KEY));
});

test('key is read from env at call time; missing key -> missing_key before any request', async () => {
  const e: Record<string, string | undefined> = {};
  const { ft, adapter } = setup([{ body: fx('end-turn.json') }], e);
  const err = await catchErr(adapter.chat(baseReq()));
  assert.equal(err.kind, 'missing_key');
  assert.equal(ft.requests.length, 0);
  e.ANTHROPIC_API_KEY = FAKE_KEY;
  await adapter.chat(baseReq());
  assert.equal(ft.requests[0]!.headers['x-api-key'], FAKE_KEY);
});

test('parse: thinking, text and tool_use in order; usage incl cache breakdown', async () => {
  const { adapter } = setup([{ body: fx('tool-use-with-thinking.json'), headers: { 'request-id': 'req_FAKE_abc' } }]);
  const res = await adapter.chat(baseReq());
  const fixture = fx('tool-use-with-thinking.json');
  const blocks = fixture.content as unknown[];
  assert.deepEqual(res.message.content, [
    { type: 'provider_state', provider: 'anthropic', model: 'claude-opus-5-5', data: blocks[0] },
    { type: 'text', text: "I'll read the file first." },
    { type: 'tool_call', id: 'toolu_FAKE01bbbbbbbbbbbbbbbbbb', name: 'read_file', arguments: { path: 'src/main.ts', max_lines: 200 } },
  ]);
  assert.equal(res.stopReason, 'tool_use');
  assert.equal(res.rawStopReason, 'tool_use');
  assert.deepEqual(res.usage, {
    inputTokens: 1200,
    outputTokens: 450,
    cacheWriteTokens: 3000,
    cacheWrite5mTokens: 2000,
    cacheWrite1hTokens: 1000,
    cacheReadTokens: 8000,
    reasoningTokens: 0,
  });
  assert.equal(res.requestId, 'req_FAKE_abc');
  assert.equal(res.responseModel, 'claude-opus-5-5');
  assert.equal(res.providerCostUsd, null);
  assert.equal(res.effortApplied, false);
  assert.ok(!JSON.stringify(res).includes(FAKE_KEY));
});

test('requestId falls back to body id; usage without cache fields', async () => {
  const { adapter } = setup([{ body: fx('max-tokens.json') }]);
  const res = await adapter.chat(baseReq({ model: 'claude-haiku-4-5-20251001' }));
  assert.equal(res.requestId, 'msg_FAKE03dddddddddddddddddddd');
  assert.equal(res.stopReason, 'max_tokens');
  assert.equal(res.rawStopReason, 'max_tokens');
  assert.equal(res.usage.inputTokens, 25);
  assert.equal(res.usage.cacheWriteTokens, 0);
  assert.equal(res.usage.cacheReadTokens, 0);
  assert.equal(res.responseModel, 'claude-haiku-4-5-20251001');
});

test('stop reasons: end_turn, refusal, stop_sequence, pause_turn', async () => {
  const pause = { ...fx('end-turn.json'), stop_reason: 'pause_turn' };
  const seq = { ...fx('end-turn.json'), stop_reason: 'stop_sequence' };
  const { adapter } = setup([{ body: fx('end-turn.json') }, { body: fx('refusal.json') }, { body: seq }, { body: pause }]);
  const a = await adapter.chat(baseReq());
  assert.equal(a.stopReason, 'end_turn');
  const b = await adapter.chat(baseReq());
  assert.equal(b.stopReason, 'refusal');
  assert.equal(b.rawStopReason, 'refusal');
  assert.deepEqual(b.message.content, []);
  const c = await adapter.chat(baseReq());
  assert.equal(c.stopReason, 'end_turn');
  assert.equal(c.rawStopReason, 'stop_sequence');
  const d = await adapter.chat(baseReq());
  assert.equal(d.stopReason, 'other');
  assert.equal(d.rawStopReason, 'pause_turn');
});

test('multi-turn: thinking echoed unchanged and in place; foreign provider_state dropped; tool results grouped', async () => {
  const { ft, adapter } = setup([{ body: fx('tool-use-with-thinking.json') }, { body: fx('end-turn.json') }]);
  const req = baseReq({ effort: 'medium' });
  const first = await adapter.chat(req);
  const thinkingBlock = (fx('tool-use-with-thinking.json').content as unknown[])[0];

  const assistant = {
    role: 'assistant' as const,
    content: [
      { type: 'provider_state' as const, provider: 'openai' as const, model: 'gpt-5.2', data: { type: 'reasoning', id: 'rs_x' } },
      ...first.message.content,
      { type: 'provider_state' as const, provider: 'anthropic' as const, model: 'claude-sonnet-5-5', data: { type: 'thinking', thinking: '', signature: 'OTHER' } },
    ],
  };
  await adapter.chat({
    ...req,
    messages: [
      ...req.messages,
      assistant,
      {
        role: 'user',
        content: [
          { type: 'tool_result', callId: 'toolu_FAKE01bbbbbbbbbbbbbbbbbb', name: 'read_file', content: 'export function main() {}', isError: false },
          { type: 'tool_result', callId: 'toolu_FAKE_other', name: 'read_file', content: 'ENOENT', isError: true },
        ],
      },
    ],
  });
  const body = ft.requests[1]!.body as { messages: unknown[] };
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Read src/main.ts' }] },
    {
      role: 'assistant',
      content: [
        thinkingBlock,
        { type: 'text', text: "I'll read the file first." },
        { type: 'tool_use', id: 'toolu_FAKE01bbbbbbbbbbbbbbbbbb', name: 'read_file', input: { path: 'src/main.ts', max_lines: 200 } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_FAKE01bbbbbbbbbbbbbbbbbb', content: 'export function main() {}', is_error: false },
        { type: 'tool_result', tool_use_id: 'toolu_FAKE_other', content: 'ENOENT', is_error: true },
      ],
    },
  ]);
  // Byte-identical thinking block (signature included).
  assert.ok(ft.requests[1]!.rawBody!.includes(JSON.stringify(thinkingBlock)));
});

test('effort applied vs not applied per model', async () => {
  const cases: Array<[string, boolean]> = [
    ['claude-opus-5-5', true],
    ['claude-sonnet-5-5', true],
    ['claude-haiku-5-5', true],
    ['claude-fable-5-2', true],
    ['claude-fable-5', true],
    ['claude-opus-5', true],
    ['claude-opus-4-8', true],
    ['claude-opus-4-6', true],
    ['claude-sonnet-5', true],
    ['claude-sonnet-4-6', true],
    ['claude-haiku-4-5-20251001', false],
    ['claude-sonnet-4-5-20250929', false],
    ['claude-opus-4-5-20251101', false],
    ['claude-3-5-haiku-20241022', false],
    ['claude-unknown-9', false],
  ];
  for (const [model, applied] of cases) {
    assert.equal(anthropicEffortSupport(model) === 'adaptive', applied, model);
    const { ft, adapter } = setup([{ body: fx('end-turn.json') }]);
    const res = await adapter.chat(baseReq({ model, effort: 'low' }));
    assert.equal(res.effortApplied, applied, model);
    const b = ft.requests[0]!.body as Record<string, unknown>;
    if (applied) {
      assert.deepEqual(b.thinking, { type: 'adaptive' });
      assert.deepEqual(b.output_config, { effort: 'low' });
    } else {
      assert.ok(!('thinking' in b) && !('output_config' in b), model);
    }
  }
  // Date suffix stripped.
  assert.equal(anthropicEffortSupport('claude-sonnet-4-6-20260101'), 'adaptive');
  // No effort given: nothing sent, even on a supporting model.
  const { ft, adapter } = setup([{ body: fx('end-turn.json') }]);
  const res = await adapter.chat(baseReq());
  assert.equal(res.effortApplied, false);
  const b = ft.requests[0]!.body as Record<string, unknown>;
  assert.ok(!('thinking' in b) && !('output_config' in b));
});

test('HTTP errors map to kind / retryable / retryAfterMs', async () => {
  const { adapter } = setup([
    { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } },
    { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: must be positive' } } },
    { status: 429, headers: { 'retry-after': '7' }, body: fx('error-rate-limit.json') },
    { status: 529, body: fx('error-overloaded.json') },
    { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'Internal server error' } } },
  ]);
  const e401 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e401.kind, 'auth');
  assert.equal(e401.status, 401);
  assert.equal(e401.retryable, false);
  const e400 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e400.kind, 'bad_request');
  assert.equal(e400.retryable, false);
  assert.match(e400.message, /max_tokens/);
  const e429 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e429.kind, 'rate_limit');
  assert.equal(e429.retryable, true);
  assert.equal(e429.retryAfterMs, 7000);
  const e529 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e529.kind, 'overloaded');
  assert.equal(e529.retryable, true);
  const e500 = await catchErr(adapter.chat(baseReq()));
  assert.equal(e500.kind, 'server');
  assert.equal(e500.retryable, true);
});

test('key never appears in thrown errors even when the server echoes it', async () => {
  const echo = `invalid x-api-key: ${FAKE_KEY}`;
  const { adapter } = setup([
    { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: echo } } },
    { status: 200, body: `<html>gateway says ${FAKE_KEY}</html>` },
    new TransportError('network', `socket closed while sending ${FAKE_KEY}`),
  ]);
  for (let i = 0; i < 3; i++) {
    const err = await catchErr(adapter.chat(baseReq()));
    assert.ok(!err.message.includes(FAKE_KEY), err.message);
    assert.ok(!String(err.stack).includes(FAKE_KEY));
    assert.ok(!JSON.stringify(err).includes(FAKE_KEY));
  }
});

test('non-JSON 200 body -> bad_response; error object in 200 -> bad_response', async () => {
  const { adapter } = setup([
    { status: 200, body: 'upstream proxy error' },
    { status: 200, body: { type: 'error', error: { type: 'api_error', message: 'boom' } } },
  ]);
  const a = await catchErr(adapter.chat(baseReq()));
  assert.equal(a.kind, 'bad_response');
  const b = await catchErr(adapter.chat(baseReq()));
  assert.equal(b.kind, 'bad_response');
});

test('transport timeout -> timeout, retryable', async () => {
  const { adapter } = setup([new TransportError('timeout', 'request to https://api.anthropic.com timed out after 1000 ms')]);
  const err = await catchErr(adapter.chat(baseReq()));
  assert.equal(err.kind, 'timeout');
  assert.equal(err.retryable, true);
});

test('withRetry: 429 then success, honoring retry-after with a fake sleep', async () => {
  const { ft, adapter } = setup([
    { status: 429, headers: { 'retry-after': '3' }, body: fx('error-rate-limit.json') },
    { body: fx('end-turn.json') },
  ]);
  const sleeps: number[] = [];
  const res = await withRetry(() => adapter.chat(baseReq()), {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
  });
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(ft.requests.length, 2);
  assert.deepEqual(sleeps, [3000]);
});
