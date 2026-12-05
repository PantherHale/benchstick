/**
 * With the offline guard on, provider calls fail BEFORE any request: a local
 * mock server (listening is not blocked) must receive zero requests.
 * Separate file because the guard is one-way for the whole process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { enableOfflineGuard, OfflineViolationError } from '../../src/privacy/offline.ts';
import { createFetchTransport } from '../../src/net/http.ts';
import { createAdapter } from '../../src/adapters/providers/index.ts';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { ProviderError, type ProviderConfig } from '../../src/adapters/providers/types.ts';

test('--offline: every provider kind is blocked before any request reaches the server', async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  enableOfflineGuard();
  try {
    await assert.rejects(
      createFetchTransport()({ method: 'GET', url: `${base}/x`, headers: {}, timeoutMs: 1000 }),
      (e: unknown) => e instanceof OfflineViolationError,
    );
    for (const id of ['anthropic', 'openai', 'google', 'xai', 'openrouter', 'ollama']) {
      const cfg: ProviderConfig = { ...(BUILTIN_PROVIDERS.find((p) => p.id === id) as ProviderConfig), baseUrl: base };
      const env = cfg.apiKeyEnv ? { [cfg.apiKeyEnv]: 'fake-key-for-offline-test' } : {};
      const adapter = createAdapter(cfg, { transport: createFetchTransport(), env });
      await assert.rejects(
        adapter.chat({ model: 'm', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 10 }),
        (e: unknown) => e instanceof ProviderError && e.kind === 'offline' && !e.retryable,
        id,
      );
    }
    assert.equal(hits, 0, 'a request reached the server while offline');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
