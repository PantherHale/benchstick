/**
 * Cache rebuilds: replies that had to write a large part of the conversation
 * back into the prompt cache, and why.
 *
 * A turn normally reads the conversation from the cache (cheap) and writes only
 * what is new. When the cache is lost, the whole context is written again at
 * the cache-write price (1.25x input for 5 minutes, 2x for an hour), about
 * 12-20x the read price. A reply that writes at least REBUILD_MIN_TOKENS is
 * counted as a rebuild and given the first cause that fits, in this order:
 *   session_start  the first reply of the session (unavoidable)
 *   compaction     the context was compacted since the last reply
 *   model_switch   /model was run, or the reply came from a different model
 *                  (each model has its own cache)
 *   idle_long      an hour or more since the last reply (even the 1-hour cache is gone)
 *   idle_short     5 to 60 minutes since the last reply (the 5-minute cache is gone)
 *   new_content    none of the above: a large file, tool output or paste
 *
 * Only the main conversation is checked. Subagent replies are merged into one
 * stream in the log with no agent id, so their own cache history cannot be
 * followed; their cache writes are still in every cost figure.
 */
import { promptTokens, ratesFor } from '../pricing/cost.ts';
import type { PriceEntry } from '../pricing/prices.ts';
import { resolveModel } from '../pricing/resolve.ts';
import type { AssistantEvent, Session, Usage } from '../types.ts';

export const REBUILD_MIN_TOKENS = 60_000;
const SHORT_IDLE_MS = 5 * 60 * 1000;
const LONG_IDLE_MS = 60 * 60 * 1000;
const SYNTHETIC = '<synthetic>';

export type RebuildCause = 'session_start' | 'compaction' | 'model_switch' | 'idle_long' | 'idle_short' | 'new_content';

export interface CacheRebuild {
  at: string;
  model: string;
  cause: RebuildCause;
  /** Tokens written to the cache by this reply. */
  tokens: number;
  /** Price of those writes; null when the model has no price. */
  usd: number | null;
  /** What the writes cost beyond reading the same tokens from cache; null when unpriced. */
  extraUsd: number | null;
}

/** Price of a call's cache writes, and of the same tokens read from cache instead. Null when unpriced. */
export function cacheWriteCost(model: string, usage: Usage, table: readonly PriceEntry[]): { write: number; asRead: number } | null {
  const entry = resolveModel(model, table);
  if (!entry) return null;
  const r = ratesFor(entry, promptTokens(usage));
  let w5 = usage.cacheWrite5mTokens;
  const w1 = usage.cacheWrite1hTokens;
  // Same rule as the cost module: writes not covered by the 5m/1h breakdown are priced at the 5m rate.
  if (w5 + w1 < usage.cacheWriteTokens) w5 += usage.cacheWriteTokens - (w5 + w1);
  return {
    write: (w5 * r.cacheWrite5m + w1 * r.cacheWrite1h) / 1_000_000,
    asRead: ((w5 + w1) * r.cacheRead) / 1_000_000,
  };
}

/** Rebuilds on the session's main conversation, in order. */
export function cacheRebuilds(session: Session, table: readonly PriceEntry[]): CacheRebuild[] {
  const out: CacheRebuild[] = [];
  let last: AssistantEvent | null = null;
  let compacted = false;
  let modelCommand = false;
  for (const e of session.events) {
    if (e.isSidechain) continue;
    if (e.kind === 'compact') compacted = true;
    if (e.kind === 'user_prompt' && e.slashCommand === '/model') modelCommand = true;
    if (e.kind !== 'assistant' || e.model === SYNTHETIC) continue;
    if (e.usage.cacheWriteTokens >= REBUILD_MIN_TOKENS) {
      const gap = last ? Date.parse(e.timestamp) - Date.parse(last.timestamp) : NaN;
      const cause: RebuildCause =
        last === null ? 'session_start'
        : compacted ? 'compaction'
        : modelCommand || e.model !== last.model ? 'model_switch'
        : gap >= LONG_IDLE_MS ? 'idle_long'
        : gap >= SHORT_IDLE_MS ? 'idle_short'
        : 'new_content';
      const price = cacheWriteCost(e.model, e.usage, table);
      out.push({
        at: e.timestamp,
        model: e.model,
        cause,
        tokens: e.usage.cacheWriteTokens,
        usd: price ? price.write : null,
        extraUsd: price ? price.write - price.asRead : null,
      });
    }
    last = e;
    compacted = false;
    modelCommand = false;
  }
  return out;
}

export interface RebuildCauseRow {
  cause: RebuildCause;
  rebuilds: number;
  tokens: number;
  usd: number;
  extraUsd: number;
}

export interface RebuildSummary {
  rebuilds: number;
  tokens: number;
  /** Price of all rebuild writes (priced models only). */
  usd: number;
  /** Cost beyond reading the same tokens from cache. */
  extraUsd: number;
  /** Rebuilds on models with no price: counted, not priced. */
  unpriced: number;
  /** Most costly first. */
  byCause: RebuildCauseRow[];
}

export function summarizeRebuilds(hits: readonly CacheRebuild[]): RebuildSummary {
  const rows = new Map<RebuildCause, RebuildCauseRow>();
  const s: RebuildSummary = { rebuilds: hits.length, tokens: 0, usd: 0, extraUsd: 0, unpriced: 0, byCause: [] };
  for (const h of hits) {
    const row = rows.get(h.cause) ?? { cause: h.cause, rebuilds: 0, tokens: 0, usd: 0, extraUsd: 0 };
    row.rebuilds++;
    row.tokens += h.tokens;
    s.tokens += h.tokens;
    if (h.usd === null) s.unpriced++;
    row.usd += h.usd ?? 0;
    row.extraUsd += h.extraUsd ?? 0;
    s.usd += h.usd ?? 0;
    s.extraUsd += h.extraUsd ?? 0;
    rows.set(h.cause, row);
  }
  s.byCause = [...rows.values()].sort((a, b) => b.usd - a.usd || b.rebuilds - a.rebuilds);
  return s;
}
