/**
 * Built-in price table for Benchstick (USD per 1M tokens), every company.
 *
 * READ THIS BEFORE TRUSTING A NUMBER:
 * - Costs computed from this table are API-LIST-PRICE EQUIVALENTS. They are
 *   "what this work would have cost if billed per token on that company's own
 *   API (standard tier)", not what anyone actually paid.
 * - Subscription users (Claude Pro / Max, team or enterprise seats) do not pay
 *   per token at all. For them the figure is only a benchstick for comparing
 *   setups, not a bill.
 * - Amazon Bedrock and Google Vertex AI are partner-operated and price Claude
 *   separately (regional / provisioned pricing, different discounts). Model ids
 *   from those platforms are resolved to the first-party entry, so their cost
 *   here is the Anthropic first-party list price, which may differ from the
 *   real Bedrock/Vertex bill.
 * - Batch discounts, fast mode, Priority Tier, data-residency multipliers and
 *   negotiated discounts are NOT modelled.
 * - Prices change. This table is a snapshot dated PRICE_TABLE_DATE and goes
 *   stale; every report shows that date. Users can correct or extend it with
 *   ~/.benchstick/prices.json (see overrides.ts).
 *
 * Each entry carries a `source`:
 * - 'anthropic-reference-2026-11-03': taken from Anthropic's model/pricing
 *   reference as cached on 2026-11-03.
 * - 'official-page-2026-12-02': read from the company's own public pricing
 *   page on 2026-12-02 (OpenAI flagship models, Google Gemini).
 * - 'secondary-source-2026-12-02': from a third-party price tracker on
 *   2026-12-02, NOT confirmed on the company's own page (xAI; some OpenAI
 *   models and OpenAI long-context tiers). Verify before relying on it.
 * - 'unverified-memory': recalled, not checked against a current source.
 *   Treat as a best guess and verify.
 * - 'user-override': loaded from the user's override file.
 *
 * Non-Anthropic notes:
 * - OpenAI, Google and xAI do not charge for cache WRITES separately (writes
 *   are billed as normal input), so cacheWrite5m/cacheWrite1h equal `input`
 *   for them; their adapters report cache writes as 0 anyway. `cacheRead` is
 *   the "cached input" price.
 * - Long-context tiers: OpenAI's apply above 272K prompt tokens, Google's
 *   above 200K, xAI's AT 200K or more (modelled as above 199,999).
 * - Gemini context-cache STORAGE (per hour) is not modelled; implicit caching
 *   has no storage charge.
 * - Routers (OpenRouter) pass through the model company's price; OpenRouter's
 *   fee on credit purchases is not modelled. When OpenRouter reports its own
 *   cost, the agent records it next to the table cost.
 * - Local models (Ollama, LM Studio, vLLM) cost 0 here: electricity and
 *   hardware are not counted.
 * - DeepSeek, Mistral, Moonshot and other companies have NO built-in prices
 *   yet: add them with ~/.benchstick/prices.json (see overrides.ts). Benchstick
 *   reports them as unpriced instead of guessing.
 */

/** When this table was last updated (any provider). Shown in every report. */
export const PRICE_TABLE_DATE = '2026-12-02';

/** When each provider's built-in prices were last checked against a source. */
export const PROVIDER_PRICE_DATES: Readonly<Record<string, string>> = Object.freeze({
  anthropic: '2026-11-03',
  openai: '2026-12-02',
  google: '2026-12-02',
  xai: '2026-12-02',
});

/** Prices older than this many days are flagged as possibly stale. */
export const STALE_AFTER_DAYS = 60;

export type PriceSource =
  | 'anthropic-reference-2026-11-03'
  | 'official-page-2026-12-02'
  | 'secondary-source-2026-12-02'
  | 'unverified-memory'
  | 'user-override';

/**
 * A higher price band that applies to an API call whose prompt
 * (inputTokens + cacheReadTokens + cacheWriteTokens) is STRICTLY greater than
 * `aboveInputTokens`. Omitted cache prices are derived from the tier's input
 * price using the base entry's own ratios (see cost.ts).
 */
export interface PriceTier {
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  cacheRead?: number;
}

