/**
 * Fake HttpTransport for provider adapter tests: replays canned responses in
 * order and records every request (url, method, parsed body, header NAMES and
 * values) so tests can assert on the exact wire shape. No sockets.
 */
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/net/http.ts';

export interface CannedResponse {
  status?: number;
  headers?: Record<string, string>;
  /** Object -> JSON.stringify'd; string -> sent as-is. */
  body: unknown;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string | undefined;
  timeoutMs: number;
}

export interface FakeTransport {
  transport: HttpTransport;
  requests: RecordedRequest[];
  /** Remaining queued responses. */
  pending(): number;
}

/** Each queue item is a canned response or an Error to throw (transport failure). */
export function fakeTransport(queue: Array<CannedResponse | Error>): FakeTransport {
  const q = [...queue];
  const requests: RecordedRequest[] = [];
  const transport: HttpTransport = async (req: HttpRequest): Promise<HttpResponse> => {
    let body: unknown = undefined;
    if (req.body !== undefined) {
      try {
        body = JSON.parse(req.body);
      } catch {
        body = req.body;
      }
    }
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body, rawBody: req.body, timeoutMs: req.timeoutMs });
    const next = q.shift();
    if (next === undefined) throw new Error(`fakeTransport: no canned response left for ${req.method} ${req.url}`);
    if (next instanceof Error) throw next;
    return {
      status: next.status ?? 200,
      headers: Object.fromEntries(Object.entries(next.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof next.body === 'string' ? next.body : JSON.stringify(next.body),
    };
  };
  return { transport, requests, pending: () => q.length };
}

/** A key-shaped fake value that must never show up anywhere but the auth header. */
export const FAKE_KEY = 'sk-test-FAKEKEY-0123456789abcdefABCDEF';
