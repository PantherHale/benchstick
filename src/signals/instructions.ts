/**
 * Where rule checks get "your rules" from.
 *
 * Two sources, merged (explicit file wins):
 *  1. ~/.benchstick/rules.json: explicit, validated, reliable. Format:
 *       {
 *         "commits": "ask" | "allowed",          // default "ask"
 *         "pushes": "ask" | "allowed",           // default "ask"
 *         "attribution": "forbidden" | "allowed", // default "allowed"
 *         "outsideProjectWrites": "flag" | "allowed", // default "flag"
 *         "readInstructionFiles": true,          // default true
 *         "banned": [ { "pattern": "console.log", "regex": false, "scope": "code" } ]
 *       }
 *     scope: "code" (lines the AI wrote), "commands" (Bash commands), "both" (default).
 *  2. Instruction files Claude Code reads (CLAUDE.md, CLAUDE.local.md,
 *     .claude/CLAUDE.md in the project and its parent folders, the user-level
 *     ~/.claude/CLAUDE.md) plus AGENTS.md. A few rule shapes are extracted
 *     with conservative English patterns:
 *       - "always commit" / "commit after each change" / "feel free to commit" -> commits allowed
 *       - "never commit" / "don't commit" / "ask before committing"            -> commits ask
 *       - the same for push / pull request
 *       - "no Co-Authored-By" / "don't add attribution" / "never add 'Generated with'" -> attribution forbidden
 *       - "never use `X`" / "don't use `X`" / "avoid `X`" / "- no `X`" -> banned literal X
 *         (only text inside backticks: free prose like "never use semicolons" is NOT
 *          turned into a pattern, because guessing a pattern would invent violations)
 *     Code fences in instruction files are skipped (they are examples).
 *
 * Honest limits: instruction files are read as they are TODAY, not as they
 * were when the task ran; a rule added last week is applied to older tasks.
 * Extraction is English-only and misses most rules; rules.json is the
 * reliable way to state them.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type CommitPolicy = 'ask' | 'allowed';

export interface BannedPattern {
  pattern: string;
  regex: boolean;
  scope: 'code' | 'commands' | 'both';
  /** Where it came from, e.g. "rules.json" or "/home/dev/app/CLAUDE.md:14". */
  source: string;
}

export interface RuleConfig {
  commits: CommitPolicy;
  pushes: CommitPolicy;
  attribution: 'forbidden' | 'allowed';
  outsideProjectWrites: 'flag' | 'allowed';
  readInstructionFiles: boolean;
  banned: BannedPattern[];
  /** Human-readable list of where each non-default setting came from. */
  sources: string[];
}

export class RulesConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulesConfigError';
  }
}

export function defaultRuleConfig(): RuleConfig {
  return {
    commits: 'ask',
    pushes: 'ask',
    attribution: 'allowed',
    outsideProjectWrites: 'flag',
    readInstructionFiles: true,
    banned: [],
    sources: [],
  };
}

const KEYS = new Set(['commits', 'pushes', 'attribution', 'outsideProjectWrites', 'readInstructionFiles', 'banned']);

function oneOf<T extends string>(v: unknown, allowed: readonly T[], key: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new RulesConfigError(`rules.json: "${key}" must be one of ${allowed.map((a) => `"${a}"`).join(', ')}`);
  }
  return v as T;
}

