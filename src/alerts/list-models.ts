/**
 * List the models a provider offers right now (P8 new-model alerts).
 *
 * NETWORK: talks to the provider's model-list endpoint through the injected
 * HttpTransport (src/net/http.ts), so the offline guard and --local-only rules
 * apply. Only `benchstick watch models` uses this; scan/report never load it
 * (import-graph test in test/no-network.test.ts).
 *
 * Endpoints (each company's public API docs as known when this was written;
 * not tried against the live APIs from this build):
 *   anthropic          GET {base}/models?limit=1000      x-api-key, anthropic-version
 *   openai, *-compat   GET {base}/models                 Authorization: Bearer
 *   google             GET {base}/models?pageSize=1000   x-goog-api-key  -> models[].name "models/<id>"
 *   ollama             GET {base}/api/tags                -> models[].name
 */
import type { HttpTransport } from '../net/http.ts';
import type { ProviderConfig } from '../adapters/providers/types.ts';

export class ListModelsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListModelsError';
  }
}

export async function listModels(
  p: ProviderConfig,
  transport: HttpTransport,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs = 20_000,
): Promise<string[]> {
  const key = p.apiKeyEnv ? env[p.apiKeyEnv] ?? null : null;
  if (p.apiKeyEnv && !key && !p.local) throw new ListModelsError(`${p.id}: ${p.apiKeyEnv} is not set`);
  const base = p.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  let url: string;
  switch (p.kind) {
    case 'anthropic':
      url = `${base}/models?limit=1000`;
      headers['anthropic-version'] = '2023-06-01';
      if (key) headers['x-api-key'] = key;
      break;
    case 'google':
      url = `${base}/models?pageSize=1000`;
      if (key) headers['x-goog-api-key'] = key;
      break;
    case 'ollama':
      url = `${base}/api/tags`;
      break;
    default:
      url = `${base}/models`;
      if (key) headers['authorization'] = `Bearer ${key}`;
  }
  const res = await transport({ method: 'GET', url, headers, timeoutMs });
  if (res.status < 200 || res.status >= 300) throw new ListModelsError(`${p.id}: model list returned HTTP ${res.status}`);
  let j: unknown;
  try {
    j = JSON.parse(res.body);
  } catch {
    throw new ListModelsError(`${p.id}: model list is not JSON`);
  }
  const o = (typeof j === 'object' && j !== null ? j : {}) as Record<string, unknown>;
  const ids: string[] = [];
  const rows = Array.isArray(o['data']) ? o['data'] : Array.isArray(o['models']) ? o['models'] : [];
  for (const r of rows) {
    if (typeof r !== 'object' || r === null) continue;
    const rec = r as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'] : typeof rec['name'] === 'string' ? rec['name'] : null;
    if (id) ids.push(p.kind === 'google' ? id.replace(/^models\//, '') : id);
  }
  return [...new Set(ids)].sort();
}
