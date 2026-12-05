/**
 * Offline catalog commands: `providers`, `models list|add`, `prices`.
 *
 * They only read/write local JSON files (~/.benchstick/providers.json,
 * models.json, prices.json) and run under the offline guard. API keys are
 * never printed: `providers` says only whether the named variable is set.
 */
import { parseArgs } from 'node:util';
import {
  addModel,
  companyOf,
  defaultModelsPath,
  findProvider,
  loadModels,
  loadProviders,
  type ModelEntry,
} from '../adapters/providers/registry.ts';
import { BUILTIN_PRICES, PRICE_TABLE_DATE, STALE_AFTER_DAYS, priceTableStatus, type PriceEntry } from '../pricing/prices.ts';
import { loadPriceOverrides, mergePriceTables } from '../pricing/overrides.ts';
import { resolveModel } from '../pricing/resolve.ts';

export interface CatalogIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  providersFile?: string;
  modelsFile?: string;
  pricesFile?: string;
}

const defaultIo = (): CatalogIo => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
  now: () => new Date(),
});

const USAGE = `benchstick providers
benchstick models list [--provider ID]
benchstick models add <provider> <model-id> [--company NAME] [--note TEXT]
benchstick prices [--json]

Common options: --providers-file FILE, --models-file FILE, --prices FILE
`;

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : pad(c, widths[i] ?? 0))).join('  ').trimEnd()).join('\n') + '\n';
}

/** Which built-in provider id serves each price-table company. */
const PRICE_PROVIDER_TO_PROVIDER: Record<string, string> = { anthropic: 'anthropic', openai: 'openai', google: 'google', xai: 'xai' };

export interface CatalogModel {
  provider: string;
  model: string;
  company: string;
  origin: 'builtin' | 'user';
  priced: boolean;
  priceSource: string | null;
}

