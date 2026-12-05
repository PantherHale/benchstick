/**
 * The real fetch transport against a local mock HTTP server (loopback only,
 * no outside network). Guard-off behaviour; the guard-on case lives in
 * offline-transport.test.ts because the guard is one-way per process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkRequestPolicy, createFetchTransport, isLoopbackHost, safeOrigin, TransportError } from '../../src/net/http.ts';
import { createAdapter } from '../../src/adapters/providers/index.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { ProviderError, type ProviderConfig } from '../../src/adapters/providers/types.ts';
import { FAKE_KEY } from '../helpers/fake-transport.ts';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function withServer(
  handler: (req: Seen, res: import('node:http').ServerResponse) => void,
  fn: (base: string, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('fetch transport: sends method, headers and body; returns status, lower-cased headers, body', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(201, { 'X-Request-Id': 'req_1', 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    async (base, seen) => {
      const t = createFetchTransport();
      const r = await t({ method: 'POST', url: `${base}/v1/x`, headers: { 'x-test': 'yes' }, body: '{"a":1}', timeoutMs: 5000 });
      assert.equal(r.status, 201);
      assert.equal(r.headers['x-request-id'], 'req_1');
      assert.equal(r.body, '{"ok":true}');
      assert.equal(seen[0]?.method, 'POST');
      assert.equal(seen[0]?.url, '/v1/x');
      assert.equal(seen[0]?.headers['x-test'], 'yes');
      assert.equal(seen[0]?.body, '{"a":1}');
    },
  );
});

test('fetch transport: timeout and connection refused become TransportError', async () => {
  await withServer(
    () => {
      /* never answers */
    },
    async (base) => {
      const t = createFetchTransport();
      await assert.rejects(t({ method: 'GET', url: `${base}/slow`, headers: {}, timeoutMs: 150 }), (e: unknown) => {
        assert.ok(e instanceof TransportError);
        assert.equal(e.kind, 'timeout');
        return true;
      });
    },
  );
  // A port nobody listens on (bind+close to find one).
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  await assert.rejects(
    createFetchTransport()({ method: 'GET', url: `http://127.0.0.1:${port}/`, headers: {}, timeoutMs: 2000 }),
    (e: unknown) => e instanceof TransportError && e.kind === 'network' && !e.message.includes('/'.repeat(2) + 'x'),
  );
});

test('fetch transport: redirects are refused (a redirect could carry the key elsewhere)', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
      res.end();
    },
    async (base) => {
      await assert.rejects(createFetchTransport()({ method: 'GET', url: `${base}/r`, headers: {}, timeoutMs: 2000 }), TransportError);
    },
  );
});

test('--local-only: loopback allowed, everything else refused before any socket', () => {
  for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'foo.localhost']) assert.ok(isLoopbackHost(h), h);
  for (const h of ['api.openai.com', '10.0.0.1', '192.168.1.5', '0.0.0.0', 'localhost.evil.com', '128.0.0.1']) assert.ok(!isLoopbackHost(h), h);
  const req = (url: string) => ({ method: 'POST' as const, url, headers: {}, timeoutMs: 1 });
  assert.throws(() => checkRequestPolicy(req('https://api.openai.com/v1/responses'), { localOnly: true }), /--local-only: refusing non-loopback host api\.openai\.com/);
  assert.doesNotThrow(() => checkRequestPolicy(req('http://127.0.0.1:11434/api/chat'), { localOnly: true }));
  assert.throws(() => checkRequestPolicy(req('https://user:pw@example.com/'), {}), /embedded credentials/);
  assert.throws(() => checkRequestPolicy(req('file:///etc/passwd'), {}), /unsupported URL scheme/);
  assert.equal(safeOrigin('https://example.com/v1/x?key=SECRET'), 'https://example.com');
});

test('end to end: Ollama adapter over a real local socket, through createAdapter', async () => {
  await withServer(
    (req, res) => {
      assert.equal(req.url, '/api/chat');
      assert.equal(req.headers['authorization'], undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'qwen3:8b', message: { role: 'assistant', content: 'hello' }, done_reason: 'stop', prompt_eval_count: 12, eval_count: 3 }));
    },
    async (base) => {
      const cfg: ProviderConfig = { ...(BUILTIN_PROVIDERS.find((p) => p.id === 'ollama') as ProviderConfig), baseUrl: base };
      const adapter = createAdapter(cfg, { transport: createFetchTransport({ localOnly: true }), env: {} });
      const r = await adapter.chat({ model: 'qwen3:8b', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 100 });
      assert.deepEqual(r.message.content, [{ type: 'text', text: 'hello' }]);
      assert.equal(r.usage.inputTokens, 12);
      assert.equal(r.usage.outputTokens, 3);
    },
  );
});

test('end to end: the API key goes only in the auth header, never into a thrown error', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      // A hostile/buggy server echoing the key back.
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${String(req.headers['authorization'])}` } }));
    },
    async (base, seen) => {
      const cfg: ProviderConfig = { ...(BUILTIN_PROVIDERS.find((p) => p.id === 'openai') as ProviderConfig), baseUrl: base };
      const adapter = createAdapter(cfg, { transport: createFetchTransport(), env: { OPENAI_API_KEY: FAKE_KEY } });
      await assert.rejects(
        adapter.chat({ model: 'gpt-6.2-sol', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 10 }),
        (e: unknown) => {
          assert.ok(e instanceof ProviderError);
          assert.equal(e.kind, 'auth');
          assert.ok(!e.message.includes(FAKE_KEY), e.message);
          assert.ok(!(e.stack ?? '').includes(FAKE_KEY));
          return true;
        },
      );
      assert.equal(seen[0]?.headers['authorization'], `Bearer ${FAKE_KEY}`);
      assert.ok(!seen[0]?.url.includes(FAKE_KEY));
      assert.ok(!seen[0]?.body.includes(FAKE_KEY));
    },
  );
});