export interface PriceEntry {
  /** Company whose list price this is: "anthropic", "openai", "google", "xai", or any user value. */
  provider: string;
  /** Canonical first-party model id, e.g. "claude-opus-5-5". */
  model: string;
  /** Other canonical ids that mean the same model (after normalization). */
  aliases?: string[];
  /** USD per 1M uncached input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-write tokens, 5-minute TTL. */
  cacheWrite5m: number;
  /** USD per 1M cache-write tokens, 1-hour TTL. */
  cacheWrite1h: number;
  /** USD per 1M cache-read tokens. */
  cacheRead: number;
  tiers?: PriceTier[];
  source: PriceSource;
  note?: string;
}

const REF: PriceSource = 'anthropic-reference-2026-11-03';
const MEM: PriceSource = 'unverified-memory';

/** Standard cache-write multipliers: 1.25x input (5m TTL), 2x input (1h TTL). */
function entry(
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  source: PriceSource,
  extra: Partial<Pick<PriceEntry, 'aliases' | 'tiers' | 'note' | 'cacheWrite5m' | 'cacheWrite1h'>> = {},
): PriceEntry {
  const e: PriceEntry = {
    provider: 'anthropic',
    model,
    input,
    output,
    cacheWrite5m: extra.cacheWrite5m ?? input * 1.25,
    cacheWrite1h: extra.cacheWrite1h ?? input * 2,
    cacheRead,
    source,
  };
  if (extra.aliases) e.aliases = extra.aliases;
  if (extra.tiers) e.tiers = extra.tiers;
  if (extra.note) e.note = extra.note;
  return e;
}

const CW_DERIVED = 'Cache-write prices derived as 1.25x (5m) / 2x (1h) of input.';

export const BUILTIN_PRICES: readonly PriceEntry[] = Object.freeze([
  // --- Fable / Mythos -------------------------------------------------------
  entry('claude-fable-5-2', 8, 40, 0.2, REF, { cacheWrite5m: 10, cacheWrite1h: 16 }),
  entry('claude-mythos-5-2', 8, 40, 0.2, REF, { cacheWrite5m: 10, cacheWrite1h: 16 }),
  entry('claude-fable-5-1', 10, 50, 0.25, REF, { note: CW_DERIVED }),
  entry('claude-mythos-5-1', 10, 50, 0.25, REF, { note: CW_DERIVED }),
  entry('claude-fable-5', 10, 50, 1.0, REF, { note: CW_DERIVED }),
  entry('claude-mythos-5', 10, 50, 1.0, REF, { note: CW_DERIVED }),

  // --- Opus -----------------------------------------------------------------
  entry('claude-opus-5-5', 4, 20, 0.2, REF, { note: CW_DERIVED }),
  entry('claude-opus-5', 5, 25, 0.5, REF, { note: CW_DERIVED }),
  entry('claude-opus-4-8', 5, 25, 0.5, REF, { note: CW_DERIVED }),
  entry('claude-opus-4-7', 5, 25, 0.5, REF, { note: CW_DERIVED }),
  entry('claude-opus-4-6', 5, 25, 0.5, REF, { note: CW_DERIVED }),

  // --- Sonnet ---------------------------------------------------------------
  entry('claude-sonnet-5-5', 2, 10, 0.1, REF, { note: CW_DERIVED }),
  entry('claude-sonnet-5', 2, 10, 0.2, REF, { note: CW_DERIVED }),
  entry('claude-sonnet-4-6', 3, 15, 0.3, REF, { note: CW_DERIVED }),

  // --- Haiku ----------------------------------------------------------------
  entry('claude-haiku-5-5', 0.1, 0.5, 0.01, REF, {
    tiers: [{ aboveInputTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 }],
    note:
      'Input/output for both bands verified (<=100K prompt: 0.10/0.50; >100K: 0.50/2.50). ' +
      'Cache read UNVERIFIED: assumed 0.1x input in each band. ' +
      '"100K" assumed to mean 100,000 tokens. ' +
      CW_DERIVED,
  }),
  entry('claude-haiku-4-5', 1, 5, 0.1, REF, { note: CW_DERIVED }),

  // --- Older models: from memory, verify ------------------------------------
  entry('claude-opus-4-5', 5, 25, 0.5, MEM, { note: 'verify' }),
  entry('claude-opus-4-1', 15, 75, 1.5, MEM, { note: 'verify' }),
  entry('claude-opus-4', 15, 75, 1.5, MEM, { aliases: ['claude-opus-4-0'], note: 'verify' }),
  entry('claude-sonnet-4-5', 3, 15, 0.3, MEM, {
    tiers: [{ aboveInputTokens: 200_000, input: 6, output: 22.5 }],
    note: 'verify (long-context tier cache prices derived by ratio)',
  }),
  entry('claude-sonnet-4', 3, 15, 0.3, MEM, {
    aliases: ['claude-sonnet-4-0'],
    tiers: [{ aboveInputTokens: 200_000, input: 6, output: 22.5 }],
    note: 'verify (long-context tier cache prices derived by ratio)',
  }),
  entry('claude-3-7-sonnet', 3, 15, 0.3, MEM, { note: 'verify' }),
  entry('claude-3-5-haiku', 0.8, 4, 0.08, MEM, { note: 'verify' }),

  // ==========================================================================
  // OpenAI (standard tier). Long-context tier (>272K prompt) from a secondary
  // source; cached-input price in that tier derived by ratio.
  ...openaiEntries(),

  // ==========================================================================
  // Google Gemini API (paid tier, standard, text input). Official page.
  ...googleEntries(),

  // ==========================================================================
  // xAI (secondary source; ">=200K" tier modelled as >199,999).
  ...xaiEntries(),
]);

