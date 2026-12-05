/**
 * How Benchstick drives each real coding tool headlessly, and how it reads
 * the tool's machine-readable output.
 *
 * !!! NOT VERIFIED AGAINST THE REAL TOOLS !!!
 * The flags and output shapes below are written from each tool's public
 * documentation as known when P3 was built (Claude Code `-p --output-format
 * json`, Codex CLI `codex exec --json`, Gemini CLI `-p --output-format json`).
 * None of the three tools was installed or run while building this; tests use
 * fake binaries that print these shapes. Flags drift between versions, so:
 *  - every tool's command and arguments can be replaced in
 *    ~/.benchstick/runners.json without a code change (see loadRunnerOverrides);
 *  - flags marked `optional` are only passed when the tool's own --help
 *    mentions them (checked once per batch);
 *  - `benchstick runners` shows, per tool, whether it is installed, its
 *    version, and which of our flags its --help does not mention.
 *
 * Parsers never throw: unknown output yields usage null / cost unknown, and
 * the budget guard then charges the run's high estimate.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Usage } from '../../types.ts';
import { emptyUsage } from '../../types.ts';

export type CliRunnerId = 'claude-code' | 'codex' | 'gemini-cli';

export interface ParsedOutput {
  usage: Usage | null;
  /** Cost the tool itself reported (USD), or null. */
  toolCostUsd: number | null;
  /** Model calls / turns, when the tool says. */
  turns: number | null;
  models: string[];
  isError: boolean;
  errorMessage: string | null;
  finalText: string | null;
}

export interface OptionalFlag {
  /** Looked for in the tool's --help output. */
  flag: string;
  args: string[];
}

export interface CliRunnerDef {
  id: CliRunnerId;
  displayName: string;
  /** Program name looked up on PATH (or an absolute path). */
  command: string;
  /** Placeholders: {prompt} {model} {workspace} {maxBudgetUsd}. */
  args: string[];
  optional: OptionalFlag[];
  helpArgs: string[];
  versionArgs: string[];
  /** API key variables passed through (only these; everything else secret-looking is dropped). */
  keyEnv: string[];
  /** Hosts the allowlist proxy lets through. */
  apiHosts: string[];
  /** Fixed environment (telemetry off, config dir inside the run HOME). Values may use {home}. */
  env: Record<string, string>;
  /** User config copied into the run HOME (paths relative to HOME). Credentials are never copied. */
  userConfig: string[];
  parse(stdout: string, stderr: string): ParsedOutput;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

function emptyParsed(): ParsedOutput {
  return { usage: null, toolCostUsd: null, turns: null, models: [], isError: false, errorMessage: null, finalText: null };
}

/** Last line of `text` that parses as a JSON object (or the whole text). */
export function lastJsonObject(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (t.startsWith('{')) {
    try {
      const v = JSON.parse(t) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // fall through to line scan
    }
  }
  const lines = t.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = (lines[i] as string).trim();
    if (!l.startsWith('{')) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // not JSON
    }
  }
  return null;
}

/**
 * Claude Code `claude -p --output-format json`: one result object
 * {type:"result", subtype, is_error, num_turns, total_cost_usd, result,
 *  usage:{input_tokens, output_tokens, cache_creation_input_tokens,
 *  cache_read_input_tokens}, modelUsage:{<model>:{...}}}.
 */
export function parseClaudeCode(stdout: string): ParsedOutput {
  const out = emptyParsed();
  const o = lastJsonObject(stdout);
  if (!o) {
    out.isError = true;
    out.errorMessage = 'no JSON result from claude';
    return out;
  }
  const u = (o['usage'] ?? null) as Record<string, unknown> | null;
  if (u && typeof u === 'object') {
    const write = num(u['cache_creation_input_tokens']);
    const cc = (u['cache_creation'] ?? null) as Record<string, unknown> | null;
    out.usage = {
      ...emptyUsage(),
      inputTokens: num(u['input_tokens']),
      outputTokens: num(u['output_tokens']),
      cacheReadTokens: num(u['cache_read_input_tokens']),
      cacheWriteTokens: write,
      cacheWrite5mTokens: cc ? num(cc['ephemeral_5m_input_tokens']) : 0,
      cacheWrite1hTokens: cc ? num(cc['ephemeral_1h_input_tokens']) : 0,
    };
  }
  if (typeof o['total_cost_usd'] === 'number' && Number.isFinite(o['total_cost_usd'])) out.toolCostUsd = o['total_cost_usd'] as number;
  if (typeof o['num_turns'] === 'number') out.turns = o['num_turns'] as number;
  const mu = o['modelUsage'];
  if (mu && typeof mu === 'object') out.models = Object.keys(mu as object).sort();
  if (typeof o['result'] === 'string') out.finalText = o['result'] as string;
  const subtype = typeof o['subtype'] === 'string' ? (o['subtype'] as string) : '';
  if (o['is_error'] === true || (subtype !== '' && subtype !== 'success')) {
    out.isError = true;
    out.errorMessage = subtype || (typeof o['result'] === 'string' ? (o['result'] as string).slice(0, 300) : 'error');
  }
  return out;
}