export function listCatalogModels(
  providersFile: string | undefined,
  modelsFile: string | undefined,
  priceTable: readonly PriceEntry[],
): CatalogModel[] {
  const providers = loadProviders(providersFile);
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  const push = (provider: string, model: string, origin: 'builtin' | 'user', company?: string): void => {
    const key = `${provider}:${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cfg = providers.find((p) => p.id === provider);
    const local = cfg?.local ?? false;
    const price = local ? null : resolveModel(model, priceTable);
    out.push({
      provider,
      model,
      company: company ?? (cfg ? companyOf(cfg, model) : 'unknown'),
      origin,
      priced: local || price !== null,
      priceSource: local ? 'local (free)' : (price?.source ?? null),
    });
  };
  for (const e of BUILTIN_PRICES) {
    const prov = PRICE_PROVIDER_TO_PROVIDER[e.provider];
    if (prov && providers.some((p) => p.id === prov)) push(prov, e.model, 'builtin');
  }
  for (const m of loadModels(modelsFile)) push(m.provider, m.model, 'user', m.company);
  return out;
}

export function runCatalogCommand(argv: string[], io: CatalogIo = defaultIo()): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      provider: { type: 'string' },
      company: { type: 'string' },
      note: { type: 'string' },
      json: { type: 'boolean' },
      'providers-file': { type: 'string' },
      'models-file': { type: 'string' },
      prices: { type: 'string' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const providersFile = values['providers-file'] ?? io.providersFile;
  const modelsFile = values['models-file'] ?? io.modelsFile;
  const pricesFile = values.prices ?? io.pricesFile;
  const [cmd, sub, ...rest] = positionals;

  if (cmd === 'providers') {
    const providers = loadProviders(providersFile);
    const rows = [['ID', 'KIND', 'COMPANY', 'KEY', 'BASE URL']];
    for (const p of providers) {
      const key = p.apiKeyEnv === null ? 'none needed' : `${p.apiKeyEnv} ${io.env[p.apiKeyEnv]?.trim() ? 'set' : 'NOT set'}`;
      rows.push([p.id + (p.source === 'user' ? '*' : ''), p.kind, p.router ? 'many (router)' : p.company, key, p.baseUrl]);
    }
    io.out(table(rows));
    io.out('* = from your providers file. Keys are read from the environment at run time and never stored.\n');
    return 0;
  }

  if (cmd === 'models' && (sub === 'list' || sub === undefined)) {
    const priceTable = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(pricesFile));
    let models = listCatalogModels(providersFile, modelsFile, priceTable);
    if (values.provider) models = models.filter((m) => m.provider === values.provider);
    if (values.json) {
      io.out(`${JSON.stringify(models, null, 2)}\n`);
      return 0;
    }
    const rows = [['MODEL', 'COMPANY', 'FROM', 'PRICE']];
    for (const m of models) rows.push([`${m.provider}:${m.model}`, m.company, m.origin, m.priced ? (m.priceSource ?? '') : 'UNPRICED (add to prices.json)']);
    io.out(table(rows));
    return 0;
  }

  if (cmd === 'models' && sub === 'add') {
    const [provider, model] = rest;
    if (!provider || !model) {
      io.err(`usage: benchstick models add <provider> <model-id>\n`);
      return 1;
    }
    const providers = loadProviders(providersFile);
    const cfg = findProvider(providers, provider);
    const e: ModelEntry = addModel(
      { provider, model, ...(values.company ? { company: values.company } : {}), ...(values.note ? { note: values.note } : {}) },
      { providers, ...(modelsFile ? { file: modelsFile } : {}), now: io.now },
    );
    const priceTable = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(pricesFile));
    const priced = cfg.local || resolveModel(model, priceTable) !== null;
    io.out(`Added ${e.provider}:${e.model} (company: ${e.company ?? companyOf(cfg, model)}) to ${modelsFile ?? defaultModelsPath()}.\n`);
    if (!priced) {
      io.out(
        `No price is known for "${model}". Runs with a cost cap will refuse to start until you add it to ~/.benchstick/prices.json, e.g.\n` +
          `  [{ "provider": "${cfg.company === 'router' ? 'yourcompany' : cfg.company}", "model": "${model}", "input": 1.0, "cachedInput": 0.1, "output": 4.0 }]\n`,
      );
    }
    io.out('Benchstick did not contact the provider: check the id is right with a small `benchstick agent run`.\n');
    return 0;
  }

  if (cmd === 'prices') {
    const overrides = loadPriceOverrides(pricesFile);
    const tableAll = mergePriceTables(BUILTIN_PRICES, overrides);
    const status = priceTableStatus(BUILTIN_PRICES, io.now());
    if (values.json) {
      io.out(`${JSON.stringify({ priceTableDate: PRICE_TABLE_DATE, status, overrides: overrides.length, entries: tableAll }, null, 2)}\n`);
      return 0;
    }
    io.out(`Price table last updated ${PRICE_TABLE_DATE}. USD per 1M tokens, standard tier list prices.\n\n`);
    const srows = [['COMPANY', 'LAST CHECKED', 'AGE', 'MODELS', '']];
    for (const s of status) srows.push([s.provider, s.lastChecked, `${s.ageDays}d`, String(s.models), s.stale ? `STALE (>${STALE_AFTER_DAYS} days): verify or override` : '']);
    io.out(table(srows));
    io.out('\n');
    const rows = [['MODEL', 'COMPANY', 'INPUT', 'CACHED', 'OUTPUT', 'SOURCE']];
    for (const e of tableAll) rows.push([e.model, e.provider, String(e.input), String(e.cacheRead), String(e.output), e.source + (e.tiers?.length ? ' (+long-context tier)' : '')]);
    io.out(table(rows));
    if (overrides.length) io.out(`\n${overrides.length} entr${overrides.length === 1 ? 'y' : 'ies'} from your overrides file win over built-ins.\n`);
    io.out('\n"secondary-source" and "unverified-memory" prices were not confirmed on the company\'s own page. Override any price in ~/.benchstick/prices.json.\n');
    return 0;
  }

  io.err(`Unknown command.\n\n${USAGE}`);
  return 1;
}