function other(
  provider: string,
  model: string,
  input: number,
  cachedInput: number,
  output: number,
  source: PriceSource,
  extra: { tiers?: PriceTier[]; note?: string; aliases?: string[] } = {},
): PriceEntry {
  const e: PriceEntry = {
    provider,
    model,
    input,
    output,
    cacheWrite5m: input,
    cacheWrite1h: input,
    cacheRead: cachedInput,
    source,
  };
  if (extra.tiers) e.tiers = extra.tiers;
  if (extra.note) e.note = extra.note;
  if (extra.aliases) e.aliases = extra.aliases;
  return e;
}

function openaiEntries(): PriceEntry[] {
  const OFF: PriceSource = 'official-page-2026-12-02';
  const SEC: PriceSource = 'secondary-source-2026-12-02';
  const long = (input: number, output: number): PriceTier[] => [{ aboveInputTokens: 272_000, input, output }];
  const LONG_NOTE = 'Long-context tier (>272K) from a secondary source; cached price there derived by ratio.';
  return [
    other('openai', 'gpt-6.2-astra', 8, 0.4, 40, OFF, { tiers: long(16, 60), note: LONG_NOTE }),
    other('openai', 'gpt-6.2-sol', 2, 0.1, 10, OFF, { tiers: long(4, 15), note: LONG_NOTE }),
    other('openai', 'gpt-6-astra', 10, 1, 50, OFF, { tiers: long(20, 75), note: LONG_NOTE }),
    other('openai', 'gpt-6.1-sol', 2, 0.1, 10, OFF, { tiers: long(4, 15), note: LONG_NOTE }),
    other('openai', 'gpt-6-sol', 2, 0.2, 10, SEC, { tiers: long(4, 15), note: LONG_NOTE }),
    other('openai', 'gpt-6.1-terra', 1, 0.05, 5, SEC, {
      tiers: long(2, 7.5),
      note: 'Secondary source says 1.00/0.05/5.00; OpenAI\'s page showed 0.50/0.025/2.50 in a table whose tier label was not readable (possibly Batch/Flex). Verify.',
    }),
    other('openai', 'gpt-6-luna', 0.1, 0.01, 0.5, SEC, {
      tiers: long(0.2, 0.75),
      note: 'Secondary source says 0.10/0.01/0.50; OpenAI\'s page showed half that in an unlabelled table (possibly Batch/Flex). Verify.',
    }),
    other('openai', 'gpt-5.6-sol', 5, 0.5, 30, OFF, {
      tiers: long(10, 45),
      note: 'Checked on the OpenAI model and pricing pages 2026-12-04, long tier included (>272K: 2x input, 1.5x output, cached 1.00).',
    }),
    other('openai', 'gpt-5.5', 5, 0.5, 30, SEC),
    other('openai', 'gpt-5.4', 2.5, 0.25, 15, SEC),
    other('openai', 'gpt-5.4-mini', 0.75, 0.075, 4.5, SEC),
    other('openai', 'gpt-5.4-nano', 0.2, 0.02, 1.25, SEC, { note: 'deprecated' }),
    other('openai', 'gpt-5.2', 1.75, 0.175, 14, SEC),
    other('openai', 'gpt-5.1', 1.25, 0.125, 10, SEC, { note: 'deprecated' }),
    other('openai', 'gpt-5', 1.25, 0.125, 10, SEC, { note: 'deprecated' }),
    other('openai', 'gpt-5-mini', 0.25, 0.025, 2, SEC, { note: 'deprecated' }),
    other('openai', 'gpt-5-nano', 0.05, 0.005, 0.4, SEC, { note: 'deprecated' }),
  ];
}

