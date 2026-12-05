/**
 * The ONE place in Benchstick that talks to the network.
 *
 * Provider adapters (src/adapters/providers/) never import a network module
 * or call fetch themselves: they receive an `HttpTransport` and call it. In
 * production that transport is `createFetchTransport()` below; in tests it is
 * a recorded/fake transport or a local mock HTTP server.
 *
 * Guarantees:
 * - If the offline guard is on (`--offline`, and always for scan/report), the
 *   transport throws OfflineViolationError BEFORE any socket/DNS work. (The
 *   guard also replaces globalThis.fetch, so this is belt and braces.)
 * - `localOnly: true` refuses every URL whose host is not loopback
 *   (localhost, 127.0.0.0/8, ::1). That is a policy check in this process,
 *   not an OS firewall: it is what `--local-only` promises, no more.
 * - Request headers (which carry API keys) are never put in errors, logs or
 *   return values.
 *
 * Scan code must never import this file: test/no-network.test.ts allowlists
 * it for the text scan and checks the import graph of scan/report separately.
 */
import { isOfflineGuardEnabled, OfflineViolationError } from '../privacy/offline.ts';

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  /** May contain secrets (API keys). Never logged. */
  headers: Record<string, string>;
  body?: string;
  /** Whole-request timeout in milliseconds. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: string;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

/** Thrown for transport-level failures (DNS, refused, reset, timeout, abort). */
export class TransportError extends Error {
  readonly kind: 'network' | 'timeout' | 'aborted' | 'policy';
  constructor(kind: 'network' | 'timeout' | 'aborted' | 'policy', message: string) {
    super(message);
    this.name = 'TransportError';
    this.kind = kind;
  }
}

export interface TransportOptions {
  /** Refuse any non-loopback host. */
  localOnly?: boolean;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/** Checks shared by every real transport. Exported for tests. */
export function checkRequestPolicy(req: HttpRequest, opts: TransportOptions): void {
  if (isOfflineGuardEnabled()) {
    throw new OfflineViolationError(`provider HTTP request (${safeOrigin(req.url)})`);
  }
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw new TransportError('policy', `invalid URL: ${JSON.stringify(req.url.slice(0, 200))}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TransportError('policy', `unsupported URL scheme ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new TransportError('policy', 'URLs with embedded credentials are refused (put keys in environment variables)');
  }
  if (opts.localOnly && !isLoopbackHost(url.hostname)) {
    throw new TransportError('policy', `--local-only: refusing non-loopback host ${url.hostname}`);
  }
}

/** Scheme + host + port only: safe to show (no path/query, which could carry keys). */
export function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '<invalid url>';
  }
}

export function createFetchTransport(opts: TransportOptions = {}): HttpTransport {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    checkRequestPolicy(req, opts);
    const timeout = AbortSignal.timeout(req.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
    let res: Response;
    try {
      const init: RequestInit = { method: req.method, headers: req.headers, signal, redirect: 'error' };
      if (req.body !== undefined) init.body = req.body;
      res = await fetch(req.url, init);
    } catch (err) {
      throw toTransportError(err, req, timeout);
    }
    let body: string;
    try {
      body = await res.text();
    } catch (err) {
      throw toTransportError(err, req, timeout);
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return { status: res.status, headers, body };
  };
}

function toTransportError(err: unknown, req: HttpRequest, timeout: AbortSignal): Error {
  if (err instanceof OfflineViolationError) return err;
  const where = safeOrigin(req.url);
  if (timeout.aborted) return new TransportError('timeout', `request to ${where} timed out after ${req.timeoutMs} ms`);
  if (req.signal?.aborted) return new TransportError('aborted', `request to ${where} was aborted`);
  const cause = (err as { cause?: { code?: string } })?.cause?.code;
  return new TransportError('network', `network error talking to ${where}${cause ? ` (${cause})` : ''}`);
}
