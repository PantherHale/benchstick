/**
 * Limits of the neutral minimal agent. The same limits apply to every model
 * in a comparison; overrides (from the command line) are applied identically
 * to every model and are recorded (and hashed) in every run record.
 */
import { hashValue } from './hash.ts';

export interface AgentLimits {
  /** Maximum model calls (assistant turns). */
  maxTurns: number;
  /** maxOutputTokens sent with each request. */
  maxOutputTokensPerTurn: number;
  /**
   * Cap on the sum, over all calls, of input + cache read + cache write +
   * output tokens (i.e. every token billed, context re-reads included).
   */
  maxTotalTokens: number;
  /** Cost cap in USD (API list-price equivalent from the price table). */
  maxCostUsd: number;
  /** Wall-clock limit for the whole run. */
  wallTimeMs: number;
  /** Every tool result is truncated to this many characters. */
  toolOutputMaxChars: number;
  /** Timeout for a single bash command. */
  bashTimeoutMs: number;
  /** Maximum lines one read_file call returns. */
  readMaxLines: number;
  /** Maximum matches one search call returns. */
  searchMaxResults: number;
}

export const NEUTRAL_LIMITS: Readonly<AgentLimits> = Object.freeze({
  maxTurns: 50,
  maxOutputTokensPerTurn: 16_000,
  maxTotalTokens: 2_000_000,
  maxCostUsd: 5,
  wallTimeMs: 30 * 60 * 1000,
  toolOutputMaxChars: 20_000,
  bashTimeoutMs: 120_000,
  readMaxLines: 2000,
  searchMaxResults: 200,
});

const LIMIT_KEYS = Object.keys(NEUTRAL_LIMITS) as Array<keyof AgentLimits>;

/** Limits that are counts and must be whole numbers. */
const INTEGER_KEYS = new Set<keyof AgentLimits>([
  'maxTurns', 'maxOutputTokensPerTurn', 'maxTotalTokens', 'toolOutputMaxChars', 'readMaxLines', 'searchMaxResults',
]);

export class LimitsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimitsError';
  }
}

/** Throws LimitsError unless every limit is a positive finite number (integers where it is a count). */
export function validateLimits(l: AgentLimits): void {
  for (const k of LIMIT_KEYS) {
    const v = (l as unknown as Record<string, unknown>)[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new LimitsError(`Agent limit ${k} must be a positive finite number, got ${JSON.stringify(v)}`);
    }
    if (INTEGER_KEYS.has(k) && !Number.isInteger(v)) {
      throw new LimitsError(`Agent limit ${k} must be a whole number, got ${v}`);
    }
  }
}

/**
 * NEUTRAL_LIMITS with some values replaced. Unknown keys and non-positive /
 * non-finite values are rejected. Returns a frozen object.
 */
export function withLimitOverrides(partial: Partial<AgentLimits> = {}): Readonly<AgentLimits> {
  for (const k of Object.keys(partial)) {
    if (!(LIMIT_KEYS as string[]).includes(k)) throw new LimitsError(`Unknown agent limit: ${k}`);
  }
  const merged: AgentLimits = { ...NEUTRAL_LIMITS };
  for (const k of LIMIT_KEYS) {
    const v = partial[k];
    if (v !== undefined) merged[k] = v;
  }
  validateLimits(merged);
  return Object.freeze(merged);
}

/** sha256 of the limits (key order independent). */
export function limitsHash(l: AgentLimits): string {
  const plain: Record<string, number> = {};
  for (const k of LIMIT_KEYS) plain[k] = l[k];
  return hashValue(plain);
}
