/**
 * Cost computation.
 *
 * Results are API-LIST-PRICE EQUIVALENTS in USD: what the logged token usage
 * would cost if billed per token on the model company's own API (standard
 * tier) at the prices in the table (dated per company, see prices.ts). Subscription (Pro/Max) users do
 * not pay per token, so for them this is "what it would cost on the API".
 * Bedrock/Vertex bills differ. Batch, fast mode and discounts are not modelled.
 *
 * Tier selection is per API call: a call's prompt size is
 * inputTokens + cacheReadTokens + cacheWriteTokens, and the tier with the
 * largest `aboveInputTokens` strictly below that size applies to the WHOLE
 * call (input, output and cache components).
 */
import type { AssistantEvent, CostBreakdown, Task, Usage } from '../types.ts';
import { PRICE_TABLE_DATE, type PriceEntry } from './prices.ts';
import { resolveModel } from './resolve.ts';

export const SYNTHETIC_MODEL = '<synthetic>';

export interface CallRates {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface CallCost {
  usd: number | null;
  /** True when cache writes had no 5m/1h breakdown and were priced at the 5m rate. */
  assumedWrite5m: boolean;
  /** True when the 5m/1h breakdown did not add up to cacheWriteTokens. */
  inconsistentWriteBreakdown: boolean;
}

export function promptTokens(u: Usage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

/**
 * Rates for one call. Tier cache prices that are not given are derived from
 * the tier's input price using the base entry's own cache/input ratios.
 */
export function ratesFor(entry: PriceEntry, promptSize: number): CallRates {
  const base: CallRates = {
    input: entry.input,
    output: entry.output,
    cacheWrite5m: entry.cacheWrite5m,
    cacheWrite1h: entry.cacheWrite1h,
    cacheRead: entry.cacheRead,
  };
  let tier = null;
  for (const t of entry.tiers ?? []) {
    if (promptSize > t.aboveInputTokens && (tier === null || t.aboveInputTokens > tier.aboveInputTokens)) tier = t;
  }
  if (!tier) return base;
  const scale = (baseRate: number): number => (entry.input > 0 ? (baseRate * tier.input) / entry.input : baseRate);
  return {
    input: tier.input,
    output: tier.output,
    cacheWrite5m: tier.cacheWrite5m ?? scale(entry.cacheWrite5m),
    cacheWrite1h: tier.cacheWrite1h ?? scale(entry.cacheWrite1h),
    cacheRead: tier.cacheRead ?? scale(entry.cacheRead),
  };
}

function isZeroUsage(u: Usage): boolean {
  return (
    u.inputTokens === 0 && u.outputTokens === 0 && u.cacheWriteTokens === 0 &&
    u.cacheWrite5mTokens === 0 && u.cacheWrite1hTokens === 0 && u.cacheReadTokens === 0
  );
}

/** Cost of one API call with diagnostics. */
export function costForCallDetailed(model: string, usage: Usage, table: readonly PriceEntry[]): CallCost {
  const result: CallCost = { usd: null, assumedWrite5m: false, inconsistentWriteBreakdown: false };
  if (model === SYNTHETIC_MODEL) {
    result.usd = 0;
    return result;
  }
  const entry = resolveModel(model, table);
  if (!entry) return result;

  const r = ratesFor(entry, promptTokens(usage));

  // Cache writes: use the TTL breakdown when it accounts for the total.
  let w5 = usage.cacheWrite5mTokens;
  let w1 = usage.cacheWrite1hTokens;
  const split = w5 + w1;
  if (split !== usage.cacheWriteTokens) {
    if (split === 0) {
      // No breakdown in the log: price every write at the 5m rate (the
      // cheaper, default TTL). Underestimates if 1h caching was used.
      w5 = usage.cacheWriteTokens;
      result.assumedWrite5m = usage.cacheWriteTokens > 0;
    } else if (split < usage.cacheWriteTokens) {
      // Partial breakdown: remainder at the 5m rate.
      w5 += usage.cacheWriteTokens - split;
      result.inconsistentWriteBreakdown = true;
      result.assumedWrite5m = true;
    } else {
      // Breakdown exceeds the total: trust the more specific breakdown.
      result.inconsistentWriteBreakdown = true;
    }
  }

  result.usd =
    (usage.inputTokens * r.input +
      usage.outputTokens * r.output +
      w5 * r.cacheWrite5m +
      w1 * r.cacheWrite1h +
      usage.cacheReadTokens * r.cacheRead) /
    1_000_000;
  return result;
}

/** USD for one API call, or null if the model has no price entry. '<synthetic>' costs 0. */
export function costForCall(model: string, usage: Usage, table: readonly PriceEntry[]): number | null {
  return costForCallDetailed(model, usage, table).usd;
}

/** CostBreakdown plus human-readable notes about assumptions made. */
export interface TaskCost extends CostBreakdown {
  notes: string[];
}

/**
 * Sum costs over every AssistantEvent in the task, sidechain (subagent) calls
 * included. If any call's model is unpriced, usd is null and the model is
 * listed in unpricedModels. A call with all-zero usage costs 0 even if its
 * model is unknown (nothing to price).
 */
export function costForTask(
  task: Task,
  table: readonly PriceEntry[],
  priceTableDate: string = PRICE_TABLE_DATE,
): TaskCost {
  let total = 0;
  const unpriced = new Set<string>();
  let assumed5mCalls = 0;
  let inconsistentCalls = 0;
  for (const ev of task.events) {
    if (ev.kind !== 'assistant') continue;
    const a: AssistantEvent = ev;
    if (isZeroUsage(a.usage)) continue;
    const c = costForCallDetailed(a.model, a.usage, table);
    if (c.usd === null) {
      unpriced.add(a.model);
      continue;
    }
    total += c.usd;
    if (c.assumedWrite5m) assumed5mCalls++;
    if (c.inconsistentWriteBreakdown) inconsistentCalls++;
  }
  const notes: string[] = [];
  if (assumed5mCalls > 0) {
    notes.push(
      `${assumed5mCalls} call(s) had cache writes without a 5m/1h breakdown; priced at the 5-minute rate (understates cost if 1-hour caching was used).`,
    );
  }
  if (inconsistentCalls > 0) {
    notes.push(`${inconsistentCalls} call(s) had a cache-write breakdown that did not match the total.`);
  }
  const unpricedModels = [...unpriced].sort();
  return {
    usd: unpricedModels.length > 0 ? null : total,
    unpricedModels,
    priceTableDate,
    notes,
  };
}
