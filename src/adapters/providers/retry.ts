/**
 * Retry with exponential backoff + jitter for retryable ProviderErrors
 * (429, 408, 409, 5xx, 529, network, timeout). Honors retry-after, capped.
 * Sleep and randomness are injectable so tests run instantly.
 */
import { ProviderError } from './types.ts';

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Called before each retry (for progress output). */
  onRetry?: (err: ProviderError, attempt: number, delayMs: number) => void;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const maxRetries = o.maxRetries ?? 3;
  const base = o.baseDelayMs ?? 1000;
  const cap = o.maxDelayMs ?? 60_000;
  const sleep = o.sleep ?? defaultSleep;
  const random = o.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ProviderError) || !err.retryable || attempt >= maxRetries) throw err;
      const backoff = Math.min(cap, base * 2 ** attempt) * (0.5 + random() / 2);
      const delay = Math.min(cap, Math.max(backoff, err.retryAfterMs ?? 0));
      o.onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
}
