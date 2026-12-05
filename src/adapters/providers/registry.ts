/**
 * Provider and model registry.
 *
 * Adding a company or model is config, not code:
 * - Built-in providers below. Any OpenAI-compatible endpoint (DeepSeek,
 *   Mistral, Moonshot, Groq, Together, LM Studio, vLLM, llama.cpp server...)
 *   is one entry with kind "openai-compatible".
 * - Users add providers in ~/.benchstick/providers.json and models with
 *   `benchstick models add <provider> <model-id>` (~/.benchstick/models.json).
 *
 * This file does no I/O beyond reading/writing those two local JSON files.
 * API keys are referenced only by environment-variable NAME.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderConfig, ProviderKind } from './types.ts';

function p(
  id: string,
  kind: ProviderKind,
  displayName: string,
  baseUrl: string,
  apiKeyEnv: string | null,
  company: string,
  extra: Partial<Pick<ProviderConfig, 'local' | 'router'>> = {},
): ProviderConfig {
  return { id, kind, displayName, baseUrl, apiKeyEnv, company, local: extra.local ?? false, ...(extra.router ? { router: true } : {}), source: 'builtin' };
}

export const BUILTIN_PROVIDERS: readonly ProviderConfig[] = Object.freeze([
  p('anthropic', 'anthropic', 'Anthropic', 'https://api.anthropic.com/v1', 'ANTHROPIC_API_KEY', 'anthropic'),
  p('openai', 'openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai'),
  p('google', 'google', 'Google Gemini API', 'https://generativelanguage.googleapis.com/v1beta', 'GEMINI_API_KEY', 'google'),
  p('xai', 'openai-compatible', 'xAI', 'https://api.x.ai/v1', 'XAI_API_KEY', 'xai'),
  p('openrouter', 'openai-compatible', 'OpenRouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY', 'router', { router: true }),
  p('deepseek', 'openai-compatible', 'DeepSeek', 'https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY', 'deepseek'),
  p('mistral', 'openai-compatible', 'Mistral', 'https://api.mistral.ai/v1', 'MISTRAL_API_KEY', 'mistral'),
  p('moonshot', 'openai-compatible', 'Moonshot (Kimi)', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY', 'moonshot'),
  p('ollama', 'ollama', 'Ollama (local)', 'http://127.0.0.1:11434', null, 'local', { local: true }),
  p('lmstudio', 'openai-compatible', 'LM Studio (local)', 'http://127.0.0.1:1234/v1', null, 'local', { local: true }),
  p('vllm', 'openai-compatible', 'vLLM (local)', 'http://127.0.0.1:8000/v1', null, 'local', { local: true }),
]);

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

const KINDS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google', 'openai-compatible', 'ollama']);
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_KEYS = new Set(['id', 'kind', 'displayName', 'baseUrl', 'apiKeyEnv', 'company', 'local', 'router']);

export function benchstickDir(): string {
  return process.env['BENCHSTICK_HOME'] ?? join(homedir(), '.benchstick');
}
export function defaultProvidersPath(): string {
  return join(benchstickDir(), 'providers.json');
}
export function defaultModelsPath(): string {
  return join(benchstickDir(), 'models.json');
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readJson(file: string): unknown | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new RegistryError(`cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new RegistryError(`${file} is not valid JSON (${(err as Error).message})`);
  }
}

/**
 * Validate user provider entries. A user entry with a built-in id replaces
 * the built-in (e.g. to point "ollama" at another port).
 */
export function parseUserProviders(json: unknown, file = '<input>'): ProviderConfig[] {
  const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.providers) ? json.providers : null;
  if (!list) throw new RegistryError(`${file}: expected an array of providers or { "providers": [...] }`);
  const seen = new Set<string>();
  return list.map((raw, i) => {
    const w = `${file}: providers[${i}]`;
    if (!isObj(raw)) throw new RegistryError(`${w} must be an object`);
    for (const k of Object.keys(raw)) {
      if (!PROVIDER_KEYS.has(k)) {
        const hint = /key|token|secret/i.test(k) && k !== 'apiKeyEnv'
          ? ' Put the key itself in an environment variable and name it in "apiKeyEnv"; Benchstick never stores keys.'
          : '';
        throw new RegistryError(`${w} has unknown field "${k}".${hint}`);
      }
    }
    const id = raw.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new RegistryError(`${w}.id must match ${ID_RE}`);
    if (seen.has(id)) throw new RegistryError(`${w}.id "${id}" appears twice`);
    seen.add(id);
    if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind)) {
      throw new RegistryError(`${w}.kind must be one of ${[...KINDS].join(', ')}`);
    }
    if (typeof raw.baseUrl !== 'string') throw new RegistryError(`${w}.baseUrl must be a string`);
    let url: URL;
    try {
      url = new URL(raw.baseUrl);
    } catch {
      throw new RegistryError(`${w}.baseUrl is not a valid URL`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RegistryError(`${w}.baseUrl must be http(s)`);
    if (url.username || url.password || url.search) {
      throw new RegistryError(`${w}.baseUrl must not contain credentials or a query string (keys go in environment variables)`);
    }
    const apiKeyEnv = raw.apiKeyEnv ?? null;
    if (apiKeyEnv !== null && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
      throw new RegistryError(`${w}.apiKeyEnv must be an environment variable NAME like "MY_API_KEY" (or null)`);
    }
    const local = raw.local === undefined ? false : raw.local;
    if (typeof local !== 'boolean') throw new RegistryError(`${w}.local must be true/false`);
    const router = raw.router === undefined ? false : raw.router;
    if (typeof router !== 'boolean') throw new RegistryError(`${w}.router must be true/false`);
    const company = raw.company ?? (local ? 'local' : id);
    if (typeof company !== 'string' || company.trim() === '') throw new RegistryError(`${w}.company must be a non-empty string`);
    const displayName = raw.displayName ?? id;
    if (typeof displayName !== 'string') throw new RegistryError(`${w}.displayName must be a string`);
    const cfg: ProviderConfig = {
      id,
      kind: raw.kind as ProviderKind,
      displayName,
      baseUrl: raw.baseUrl.replace(/\/+$/, ''),
      apiKeyEnv: apiKeyEnv as string | null,
      company: company.toLowerCase(),
      local,
      source: 'user',
    };
    if (router) cfg.router = true;
    return cfg;
  });
}