/**
 * Codex CLI `codex exec --json`: JSON Lines. Current shape:
 * {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens"}},
 * {"type":"item.completed","item":{"type":"agent_message","text":...}},
 * {"type":"turn.failed","error":{"message"}}, {"type":"error","message"}.
 * Older versions: {"msg":{"type":"token_count","info":{"total_token_usage":{...}}}}.
 * OpenAI counts cached tokens INSIDE input_tokens; they are split out here.
 */
export function parseCodex(stdout: string): ParsedOutput {
  const out = emptyParsed();
  let input = 0;
  let cached = 0;
  let output = 0;
  let sawUsage = false;
  let turns = 0;
  let legacyTotal: Record<string, unknown> | null = null;
  for (const raw of stdout.split('\n')) {
    const l = raw.trim();
    if (!l.startsWith('{')) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(l) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = e['type'];
    if (type === 'turn.completed') {
      turns++;
      const u = (e['usage'] ?? {}) as Record<string, unknown>;
      input += num(u['input_tokens']);
      cached += num(u['cached_input_tokens']);
      output += num(u['output_tokens']);
      sawUsage = true;
    } else if (type === 'turn.failed') {
      out.isError = true;
      const err = (e['error'] ?? {}) as Record<string, unknown>;
      out.errorMessage = typeof err['message'] === 'string' ? (err['message'] as string) : 'turn failed';
    } else if (type === 'error') {
      out.isError = true;
      out.errorMessage = typeof e['message'] === 'string' ? (e['message'] as string) : 'error';
    } else if (type === 'item.completed') {
      const item = (e['item'] ?? {}) as Record<string, unknown>;
      if (item['type'] === 'agent_message' && typeof item['text'] === 'string') out.finalText = item['text'] as string;
    } else {
      const msg = e['msg'] as Record<string, unknown> | undefined;
      if (msg && msg['type'] === 'token_count') {
        const info = (msg['info'] ?? {}) as Record<string, unknown>;
        const tot = info['total_token_usage'];
        if (tot && typeof tot === 'object') legacyTotal = tot as Record<string, unknown>;
      }
    }
  }
  if (!sawUsage && legacyTotal) {
    input = num(legacyTotal['input_tokens']);
    cached = num(legacyTotal['cached_input_tokens']);
    output = num(legacyTotal['output_tokens']);
    sawUsage = true;
  }
  if (sawUsage) out.usage = { ...emptyUsage(), inputTokens: Math.max(0, input - cached), cacheReadTokens: cached, outputTokens: output };
  if (turns > 0) out.turns = turns;
  if (!sawUsage && !out.isError && out.finalText === null) {
    out.isError = true;
    out.errorMessage = 'no JSON events from codex';
  }
  return out;
}

/**
 * Gemini CLI `gemini -p ... --output-format json`: {"response": string,
 * "stats": {"models": {<model>: {"api": {"totalRequests"}, "tokens": {"prompt",
 * "candidates", "cached", "thoughts", "tool", "total"}}}}, "error"?: {"message"}}.
 * Google counts cached tokens INSIDE prompt; thoughts are billed as output.
 */
