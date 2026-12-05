/**
 * Shared HTTP helpers for provider adapters: key lookup, JSON POST with
 * status -> ProviderError mapping, retry-after parsing, safe error text.
 *
 * Error messages contain: provider id, HTTP status, the provider's own error
 * message (redacted, max 500 chars) and the request origin. They NEVER
 * contain request headers or the API key. As an extra guard, any occurrence
 * of the actual key value in a message is replaced before it is thrown.
 */
import { TransportError, safeOrigin, type HttpTransport } from '../../net/http.ts';
import { OfflineViolationError } from '../../privacy/offline.ts';
import { redactText } from '../../privacy/redact.ts';
import { ProviderError, type ProviderConfig, type ProviderErrorKind } from './types.ts';

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** Read the provider's API key from env. Throws missing_key (never prints the value). */
export function requireApiKey(config: ProviderConfig, env: Readonly<Record<string, string | undefined>>): string | null {
  if (config.apiKeyEnv === null) return null;
  const v = env[config.apiKeyEnv];
  if (v === undefined || v.trim() === '') {
    throw new ProviderError(
      config.id,
      'missing_key',
      `environment variable ${config.apiKeyEnv} is not set. Benchstick reads API keys only from the environment and never stores them.`,
    );
  }
  return v.trim();
}

/** Parse retry-after-ms / retry-after (seconds or HTTP date). */
export function parseRetryAfter(headers: Record<string, string>, now: () => number = Date.now): number | null {
  const ms = headers['retry-after-ms'];
  if (ms !== undefined && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.round(Number(ms));
  const ra = headers['retry-after'];
  if (ra === undefined) return null;
  const t = ra.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  const date = Date.parse(t);
  if (!Number.isNaN(date)) return Math.max(0, date - now());
  return null;
}

export function statusKind(status: number): { kind: ProviderErrorKind; retryable: boolean } {
  if (status === 401) return { kind: 'auth', retryable: false };
  if (status === 403) return { kind: 'permission', retryable: false };
  if (status === 404) return { kind: 'not_found', retryable: false };
  if (status === 408) return { kind: 'timeout', retryable: true };
  if (status === 409) return { kind: 'server', retryable: true };
  if (status === 429) return { kind: 'rate_limit', retryable: true };
  if (status === 503 || status === 529) return { kind: 'overloaded', retryable: true };
  if (status >= 500) return { kind: 'server', retryable: true };
  return { kind: 'bad_request', retryable: false };
}

/** Pull a human message out of the common error body shapes. */
export function extractErrorMessage(body: string): string {
  try {
    const j = JSON.parse(body) as unknown;
    const pick = (v: unknown): string | null => {
      if (typeof v === 'string') return v;
      if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.message === 'string') return o.message;
        if (o.error !== undefined) return pick(o.error);
      }
      return null;
    };
    const m = Array.isArray(j) ? pick(j[0]) : pick(j);
    if (m) return m;
  } catch {
    // not JSON
  }
  return body;
}

export function safeMessage(text: string, secret: string | null): string {
  let t = text;
  if (secret && secret.length >= 4) t = t.split(secret).join('[REDACTED]');
  t = redactText(t);
  return t.length > 500 ? `${t.slice(0, 500)}…` : t;
}

export interface PostJsonOptions {
  config: ProviderConfig;
  transport: HttpTransport;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The API key in use, so it can be scrubbed from any error text. */
  secret: string | null;
  method?: 'GET' | 'POST';
}

export interface JsonResult {
  json: unknown;
  headers: Record<string, string>;
}

/** POST JSON, map failures to ProviderError, parse the JSON reply. */
export async function postJson(o: PostJsonOptions): Promise<JsonResult> {
  const id = o.config.id;
  let res;
  try {
    res = await o.transport({
      method: o.method ?? 'POST',
      url: o.url,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...o.headers },
      ...(o.method === 'GET' ? {} : { body: JSON.stringify(o.body) }),
      timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(o.signal ? { signal: o.signal } : {}),
    });
  } catch (err) {
    if (err instanceof OfflineViolationError) {
      throw new ProviderError(id, 'offline', `blocked by --offline: ${err.message}`);
    }
    if (err instanceof TransportError) {
      const kind: ProviderErrorKind = err.kind === 'timeout' ? 'timeout' : err.kind === 'policy' ? 'policy' : 'network';
      const retryable = err.kind === 'timeout' || err.kind === 'network';
      throw new ProviderError(id, kind, safeMessage(err.message, o.secret), { retryable });
    }
    throw new ProviderError(id, 'network', safeMessage(`request to ${safeOrigin(o.url)} failed: ${(err as Error)?.message ?? String(err)}`, o.secret), {
      retryable: true,
    });
  }
  if (res.status < 200 || res.status >= 300) {
    const { kind, retryable } = statusKind(res.status);
    const shouldRetry = res.headers['x-should-retry'];
    const finalRetryable = shouldRetry === 'true' ? true : shouldRetry === 'false' ? false : retryable;
    throw new ProviderError(id, kind, `HTTP ${res.status} from ${safeOrigin(o.url)}: ${safeMessage(extractErrorMessage(res.body), o.secret)}`, {
      status: res.status,
      retryable: finalRetryable,
      retryAfterMs: parseRetryAfter(res.headers),
    });
  }
  try {
    return { json: JSON.parse(res.body) as unknown, headers: res.headers };
  } catch {
    throw new ProviderError(id, 'bad_response', `HTTP ${res.status} from ${safeOrigin(o.url)} was not JSON: ${safeMessage(res.body.slice(0, 200), o.secret)}`, {
      status: res.status,
    });
  }
}

/** Parse tool-call arguments given as a JSON string. Never throws. */
export function parseArguments(raw: string): { args: Record<string, unknown>; error?: string } {
  if (raw.trim() === '') return { args: {} };
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return { args: v as Record<string, unknown> };
    return { args: {}, error: 'arguments are not a JSON object' };
  } catch (err) {
    return { args: {}, error: `arguments are not valid JSON (${(err as Error).message})` };
  }
}

export function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
