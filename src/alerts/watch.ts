/**
 * New-model alerts (P8), the pure part: config, snapshots, diffs and the
 * re-run plan. No I/O except reading/writing the small JSON files given.
 *
 * Opt-in by design:
 *  - nothing runs on its own. `benchstick watch models` checks once when YOU run
 *    it (or when your own scheduler runs it: cron, launchd, Task Scheduler, a
 *    GitHub Action). Benchstick has no daemon and no update pings.
 *  - it needs the network (each provider's model list), so it is a separate
 *    command, never part of scan/report, and fails cleanly under --offline.
 *  - the first check only records what exists (no alert storm).
 *  - re-running your suite on a new model needs BOTH "rerun.enabled": true in
 *    ~/.benchstick/watch.json AND --rerun on the command line, and always runs
 *    under the hard --budget cap of `benchstick run` (unpriced models refuse to
 *    start, as everywhere else).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface WatchConfig {
  /** Provider ids to check (default: those whose API key is set, plus none of the local ones). */
  providers: string[] | null;
  /** Only alert on ids matching this regex (e.g. "^(claude|gpt|gemini)"); null = all. */
  include: string | null;
  /** Ids matching this regex are ignored (embeddings, tts, image models...). */
  exclude: string;
  rerun: {
    enabled: boolean;
    /** Setups the new model is compared with, e.g. ["agent:anthropic:claude-opus-5-5"]. */
    baseline: string[];
    budgetUsd: number;
    runs: number;
  };
}

export const DEFAULT_EXCLUDE = '(embed|tts|whisper|dall-e|image|audio|realtime|moderation|transcribe|search-preview|guard|rerank)';

export const DEFAULT_WATCH: WatchConfig = {
  providers: null,
  include: null,
  exclude: DEFAULT_EXCLUDE,
  rerun: { enabled: false, baseline: [], budgetUsd: 5, runs: 1 },
};

export function parseWatchConfig(json: unknown): WatchConfig {
  const o = (typeof json === 'object' && json !== null && !Array.isArray(json) ? json : {}) as Record<string, unknown>;
  const r = (typeof o['rerun'] === 'object' && o['rerun'] !== null ? o['rerun'] : {}) as Record<string, unknown>;
  const cfg: WatchConfig = {
    providers: Array.isArray(o['providers']) ? (o['providers'] as unknown[]).filter((x): x is string => typeof x === 'string') : null,
    include: typeof o['include'] === 'string' ? o['include'] : null,
    exclude: typeof o['exclude'] === 'string' ? o['exclude'] : DEFAULT_EXCLUDE,
    rerun: {
      enabled: r['enabled'] === true,
      baseline: Array.isArray(r['baseline']) ? (r['baseline'] as unknown[]).filter((x): x is string => typeof x === 'string') : [],
      budgetUsd: typeof r['budgetUsd'] === 'number' && r['budgetUsd'] > 0 ? r['budgetUsd'] : DEFAULT_WATCH.rerun.budgetUsd,
      runs: typeof r['runs'] === 'number' && Number.isInteger(r['runs']) && r['runs'] >= 1 ? r['runs'] : 1,
    },
  };
  for (const [k, v] of [['include', cfg.include], ['exclude', cfg.exclude]] as const) {
    if (v !== null) {
      try {
        new RegExp(v, 'i');
      } catch {
        throw new Error(`watch.json: "${k}" is not a valid regular expression`);
      }
    }
  }
  return cfg;
}

export function loadWatchConfig(file: string): WatchConfig {
  if (!existsSync(file)) return DEFAULT_WATCH;
  return parseWatchConfig(JSON.parse(readFileSync(file, 'utf8')));
}

/** provider id -> model ids seen, plus when each provider was last checked. */
export interface ModelSnapshot {
  version: 1;
  providers: Record<string, { checkedAt: string; models: string[] }>;
}

export function loadSnapshot(file: string): ModelSnapshot {
  if (!existsSync(file)) return { version: 1, providers: {} };
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as ModelSnapshot;
    return j && j.version === 1 && typeof j.providers === 'object' ? j : { version: 1, providers: {} };
  } catch {
    return { version: 1, providers: {} };
  }
}

export function saveJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

export interface ProviderDiff {
  provider: string;
  firstCheck: boolean;
  added: string[];
  removed: string[];
  total: number;
}

export function diffModels(snapshot: ModelSnapshot, provider: string, now: string[], cfg: WatchConfig): ProviderDiff {
  const prev = snapshot.providers[provider];
  const inc = cfg.include ? new RegExp(cfg.include, 'i') : null;
  const exc = cfg.exclude ? new RegExp(cfg.exclude, 'i') : null;
  const relevant = (id: string): boolean => (!inc || inc.test(id)) && !(exc && exc.test(id));
  if (!prev) return { provider, firstCheck: true, added: [], removed: [], total: now.length };
  const before = new Set(prev.models);
  const after = new Set(now);
  return {
    provider,
    firstCheck: false,
    added: now.filter((m) => !before.has(m) && relevant(m)),
    removed: prev.models.filter((m) => !after.has(m) && relevant(m)),
    total: now.length,
  };
}

export interface RerunPlan {
  setups: string[];
  budgetUsd: number;
  runs: number;
  /** Exact command, printed even when it is not run. */
  command: string;
}

/** Neutral-agent setups for the new models next to the user's baseline (model level: only the model changes). */
export function planRerun(diffs: readonly ProviderDiff[], cfg: WatchConfig, cliName: string): RerunPlan | null {
  const fresh = diffs.flatMap((d) => d.added.map((m) => `agent:${d.provider}:${m}`));
  if (fresh.length === 0) return null;
  const setups = [...new Set([...cfg.rerun.baseline, ...fresh])];
  return {
    setups,
    budgetUsd: cfg.rerun.budgetUsd,
    runs: cfg.rerun.runs,
    command: `${cliName} run --setups ${setups.join(',')} --budget ${cfg.rerun.budgetUsd} --runs ${cfg.rerun.runs}`,
  };
}