function googleEntries(): PriceEntry[] {
  const OFF: PriceSource = 'official-page-2026-12-02';
  const t200 = (input: number, output: number, cacheRead: number): PriceTier[] => [
    { aboveInputTokens: 200_000, input, output, cacheRead },
  ];
  return [
    other('google', 'gemini-3.5-flash', 1.5, 0.15, 9, OFF),
    other('google', 'gemini-3.1-pro-preview', 2, 0.2, 12, OFF, {
      tiers: t200(4, 18, 0.4),
      aliases: ['gemini-3.1-pro-preview-customtools'],
    }),
    other('google', 'gemini-3.1-flash-lite', 0.25, 0.025, 1.5, OFF),
    other('google', 'gemini-3-flash-preview', 0.5, 0.05, 3, OFF),
    other('google', 'gemini-2.5-pro', 1.25, 0.125, 10, OFF, { tiers: t200(2.5, 15, 0.25) }),
    other('google', 'gemini-2.5-flash', 0.3, 0.03, 2.5, OFF),
    other('google', 'gemini-2.5-flash-lite', 0.1, 0.01, 0.4, OFF, { aliases: ['gemini-2.5-flash-lite-preview-09-2025'] }),
  ];
}

function xaiEntries(): PriceEntry[] {
  const SEC: PriceSource = 'secondary-source-2026-12-02';
  const t = (input: number, cached: number, output: number): PriceTier[] => [
    { aboveInputTokens: 199_999, input, output, cacheRead: cached },
  ];
  return [
    other('xai', 'grok-4.7', 2, 0.5, 6, SEC, { tiers: t(4, 1, 12) }),
    other('xai', 'grok-4.6', 2, 0.5, 6, SEC, { tiers: t(4, 1, 12) }),
    other('xai', 'grok-4.5', 2, 0.3, 6, SEC, { tiers: t(4, 0.6, 12) }),
    other('xai', 'grok-4.3', 1.25, 0.2, 2.5, SEC, { tiers: t(2.5, 0.4, 5) }),
    other('xai', 'grok-4.20-0309-reasoning', 1.25, 0.2, 2.5, SEC, { tiers: t(2.5, 0.4, 5) }),
    other('xai', 'grok-4.20-0309-non-reasoning', 1.25, 0.2, 2.5, SEC, { tiers: t(2.5, 0.4, 5) }),
    other('xai', 'grok-build-0.1', 1, 0.2, 2, SEC, { tiers: t(2, 0.4, 4) }),
  ];
}

export interface ProviderPriceStatus {
  provider: string;
  lastChecked: string;
  ageDays: number;
  stale: boolean;
  models: number;
}

/** "Last updated" per provider, with a staleness flag. */
export function priceTableStatus(
  table: readonly PriceEntry[] = BUILTIN_PRICES,
  now: Date = new Date(),
  staleAfterDays: number = STALE_AFTER_DAYS,
): ProviderPriceStatus[] {
  const counts = new Map<string, number>();
  for (const e of table) if (e.source !== 'user-override') counts.set(e.provider, (counts.get(e.provider) ?? 0) + 1);
  const out: ProviderPriceStatus[] = [];
  for (const [provider, models] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
    const lastChecked = PROVIDER_PRICE_DATES[provider] ?? PRICE_TABLE_DATE;
    const ageDays = Math.max(0, Math.floor((now.getTime() - Date.parse(`${lastChecked}T00:00:00Z`)) / 86_400_000));
    out.push({ provider, lastChecked, ageDays, stale: ageDays > staleAfterDays, models });
  }
  return out;
}