export function loadProviders(file: string = defaultProvidersPath()): ProviderConfig[] {
  const json = readJson(file);
  const user = json === undefined ? [] : parseUserProviders(json, file);
  const userIds = new Set(user.map((u) => u.id));
  return [...BUILTIN_PROVIDERS.filter((b) => !userIds.has(b.id)), ...user];
}

export function findProvider(providers: readonly ProviderConfig[], id: string): ProviderConfig {
  const hit = providers.find((x) => x.id === id);
  if (!hit) {
    throw new RegistryError(`unknown provider "${id}". Known: ${providers.map((x) => x.id).join(', ')}. Add one in ${defaultProvidersPath()}.`);
  }
  return hit;
}

// --- models ------------------------------------------------------------------

export interface ModelRef {
  provider: string;
  model: string;
}

/** "openai:gpt-6.2-sol" or "openrouter:anthropic/claude-opus-5.5". The first ":" splits. */
export function parseModelRef(ref: string): ModelRef {
  const i = ref.indexOf(':');
  if (i <= 0 || i === ref.length - 1) {
    throw new RegistryError(`model must be written provider:model-id, e.g. "anthropic:claude-opus-5-5" (got ${JSON.stringify(ref)})`);
  }
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

export function formatModelRef(r: ModelRef): string {
  return `${r.provider}:${r.model}`;
}

/** Company that made the model: provider's company, or the "vendor/" prefix on routers. */
export function companyOf(provider: ProviderConfig, model: string): string {
  if (provider.router) {
    const slash = model.indexOf('/');
    if (slash > 0) {
      const vendor = model.slice(0, slash).toLowerCase();
      const map: Record<string, string> = { 'x-ai': 'xai', 'meta-llama': 'meta', 'mistralai': 'mistral', 'moonshotai': 'moonshot', 'qwen': 'alibaba' };
      return map[vendor] ?? vendor;
    }
    return 'unknown';
  }
  return provider.company;
}

export interface ModelEntry extends ModelRef {
  /** Overrides the derived company (useful for local models: "alibaba" for qwen). */
  company?: string;
  addedAt: string;
  note?: string;
}

const MODEL_KEYS = new Set(['provider', 'model', 'company', 'addedAt', 'note']);

export function parseModels(json: unknown, file = '<input>'): ModelEntry[] {
  const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.models) ? json.models : null;
  if (!list) throw new RegistryError(`${file}: expected an array of models or { "models": [...] }`);
  return list.map((raw, i) => {
    const w = `${file}: models[${i}]`;
    if (!isObj(raw)) throw new RegistryError(`${w} must be an object`);
    for (const k of Object.keys(raw)) if (!MODEL_KEYS.has(k)) throw new RegistryError(`${w} has unknown field "${k}"`);
    if (typeof raw.provider !== 'string' || raw.provider === '') throw new RegistryError(`${w}.provider must be a string`);
    if (typeof raw.model !== 'string' || raw.model.trim() === '') throw new RegistryError(`${w}.model must be a string`);
    const e: ModelEntry = { provider: raw.provider, model: raw.model.trim(), addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : '' };
    if (typeof raw.company === 'string' && raw.company !== '') e.company = raw.company.toLowerCase();
    if (typeof raw.note === 'string') e.note = raw.note;
    return e;
  });
}

export function loadModels(file: string = defaultModelsPath()): ModelEntry[] {
  const json = readJson(file);
  return json === undefined ? [] : parseModels(json, file);
}

/**
 * Add a model to the user's list (atomic write). Validates the provider id
 * against the known providers. Adding an existing ref updates it.
 */
export function addModel(
  entry: { provider: string; model: string; company?: string; note?: string },
  opts: { providers: readonly ProviderConfig[]; file?: string; now?: () => Date },
): ModelEntry {
  findProvider(opts.providers, entry.provider);
  const model = entry.model.trim();
  if (model === '' || /\s/.test(model)) throw new RegistryError('model id must be non-empty and contain no spaces');
  const file = opts.file ?? defaultModelsPath();
  const list = loadModels(file).filter((m) => !(m.provider === entry.provider && m.model === model));
  const e: ModelEntry = { provider: entry.provider, model, addedAt: (opts.now ?? (() => new Date()))().toISOString() };
  if (entry.company) e.company = entry.company.toLowerCase();
  if (entry.note) e.note = entry.note;
  list.push(e);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ models: list }, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return e;
}
