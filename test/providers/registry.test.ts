import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addModel,
  BUILTIN_PROVIDERS,
  companyOf,
  findProvider,
  loadModels,
  loadProviders,
  parseModelRef,
  parseUserProviders,
  RegistryError,
} from '../../src/adapters/providers/registry.ts';
import { withRetry } from '../../src/adapters/providers/retry.ts';
import { extractErrorMessage, parseArguments, parseRetryAfter, requireApiKey, statusKind } from '../../src/adapters/providers/http-json.ts';
import { ProviderError, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { FAKE_KEY } from '../helpers/fake-transport.ts';

test('built-in providers cover the P2 companies and keep keys as env NAMES only', () => {
  const ids = BUILTIN_PROVIDERS.map((p) => p.id);
  for (const id of ['anthropic', 'openai', 'google', 'xai', 'openrouter', 'ollama']) assert.ok(ids.includes(id), id);
  for (const p of BUILTIN_PROVIDERS) {
    if (p.local) assert.equal(p.apiKeyEnv, null, p.id);
    else assert.match(p.apiKeyEnv ?? '', /^[A-Z_]+_API_KEY$/, p.id);
    assert.ok(!p.baseUrl.endsWith('/'), p.id);
    if (p.local) assert.match(p.baseUrl, /^http:\/\/127\.0\.0\.1:/);
    else assert.match(p.baseUrl, /^https:\/\//);
  }
});

test('parseModelRef splits on the first colon (Ollama tags keep theirs)', () => {
  assert.deepEqual(parseModelRef('openai:gpt-6.2-sol'), { provider: 'openai', model: 'gpt-6.2-sol' });
  assert.deepEqual(parseModelRef('ollama:qwen3-coder:30b'), { provider: 'ollama', model: 'qwen3-coder:30b' });
  assert.deepEqual(parseModelRef('openrouter:anthropic/claude-opus-4.5'), { provider: 'openrouter', model: 'anthropic/claude-opus-4.5' });
  for (const bad of ['gpt-6', ':x', 'openai:']) assert.throws(() => parseModelRef(bad), RegistryError);
});

test('companyOf: provider company, or the vendor prefix on routers', () => {
  const get = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id) as ProviderConfig;
  assert.equal(companyOf(get('xai'), 'grok-4.7'), 'xai');
  assert.equal(companyOf(get('openrouter'), 'anthropic/claude-opus-4.5'), 'anthropic');
  assert.equal(companyOf(get('openrouter'), 'x-ai/grok-4.7'), 'xai');
  assert.equal(companyOf(get('openrouter'), 'mistralai/mistral-large'), 'mistral');
  assert.equal(companyOf(get('openrouter'), 'no-slash'), 'unknown');
  assert.equal(companyOf(get('ollama'), 'qwen3:8b'), 'local');
});

test('user providers: validated strictly; keys can never be stored in the file', () => {
  const ok = parseUserProviders([{ id: 'groq', kind: 'openai-compatible', baseUrl: 'https://x.example/v1/', apiKeyEnv: 'GROQ_API_KEY' }]);
  assert.equal(ok[0]?.baseUrl, 'https://x.example/v1');
  assert.equal(ok[0]?.company, 'groq');
  assert.equal(ok[0]?.source, 'user');
  const bad: Array<[unknown, RegExp]> = [
    [[{ id: 'g', kind: 'openai-compatible', baseUrl: 'https://x', apiKey: FAKE_KEY }], /unknown field "apiKey".*never stores keys/],
    [[{ id: 'g', kind: 'openai-compatible', baseUrl: 'https://x', apiKeyEnv: FAKE_KEY }], /environment variable NAME/],
    [[{ id: 'g', kind: 'openai-compatible', baseUrl: 'https://u:p@x' }], /credentials or a query string/],
    [[{ id: 'g', kind: 'openai-compatible', baseUrl: 'https://x/v1?key=abc' }], /credentials or a query string/],
    [[{ id: 'g', kind: 'grpc', baseUrl: 'https://x' }], /kind must be one of/],
    [[{ id: 'G G', kind: 'openai', baseUrl: 'https://x' }], /id must match/],
    [[{ id: 'g', kind: 'openai', baseUrl: 'ftp://x' }], /must be http/],
    [[{ id: 'g', kind: 'openai', baseUrl: 'https://x' }, { id: 'g', kind: 'openai', baseUrl: 'https://y' }], /appears twice/],
    [{ nope: 1 }, /expected an array/],
  ];
  for (const [json, re] of bad) assert.throws(() => parseUserProviders(json), re);
  // the key value never appears in the error text
  try {
    parseUserProviders([{ id: 'g', kind: 'openai-compatible', baseUrl: 'https://x', apiKeyEnv: FAKE_KEY }]);
  } catch (e) {
    assert.ok(!(e as Error).message.includes(FAKE_KEY));
  }
});

test('loadProviders merges the user file over built-ins; findProvider names the choices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-reg-'));
  try {
    const f = join(dir, 'providers.json');
    assert.equal(loadProviders(f).length, BUILTIN_PROVIDERS.length);
    writeFileSync(f, JSON.stringify({ providers: [{ id: 'ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:9', local: true }] }));
    const ps = loadProviders(f);
    assert.equal(ps.length, BUILTIN_PROVIDERS.length);
    assert.equal(findProvider(ps, 'ollama').baseUrl, 'http://127.0.0.1:9');
    assert.throws(() => findProvider(ps, 'nope'), /unknown provider "nope"\. Known: anthropic, openai/);
    writeFileSync(f, '{oops');
    assert.throws(() => loadProviders(f), /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('addModel: atomic write, de-duplicates, validates provider', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-models-'));
  try {
    const file = join(dir, 'sub', 'models.json');
    const now = () => new Date('2026-12-02T00:00:00Z');
    addModel({ provider: 'xai', model: 'grok-5' }, { providers: BUILTIN_PROVIDERS, file, now });
    addModel({ provider: 'xai', model: 'grok-5', note: 'again' }, { providers: BUILTIN_PROVIDERS, file, now });
    addModel({ provider: 'ollama', model: 'qwen3:8b', company: 'Alibaba' }, { providers: BUILTIN_PROVIDERS, file, now });
    const ms = loadModels(file);
    assert.equal(ms.length, 2);
    assert.equal(ms.find((m) => m.model === 'grok-5')?.note, 'again');
    assert.equal(ms.find((m) => m.model === 'qwen3:8b')?.company, 'alibaba');
    assert.throws(() => addModel({ provider: 'zzz', model: 'x' }, { providers: BUILTIN_PROVIDERS, file }), /unknown provider/);
    assert.throws(() => addModel({ provider: 'xai', model: '  ' }, { providers: BUILTIN_PROVIDERS, file }), /non-empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requireApiKey reads env at call time and never echoes the value', () => {
  const cfg = BUILTIN_PROVIDERS.find((p) => p.id === 'openai') as ProviderConfig;
  assert.equal(requireApiKey(cfg, { OPENAI_API_KEY: ` ${FAKE_KEY} ` }), FAKE_KEY);
  assert.throws(() => requireApiKey(cfg, {}), (e: unknown) => e instanceof ProviderError && e.kind === 'missing_key' && /OPENAI_API_KEY is not set/.test(e.message));
  assert.throws(() => requireApiKey(cfg, { OPENAI_API_KEY: '  ' }), /not set/);
  assert.equal(requireApiKey(BUILTIN_PROVIDERS.find((p) => p.id === 'ollama') as ProviderConfig, {}), null);
});

test('http helpers: retry-after forms, status kinds, error text, argument parsing', () => {
  assert.equal(parseRetryAfter({ 'retry-after': '3' }), 3000);
  assert.equal(parseRetryAfter({ 'retry-after-ms': '250' }), 250);
  assert.equal(parseRetryAfter({ 'retry-after': 'Wed, 02 Dec 2026 10:00:10 GMT' }, () => Date.parse('2026-12-02T10:00:00Z')), 10_000);
  assert.equal(parseRetryAfter({}), null);
  assert.deepEqual(statusKind(429), { kind: 'rate_limit', retryable: true });
  assert.deepEqual(statusKind(529), { kind: 'overloaded', retryable: true });
  assert.deepEqual(statusKind(400), { kind: 'bad_request', retryable: false });
  assert.deepEqual(statusKind(401), { kind: 'auth', retryable: false });
  assert.equal(extractErrorMessage('{"error":{"message":"bad model"}}'), 'bad model');
  assert.equal(extractErrorMessage('[{"error":{"message":"gemini style"}}]'), 'gemini style');
  assert.equal(extractErrorMessage('plain text'), 'plain text');
  assert.deepEqual(parseArguments('{"path":"a.ts"}'), { args: { path: 'a.ts' } });
  assert.deepEqual(parseArguments(''), { args: {} });
  assert.match(parseArguments('[1]').error ?? '', /not a JSON object/);
  assert.match(parseArguments('{oops').error ?? '', /not valid JSON/);
});

test('withRetry: retries retryable errors with backoff, honours retry-after, gives up after maxRetries', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const r = await withRetry(
    async () => {
      calls++;
      if (calls < 3) throw new ProviderError('p', 'rate_limit', 'slow down', { status: 429, retryable: true, retryAfterMs: calls === 1 ? 5000 : null });
      return 'ok';
    },
    { sleep: async (ms) => void sleeps.push(ms), random: () => 1, baseDelayMs: 100 },
  );
  assert.equal(r, 'ok');
  assert.deepEqual(sleeps, [5000, 200]);

  let n = 0;
  await assert.rejects(
    withRetry(async () => {
      n++;
      throw new ProviderError('p', 'server', 'boom', { retryable: true });
    }, { maxRetries: 2, sleep: async () => {} }),
    /boom/,
  );
  assert.equal(n, 3);

  let m = 0;
  await assert.rejects(
    withRetry(async () => {
      m++;
      throw new ProviderError('p', 'auth', 'bad key');
    }, { sleep: async () => {} }),
    /bad key/,
  );
  assert.equal(m, 1, 'non-retryable errors are not retried');
});