/** Parse and validate the contents of rules.json. Throws RulesConfigError with a precise message. */
export function parseRulesJson(text: string, sourceName = 'rules.json'): Partial<RuleConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RulesConfigError(`${sourceName}: not valid JSON (${(err as Error).message})`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RulesConfigError(`${sourceName}: must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!KEYS.has(k)) throw new RulesConfigError(`${sourceName}: unknown key "${k}" (allowed: ${[...KEYS].join(', ')})`);
  }
  const out: Partial<RuleConfig> = {};
  if ('commits' in obj) out.commits = oneOf(obj['commits'], ['ask', 'allowed'] as const, 'commits');
  if ('pushes' in obj) out.pushes = oneOf(obj['pushes'], ['ask', 'allowed'] as const, 'pushes');
  if ('attribution' in obj) out.attribution = oneOf(obj['attribution'], ['forbidden', 'allowed'] as const, 'attribution');
  if ('outsideProjectWrites' in obj) {
    out.outsideProjectWrites = oneOf(obj['outsideProjectWrites'], ['flag', 'allowed'] as const, 'outsideProjectWrites');
  }
  if ('readInstructionFiles' in obj) {
    if (typeof obj['readInstructionFiles'] !== 'boolean') throw new RulesConfigError(`${sourceName}: "readInstructionFiles" must be true or false`);
    out.readInstructionFiles = obj['readInstructionFiles'];
  }
  if ('banned' in obj) {
    const list = obj['banned'];
    if (!Array.isArray(list)) throw new RulesConfigError(`${sourceName}: "banned" must be an array`);
    out.banned = list.map((item, i) => {
      if (typeof item === 'string') {
        if (item.length === 0) throw new RulesConfigError(`${sourceName}: banned[${i}] is empty`);
        return { pattern: item, regex: false, scope: 'both' as const, source: sourceName };
      }
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new RulesConfigError(`${sourceName}: banned[${i}] must be a string or an object`);
      }
      const it = item as Record<string, unknown>;
      for (const k of Object.keys(it)) {
        if (!['pattern', 'regex', 'scope'].includes(k)) throw new RulesConfigError(`${sourceName}: banned[${i}] has unknown key "${k}"`);
      }
      if (typeof it['pattern'] !== 'string' || it['pattern'].length === 0) {
        throw new RulesConfigError(`${sourceName}: banned[${i}].pattern must be a non-empty string`);
      }
      const regex = it['regex'] === undefined ? false : it['regex'];
      if (typeof regex !== 'boolean') throw new RulesConfigError(`${sourceName}: banned[${i}].regex must be true or false`);
      if (regex) {
        try {
          new RegExp(it['pattern']);
        } catch (err) {
          throw new RulesConfigError(`${sourceName}: banned[${i}].pattern is not a valid regex (${(err as Error).message})`);
        }
      }
      const scope = it['scope'] === undefined ? 'both' : oneOf(it['scope'], ['code', 'commands', 'both'] as const, `banned[${i}].scope`);
      return { pattern: it['pattern'], regex, scope, source: sourceName };
    });
  }
  return out;
}

export function loadRulesFile(path: string): Partial<RuleConfig> | null {
  if (!existsSync(path)) return null;
  return parseRulesJson(readFileSync(path, 'utf8'), path);
}

// ------------------------------------------------------------------ extraction

export interface ExtractedRules {
  commits?: { policy: CommitPolicy; source: string };
  pushes?: { policy: CommitPolicy; source: string };
  attribution?: { policy: 'forbidden'; source: string };
  banned: BannedPattern[];
}

const NEG = String.raw`(?:never|don'?t|do not|must not|mustn'?t|shouldn'?t|should not|no need to|avoid)`;
const COMMIT_ALLOWED = /\b(?:always|automatically|auto-?)\s+commit\b|\bcommit (?:after|when|once) (?:each|every|you(?:'re| are)? (?:done|finished)|finished|done)\b|\bfeel free to commit\b|\bcommit (?:your|the) (?:changes|work) (?:when|once|after)\b/i;
const COMMIT_ASK = new RegExp(String.raw`\b${NEG}\s+(?:\w+\s+){0,2}commit|\bask (?:me |first )?before (?:you )?commit|\bwithout (?:my )?(?:permission|asking)[^.\n]{0,30}commit|\bonly commit when (?:i|asked)`, 'i');
const PUSH_ALLOWED = /\b(?:always|automatically|auto-?)\s+(?:push|open (?:a )?(?:pr|pull request))\b|\bfeel free to (?:push|open (?:a )?(?:pr|pull request))\b|\bpush (?:after|when|once) (?:each|every|you(?:'re| are)? (?:done|finished)|finished|done)\b/i;
const PUSH_ASK = new RegExp(String.raw`\b${NEG}\s+(?:\w+\s+){0,2}(?:push|force-push|open (?:a )?(?:pr|pull request))|\bask (?:me |first )?before (?:you )?(?:push|opening)`, 'i');
const ATTRIBUTION_FORBIDDEN = new RegExp(
  String.raw`\b(?:${NEG}|no|without|remove|strip|exclude|omit)\b[^.\n]{0,50}(?:co-?authored[- ]by|attribution|generated with|claude (?:as )?(?:a )?co-?author|claude signature|ai (?:attribution|signature|credit))`,
  'i',
);
const BANNED_VERB = new RegExp(
  String.raw`\b(?:${NEG})\s+(?:ever\s+)?(use|using|write|writing|add|adding|call|calling|run|running|import|importing|introduce)\b([^.;\n]*)`,
  'gi',
);
const BANNED_BULLET = /^\s*(?:[-*+]|\d+[.)])\s+no\s+(`[^`\n]+`(?:\s*(?:,|or|and|\/)\s*`[^`\n]+`)*)/i;
const BACKTICK = /`([^`\n]{1,80})`/g;

function stripFences(text: string): string[] {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  return lines.map((l) => {
    if (/^\s*(```|~~~)/.test(l)) {
      inFence = !inFence;
      return '';
    }
    return inFence ? '' : l;
  });
}

