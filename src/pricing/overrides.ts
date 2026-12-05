/**
 * User price overrides: ~/.benchstick/prices.json.
 *
 * The file is either a JSON array of entries or an object `{ "models": [...] }`.
 * Each entry:
 *   {
 *     "model": "claude-opus-5-5",          // required, matched after normalization
 *     "aliases": ["my-opus"],              // optional
 *     "input": 4, "output": 20,            // required, USD per 1M tokens
 *     "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2,   // required
 *     "tiers": [{ "aboveInputTokens": 200000, "input": 8, "output": 30 }],  // optional
 *     "note": "my negotiated rate"         // optional
 *   }
 * "provider" may be omitted (= "anthropic") or name any company ("openai",
 * "google", "xai", "deepseek", ...). For "anthropic" all three cache prices
 * are required. For any other provider cacheWrite5m/cacheWrite1h may be
 * omitted (they default to `input`: those APIs bill cache writes as normal
 * input) and "cachedInput" may be used as another name for "cacheRead".
 * Unknown keys are rejected so a typo like "cache_read" fails loudly
 * instead of being ignored.
 * Every entry gets source 'user-override'. Overrides replace built-in entries
 * with the same (normalized) model id.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PriceEntry, PriceTier } from './prices.ts';
import { normalizeModelId } from './resolve.ts';

export function defaultOverridesPath(): string {
  return join(homedir(), '.benchstick', 'prices.json');
}

export class PriceOverrideError extends Error {
  constructor(file: string, detail: string) {
    super(`Invalid price override file ${file}: ${detail}`);
    this.name = 'PriceOverrideError';
  }
}

const ENTRY_KEYS = new Set([
  'provider', 'model', 'aliases', 'input', 'output', 'cacheWrite5m', 'cacheWrite1h',
  'cacheRead', 'cachedInput', 'tiers', 'note', 'source',
]);
const TIER_KEYS = new Set(['aboveInputTokens', 'input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function price(obj: Record<string, unknown>, key: string, where: string, fail: (m: string) => never): number {
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    fail(`${where}.${key} must be a non-negative finite number (got ${JSON.stringify(v)})`);
  }
  return v as number;
}

function optPrice(obj: Record<string, unknown>, key: string, where: string, fail: (m: string) => never): number | undefined {
  return obj[key] === undefined ? undefined : price(obj, key, where, fail);
}

function checkKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string, fail: (m: string) => never): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) fail(`${where} has unknown field "${k}" (allowed: ${[...allowed].join(', ')})`);
  }
}

export function parsePriceOverrides(json: unknown, file = '<input>'): PriceEntry[] {
  const fail = (m: string): never => {
    throw new PriceOverrideError(file, m);
  };
  let list: unknown;
  if (Array.isArray(json)) list = json;
  else if (isObject(json) && Array.isArray(json.models)) {
    checkKeys(json, new Set(['models', '$schema', 'comment']), 'top level', fail);
    list = json.models;
  } else fail('expected a JSON array of price entries or an object { "models": [...] }');

  const out: PriceEntry[] = [];
  const seen = new Set<string>();
  (list as unknown[]).forEach((raw, i) => {
    const where = `models[${i}]`;
    if (!isObject(raw)) fail(`${where} must be an object`);
    const o = raw as Record<string, unknown>;
    checkKeys(o, ENTRY_KEYS, where, fail);
    if (o.provider !== undefined && (typeof o.provider !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(o.provider))) {
      fail(`${where}.provider must be a lower-case company id such as "anthropic" or "openai" (got ${JSON.stringify(o.provider)})`);
    }
    const provider = (o.provider as string | undefined) ?? 'anthropic';
    if (o.cachedInput !== undefined && o.cacheRead !== undefined) {
      fail(`${where} has both "cachedInput" and "cacheRead"; use one`);
    }
    if (o.cachedInput !== undefined && provider === 'anthropic') {
      fail(`${where}.cachedInput is for non-Anthropic providers; Anthropic entries use cacheRead`);
    }
    if (o.source !== undefined && o.source !== 'user-override') {
      fail(`${where}.source must be omitted (overrides are always "user-override")`);
    }
    if (typeof o.model !== 'string' || normalizeModelId(o.model) === '') {
      fail(`${where}.model must be a non-empty string`);
    }
    const model = o.model as string;
    const norm = normalizeModelId(model);
    if (seen.has(norm)) fail(`${where}.model "${model}" appears more than once`);
    seen.add(norm);

    const input = price(o, 'input', where, fail);
    const output = price(o, 'output', where, fail);
    const strict = provider === 'anthropic';
    const entry: PriceEntry = {
      provider,
      model,
      input,
      output,
      cacheWrite5m: strict ? price(o, 'cacheWrite5m', where, fail) : (optPrice(o, 'cacheWrite5m', where, fail) ?? input),
      cacheWrite1h: strict ? price(o, 'cacheWrite1h', where, fail) : (optPrice(o, 'cacheWrite1h', where, fail) ?? input),
      cacheRead: o.cachedInput !== undefined ? price(o, 'cachedInput', where, fail) : price(o, 'cacheRead', where, fail),
      source: 'user-override',
    };
    if (o.aliases !== undefined) {
      if (!Array.isArray(o.aliases) || !o.aliases.every((a) => typeof a === 'string' && a.trim() !== '')) {
        fail(`${where}.aliases must be an array of non-empty strings`);
      }
      entry.aliases = [...(o.aliases as string[])];
    }
    if (o.note !== undefined) {
      if (typeof o.note !== 'string') fail(`${where}.note must be a string`);
      entry.note = o.note as string;
    }
    if (o.tiers !== undefined) {
      if (!Array.isArray(o.tiers)) fail(`${where}.tiers must be an array`);
      const tiers: PriceTier[] = [];
      (o.tiers as unknown[]).forEach((rt, j) => {
        const tw = `${where}.tiers[${j}]`;
        if (!isObject(rt)) fail(`${tw} must be an object`);
        const t = rt as Record<string, unknown>;
        checkKeys(t, TIER_KEYS, tw, fail);
        const tier: PriceTier = {
          aboveInputTokens: price(t, 'aboveInputTokens', tw, fail),
          input: price(t, 'input', tw, fail),
          output: price(t, 'output', tw, fail),
        };
        const cw5 = optPrice(t, 'cacheWrite5m', tw, fail);
        const cw1 = optPrice(t, 'cacheWrite1h', tw, fail);
        const cr = optPrice(t, 'cacheRead', tw, fail);
        if (cw5 !== undefined) tier.cacheWrite5m = cw5;
        if (cw1 !== undefined) tier.cacheWrite1h = cw1;
        if (cr !== undefined) tier.cacheRead = cr;
        tiers.push(tier);
      });
      const thresholds = tiers.map((t) => t.aboveInputTokens);
      if (new Set(thresholds).size !== thresholds.length) fail(`${where}.tiers has duplicate aboveInputTokens`);
      entry.tiers = tiers;
    }
    out.push(entry);
  });
  return out;
}

/** Load overrides. A missing file yields []. Invalid content throws PriceOverrideError. */
export function loadPriceOverrides(file: string = defaultOverridesPath()): PriceEntry[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new PriceOverrideError(file, `cannot read file (${(err as Error).message})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new PriceOverrideError(file, `not valid JSON (${(err as Error).message})`);
  }
  return parsePriceOverrides(json, file);
}

/** Overrides win by (normalized) model id; built-ins that are not overridden are kept. */
export function mergePriceTables(builtin: readonly PriceEntry[], overrides: readonly PriceEntry[]): PriceEntry[] {
  const overridden = new Set(overrides.map((o) => normalizeModelId(o.model)));
  return [...overrides, ...builtin.filter((b) => !overridden.has(normalizeModelId(b.model)))];
}