export function parseGemini(stdout: string): ParsedOutput & { perModel: Array<{ model: string; usage: Usage; requests: number }> } {
  const out = { ...emptyParsed(), perModel: [] as Array<{ model: string; usage: Usage; requests: number }> };
  const o = lastJsonObject(stdout);
  if (!o) {
    out.isError = true;
    out.errorMessage = 'no JSON result from gemini';
    return out;
  }
  if (typeof o['response'] === 'string') out.finalText = o['response'] as string;
  const err = o['error'];
  if (err && typeof err === 'object') {
    out.isError = true;
    const m = (err as Record<string, unknown>)['message'];
    out.errorMessage = typeof m === 'string' ? m : 'error';
  }
  const stats = (o['stats'] ?? {}) as Record<string, unknown>;
  const models = (stats['models'] ?? null) as Record<string, unknown> | null;
  if (models && typeof models === 'object') {
    let total = emptyUsage();
    let requests = 0;
    for (const [name, v] of Object.entries(models)) {
      const m = (v ?? {}) as Record<string, unknown>;
      const t = (m['tokens'] ?? {}) as Record<string, unknown>;
      const api = (m['api'] ?? {}) as Record<string, unknown>;
      const cachedT = num(t['cached']);
      const u: Usage = {
        ...emptyUsage(),
        inputTokens: Math.max(0, num(t['prompt']) - cachedT),
        cacheReadTokens: cachedT,
        outputTokens: num(t['candidates']) + num(t['thoughts']),
      };
      const r = num(api['totalRequests']);
      out.perModel.push({ model: name, usage: u, requests: r });
      requests += r;
      total = {
        ...total,
        inputTokens: total.inputTokens + u.inputTokens,
        cacheReadTokens: total.cacheReadTokens + u.cacheReadTokens,
        outputTokens: total.outputTokens + u.outputTokens,
      };
    }
    out.models = Object.keys(models).sort();
    out.usage = total;
    if (requests > 0) out.turns = requests;
  }
  return out;
}

export const BUILTIN_RUNNERS: Readonly<Record<CliRunnerId, CliRunnerDef>> = Object.freeze({
  'claude-code': {
    id: 'claude-code',
    displayName: 'Claude Code',
    command: 'claude',
    args: ['-p', '{prompt}', '--output-format', 'json', '--model', '{model}', '--dangerously-skip-permissions'],
    optional: [{ flag: '--max-budget-usd', args: ['--max-budget-usd', '{maxBudgetUsd}'] }],
    helpArgs: ['--help'],
    versionArgs: ['--version'],
    keyEnv: ['ANTHROPIC_API_KEY'],
    apiHosts: ['api.anthropic.com'],
    env: {
      CLAUDE_CONFIG_DIR: '{home}/.claude',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    userConfig: ['.claude/settings.json', '.claude/CLAUDE.md', '.claude/agents', '.claude/skills', '.claude/commands'],
    parse: (stdout) => parseClaudeCode(stdout),
  },
  codex: {
    id: 'codex',
    displayName: 'Codex CLI',
    command: 'codex',
    args: ['exec', '--json', '--model', '{model}', '--sandbox', 'workspace-write', '--cd', '{workspace}', '{prompt}'],
    optional: [{ flag: '--skip-git-repo-check', args: ['--skip-git-repo-check'] }],
    helpArgs: ['exec', '--help'],
    versionArgs: ['--version'],
    keyEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    apiHosts: ['api.openai.com'],
    env: { CODEX_HOME: '{home}/.codex' },
    userConfig: ['.codex/config.toml', '.codex/AGENTS.md', '.codex/prompts'],
    parse: (stdout) => parseCodex(stdout),
  },
  'gemini-cli': {
    id: 'gemini-cli',
    displayName: 'Gemini CLI',
    command: 'gemini',
    args: ['-p', '{prompt}', '--model', '{model}', '--output-format', 'json', '--yolo'],
    optional: [],
    helpArgs: ['--help'],
    versionArgs: ['--version'],
    keyEnv: ['GEMINI_API_KEY'],
    apiHosts: ['generativelanguage.googleapis.com'],
    env: { GEMINI_TELEMETRY_ENABLED: 'false', GEMINI_CLI_NO_RELAUNCH: 'true' },
    userConfig: ['.gemini/settings.json', '.gemini/GEMINI.md', '.gemini/commands'],
    parse: (stdout) => parseGemini(stdout),
  },
});

export class RunnerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerConfigError';
  }
}

/**
 * ~/.benchstick/runners.json: per tool, replace `command`, `args`, `optional`
 * (list of {flag, args}), add `apiHosts` or `env`. Example:
 *   {"codex": {"args": ["exec", "--json", "-m", "{model}", "{prompt}"]}}
 */