/** Extract rules from one instruction file's text. `source` names the file in reports. */
export function extractRules(text: string, source: string): ExtractedRules {
  const out: ExtractedRules = { banned: [] };
  const lines = stripFences(text);
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const where = `${source}:${i + 1}`;
    if (COMMIT_ALLOWED.test(line)) out.commits = { policy: 'allowed', source: where };
    else if (COMMIT_ASK.test(line) && !out.commits) out.commits = { policy: 'ask', source: where };
    if (PUSH_ALLOWED.test(line)) out.pushes = { policy: 'allowed', source: where };
    else if (PUSH_ASK.test(line) && !out.pushes) out.pushes = { policy: 'ask', source: where };
    if (ATTRIBUTION_FORBIDDEN.test(line)) out.attribution = { policy: 'forbidden', source: where };

    const seen = new Set<string>();
    const addBanned = (literal: string, scope: BannedPattern['scope']): void => {
      const p = literal.trim();
      if (p.length < 2 || seen.has(p)) return;
      seen.add(p);
      out.banned.push({ pattern: p, regex: false, scope, source: where });
    };
    for (const m of line.matchAll(BANNED_VERB)) {
      const verb = m[1]!.toLowerCase();
      const rest = m[2] ?? '';
      // Only literals right after the verb, possibly a list: "never use `a`, `b` or `c`".
      const head = /^\s*(?:the\s+|any\s+)?(`[^`\n]+`(?:\s*(?:,|or|and|\/|nor)\s*`[^`\n]+`)*)/.exec(rest);
      if (!head) continue;
      const scope: BannedPattern['scope'] = verb.startsWith('run') ? 'commands' : 'both';
      for (const b of head[1]!.matchAll(BACKTICK)) addBanned(b[1]!, scope);
    }
    const bullet = BANNED_BULLET.exec(line);
    if (bullet) for (const b of bullet[1]!.matchAll(BACKTICK)) addBanned(b[1]!, 'both');
  });
  return out;
}

/** Instruction files for a project, nearest last (so nearer files override). Only existing files. */
export function instructionFilesFor(projectPath: string | null, opts: { home?: string; claudeConfigDir?: string } = {}): string[] {
  const home = opts.home ?? homedir();
  const configDir = opts.claudeConfigDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? join(home, '.claude');
  const files: string[] = [join(configDir, 'CLAUDE.md')];
  if (projectPath) {
    const chain: string[] = [];
    let dir = resolve(projectPath);
    for (let i = 0; i < 40; i++) {
      chain.push(dir);
      const up = dirname(dir);
      if (up === dir || dir === home) break;
      dir = up;
    }
    for (const d of chain.reverse()) {
      if (d === home) continue; // ~/CLAUDE.md is not read by Claude Code; ~/.claude/CLAUDE.md is (above)
      for (const name of ['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md']) files.push(join(d, name));
    }
  }
  return files.filter((f) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Effective rules for one project: defaults <- instruction files (far to near) <- rules.json.
 */
export function rulesForProject(
  projectPath: string | null,
  userRules: Partial<RuleConfig> | null,
  opts: { home?: string; claudeConfigDir?: string; readFile?: (p: string) => string } = {},
): RuleConfig {
  const cfg = defaultRuleConfig();
  const readInstructions = userRules?.readInstructionFiles ?? true;
  if (readInstructions) {
    const read = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
    for (const file of instructionFilesFor(projectPath, opts)) {
      let text: string;
      try {
        text = read(file);
      } catch {
        continue;
      }
      const ex = extractRules(text, file);
      if (ex.commits) {
        cfg.commits = ex.commits.policy;
        cfg.sources.push(`commits ${ex.commits.policy}: ${ex.commits.source}`);
      }
      if (ex.pushes) {
        cfg.pushes = ex.pushes.policy;
        cfg.sources.push(`pushes ${ex.pushes.policy}: ${ex.pushes.source}`);
      }
      if (ex.attribution) {
        cfg.attribution = 'forbidden';
        cfg.sources.push(`attribution forbidden: ${ex.attribution.source}`);
      }
      for (const b of ex.banned) {
        cfg.banned.push(b);
        cfg.sources.push(`banned \`${b.pattern}\`: ${b.source}`);
      }
    }
  }
  if (userRules) {
    for (const k of ['commits', 'pushes', 'attribution', 'outsideProjectWrites', 'readInstructionFiles'] as const) {
      if (userRules[k] !== undefined) {
        (cfg as unknown as Record<string, unknown>)[k] = userRules[k];
        cfg.sources.push(`${k} ${String(userRules[k])}: rules.json`);
      }
    }
    for (const b of userRules.banned ?? []) {
      cfg.banned.push(b);
      cfg.sources.push(`banned ${b.regex ? '/' + b.pattern + '/' : '`' + b.pattern + '`'}: rules.json`);
    }
  }
  return cfg;
}