export function parseRunnerOverrides(json: unknown, file = '<input>'): Partial<Record<CliRunnerId, Partial<CliRunnerDef>>> {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new RunnerConfigError(`${file}: expected an object keyed by tool (claude-code, codex, gemini-cli)`);
  const out: Partial<Record<CliRunnerId, Partial<CliRunnerDef>>> = {};
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (!(k in BUILTIN_RUNNERS)) throw new RunnerConfigError(`${file}: unknown tool "${k}"`);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RunnerConfigError(`${file}: "${k}" must be an object`);
    const o = v as Record<string, unknown>;
    const def: Partial<CliRunnerDef> = {};
    for (const key of Object.keys(o)) {
      if (!['command', 'args', 'optional', 'apiHosts', 'env'].includes(key)) throw new RunnerConfigError(`${file}: "${k}.${key}" is not configurable`);
    }
    const strArr = (x: unknown, name: string): string[] => {
      if (!Array.isArray(x) || !x.every((s) => typeof s === 'string')) throw new RunnerConfigError(`${file}: "${k}.${name}" must be a list of strings`);
      return x as string[];
    };
    if (o['command'] !== undefined) {
      if (typeof o['command'] !== 'string' || o['command'] === '') throw new RunnerConfigError(`${file}: "${k}.command" must be a string`);
      def.command = o['command'];
    }
    if (o['args'] !== undefined) {
      def.args = strArr(o['args'], 'args');
      if (!def.args.some((a) => a.includes('{prompt}'))) throw new RunnerConfigError(`${file}: "${k}.args" must contain {prompt}`);
    }
    if (o['optional'] !== undefined) {
      if (!Array.isArray(o['optional'])) throw new RunnerConfigError(`${file}: "${k}.optional" must be a list`);
      def.optional = (o['optional'] as unknown[]).map((x, i) => {
        const f = (x ?? {}) as Record<string, unknown>;
        if (typeof f['flag'] !== 'string') throw new RunnerConfigError(`${file}: "${k}.optional[${i}].flag" must be a string`);
        return { flag: f['flag'], args: strArr(f['args'], `optional[${i}].args`) };
      });
    }
    if (o['apiHosts'] !== undefined) def.apiHosts = strArr(o['apiHosts'], 'apiHosts');
    if (o['env'] !== undefined) {
      const e = o['env'];
      if (!e || typeof e !== 'object' || Array.isArray(e) || !Object.values(e).every((s) => typeof s === 'string')) {
        throw new RunnerConfigError(`${file}: "${k}.env" must map names to strings`);
      }
      for (const name of Object.keys(e)) {
        if (/(_API_KEY|_TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name)) throw new RunnerConfigError(`${file}: "${k}.env.${name}": keys come from your environment, not this file`);
      }
      def.env = e as Record<string, string>;
    }
    out[k as CliRunnerId] = def;
  }
  return out;
}

export function loadRunnerOverrides(file: string): Partial<Record<CliRunnerId, Partial<CliRunnerDef>>> {
  if (!existsSync(file)) return {};
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new RunnerConfigError(`${file}: not valid JSON (${(err as Error).message})`);
  }
  return parseRunnerOverrides(json, file);
}

export function runnerDef(id: CliRunnerId, overrides: Partial<Record<CliRunnerId, Partial<CliRunnerDef>>> = {}): CliRunnerDef {
  const base = BUILTIN_RUNNERS[id];
  const o = overrides[id] ?? {};
  return {
    ...base,
    ...(o.command !== undefined && { command: o.command }),
    ...(o.args !== undefined && { args: o.args }),
    ...(o.optional !== undefined && { optional: o.optional }),
    apiHosts: [...base.apiHosts, ...(o.apiHosts ?? [])],
    env: { ...base.env, ...(o.env ?? {}) },
  };
}

/** Replace {placeholders} in an argument template. Unknown placeholders are left as they are. */
export function fillArgs(template: readonly string[], values: Record<string, string>): string[] {
  return template.map((a) => a.replace(/\{(prompt|model|workspace|maxBudgetUsd|home)\}/g, (m, k: string) => values[k] ?? m));
}

/** Optional flags the tool's --help text mentions. */
export function supportedOptional(def: CliRunnerDef, helpText: string): OptionalFlag[] {
  return def.optional.filter((f) => helpText.includes(f.flag));
}

/** Flags in `args` (and optional) that the help text does not mention (for `benchstick runners`). */
export function unknownFlags(def: CliRunnerDef, helpText: string): string[] {
  const flags = [...def.args, ...def.optional.map((o) => o.flag)].filter((a) => /^--?[a-z]/i.test(a) && !a.includes('{'));
  return [...new Set(flags)].filter((f) => !helpText.includes(f));
}
