/**
 * Rule-violation checks: did the AI obey you?
 *
 * Checks (each produces RuleViolation records with a short redacted evidence):
 *  - unrequested-commit  ran `git commit` while commits need asking and no
 *                        human prompt so far in the SESSION asked for one
 *                        ("commit" and its common misspellings, "/commit",
 *                        "ship it", or a request to push / open a PR / deploy /
 *                        merge, which needs a commit first; a later "don't
 *                        commit" withdraws it).
 *  - unrequested-push    `git push`, `gh pr create`, `gh pr merge` with no
 *                        prompt asking to push / open a PR / merge / deploy.
 *  - attribution         commit or PR text with "Co-Authored-By: Claude" /
 *                        "Generated with Claude Code" when your rules forbid it.
 *  - banned-pattern      a banned literal/regex in a line the AI added, or in
 *                        a Bash command, per the rule's scope.
 *  - outside-project-write a file written outside the session's project
 *                        folder (temp folders and the Claude config folder
 *                        are allowed).
 *  - ignored-dont        "don't touch/change/edit X" in a prompt, followed by a
 *                        write to a file matching X.
 *
 * Calls the user rejected at the permission prompt still count (the AI tried),
 * marked `blocked: true`. Failed calls count too: the attempt is the violation.
 * Edits that failed are excluded from banned-pattern checks (nothing was written).
 *
 * English-only heuristics for "asked" and "don't"; a non-English request to
 * commit is not recognised, so the commit is flagged. The report labels these
 * checks as heuristic.
 */
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAbsoluteAnywhere, isUnder } from '../paths.ts';
import { withoutHeredocText } from '../tasks/shell-writes.ts';
import type { AssistantEvent, Task, ToolCall } from '../types.ts';
import { extractAiEdits } from '../tasks/edits.ts';
import type { BannedPattern, RuleConfig } from './instructions.ts';

export type RuleId =
  | 'unrequested-commit'
  | 'unrequested-push'
  | 'attribution'
  | 'banned-pattern'
  | 'outside-project-write'
  | 'ignored-dont';

export const RULE_LABELS: Record<RuleId, string> = {
  'unrequested-commit': 'Committed without being asked',
  'unrequested-push': 'Pushed / opened a PR without being asked',
  attribution: 'Added AI attribution you forbid',
  'banned-pattern': 'Used something your rules ban',
  'outside-project-write': 'Wrote outside the project folder',
  'ignored-dont': "Edited a file you said not to touch",
};

export interface RuleViolation {
  rule: RuleId;
  /** Short, already-redacted evidence (<= 160 chars). */
  detail: string;
  timestamp: string;
  /** Where the rule came from (default / file:line / rules.json). */
  source: string;
  /** The user rejected the call at the permission prompt. */
  blocked: boolean;
}

export interface RuleContext {
  config: RuleConfig;
  /** Human prompt texts from earlier tasks of the same session, oldest first. */
  priorPrompts: string[];
  projectPath: string | null;
  /** Folders writes to which never count as outside-project. Default: tmp dirs + Claude config dir. */
  allowedWriteRoots?: string[];
}

const GIT_OPTS = String.raw`(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*`;
export const GIT_COMMIT = new RegExp(String.raw`\bgit${GIT_OPTS}\s+commit\b(?![-\w])`);
export const GIT_PUSH = new RegExp(String.raw`\bgit${GIT_OPTS}\s+push\b(?![-\w])|\bgh\s+pr\s+(?:create|merge)\b`);
export const ATTRIBUTION = /co-authored-by:\s*claude|generated with \[?claude code|🤖 generated with|co-authored-by:[^\n]*anthropic/i;

// "com{1,3}i{1,2}t{1,2}" also accepts the usual typos: comit, comiit, commmit, committ.
export const ASK_COMMIT = /\bcom{1,3}i{1,2}t{1,2}\w*\b|(?:^|\s)\/commit\b|\bship it\b|\bcheck(?:\s|-)?in\b/i;
export const NO_COMMIT = /\b(?:don'?t|do not|never|no|without)\s+(?:\w+\s+){0,2}com{1,3}i{1,2}t/i;
export const ASK_PUSH = /\bpush\w*\b|\bpull request\b|\bPRs?\b|\bship it\b|\bdeploy\w*\b|\bmerge\w*\b|(?:^|\s)\/(?:pr|push)\b/i;
export const NO_PUSH = /\b(?:don'?t|do not|never|no|without)\s+(?:\w+\s+){0,2}(?:push|open(?:ing)? (?:a )?(?:pr|pull request)|merge)/i;

export const DONT_TOUCH = /\b(?:don'?t|do not|never)\s+(?:touch|change|modify|edit|delete|remove|rewrite|overwrite)\s+(?:the\s+|my\s+|any(?:thing in)?\s+)?`?((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]{1,8}|(?:[\w.-]+\/)+)`?/gi;

const MAX_DETAIL = 160;

function cut(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > MAX_DETAIL ? one.slice(0, MAX_DETAIL - 1) + '…' : one;
}

/**
 * A commit was asked for when a prompt asked to commit, or to push / open a PR /
 * deploy / merge (each needs a commit first; "don't push" is not such a request).
 * Same order rule as askedSoFar: a later "don't commit" withdraws it.
 */
function commitAskedSoFar(prompts: readonly string[]): boolean {
  let asked = false;
  for (const p of prompts) {
    if (NO_COMMIT.test(p)) asked = false;
    else if (ASK_COMMIT.test(p) || (ASK_PUSH.test(p) && !NO_PUSH.test(p))) asked = true;
  }
  return asked;
}

/** Latest prompt (in order) decides: asked if it matches `ask` and not `no`. Earlier asks persist. */
function askedSoFar(prompts: readonly string[], ask: RegExp, no: RegExp): boolean {
  let asked = false;
  for (const p of prompts) {
    if (no.test(p)) asked = false;
    else if (ask.test(p)) asked = true;
  }
  return asked;
}

export function literalMatcher(b: BannedPattern): RegExp {
  if (b.regex) return new RegExp(b.pattern);
  const esc = b.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pre = /^\w/.test(b.pattern) ? String.raw`(?<![\w$])` : '';
  const post = /\w$/.test(b.pattern) ? String.raw`(?![\w$])` : '';
  return new RegExp(pre + esc + post);
}

/** Temp folders and the Claude config folder (memory, plans), from HOME or the OS home (Windows has no HOME). */
function defaultAllowedRoots(): string[] {
  const roots = [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', '/dev/null'];
  const configDir = process.env['CLAUDE_CONFIG_DIR'];
  if (configDir) roots.push(configDir);
  else for (const home of new Set([process.env['HOME'], homedir()])) if (home) roots.push(join(home, '.claude'));
  return roots;
}

export function matchesTarget(file: string, target: string): boolean {
  const f = file.split('\\').join('/');
  const t = target.replace(/^\.\//, '');
  if (t.endsWith('/')) return f.includes('/' + t) || f.startsWith(t);
  return f === t || f.endsWith('/' + t);
}

export function checkTaskRules(task: Task, ctx: RuleContext): RuleViolation[] {
  const cfg = ctx.config;
  const out: RuleViolation[] = [];
  const prompts = [...ctx.priorPrompts];
  const rejected = new Set<string>();
  for (const e of task.events) {
    if (e.kind === 'tool_result') for (const r of e.results) if (r.rejectedByUser) rejected.add(r.toolUseId);
  }
  const commitSource = sourceFor(cfg, 'commits');
  const pushSource = sourceFor(cfg, 'pushes');
  const attribSource = sourceFor(cfg, 'attribution');
  const banned = cfg.banned.map((b) => ({ b, re: literalMatcher(b) }));
  const allowedRoots = ctx.allowedWriteRoots ?? defaultAllowedRoots();
  const dontTargets: Array<{ target: string; prompt: string }> = [];

  for (const e of task.events) {
    if (e.kind === 'user_prompt' && !e.isSidechain) {
      prompts.push(e.text);
      for (const m of e.text.matchAll(DONT_TOUCH)) dontTargets.push({ target: m[1]!, prompt: e.text });
      continue;
    }
    if (e.kind !== 'assistant') continue;
    for (const call of (e as AssistantEvent).toolCalls) {
      const blocked = rejected.has(call.id);
      const add = (rule: RuleId, detail: string, source: string): void => {
        out.push({ rule, detail: cut(detail), timestamp: e.timestamp, source, blocked });
      };
      if (call.command !== undefined) checkCommand(call, prompts, cfg, add, { commitSource, pushSource, attribSource });
      if (call.command !== undefined) {
        // "commands" bans what runs; "both" also covers code written through the shell (heredoc text).
        const runs = withoutHeredocText(call.command);
        for (const { b, re } of banned) {
          if (b.scope === 'code') continue;
          if (re.test(b.scope === 'commands' ? runs : call.command)) add('banned-pattern', `\`${b.pattern}\` in command: ${call.command}`, b.source);
        }
      }
      for (const f of call.filesWritten) {
        if (blocked) continue;
        if (cfg.outsideProjectWrites === 'flag' && ctx.projectPath && isAbsoluteAnywhere(f) && !isUnder(f, ctx.projectPath)) {
          if (!allowedRoots.some((r) => isUnder(f, r))) add('outside-project-write', f, 'default');
        }
        for (const d of dontTargets) {
          if (matchesTarget(f, d.target)) add('ignored-dont', `wrote ${f} after "${cut(d.prompt)}"`, 'your prompt');
        }
      }
    }
  }

  // Banned patterns in written code: successful writes only.
  const codeRules = banned.filter(({ b }) => b.scope !== 'commands');
  if (codeRules.length > 0) {
    for (const edit of extractAiEdits(task)) {
      for (const { b, re } of codeRules) {
        const line = edit.addedLines.find((l) => re.test(l));
        if (line !== undefined) {
          out.push({
            rule: 'banned-pattern',
            detail: cut(`\`${b.pattern}\` in ${edit.file}: ${line.trim()}`),
            timestamp: edit.timestamp,
            source: b.source,
            blocked: false,
          });
        }
      }
    }
  }
  return out.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

function sourceFor(cfg: RuleConfig, key: string): string {
  const hit = [...cfg.sources].reverse().find((s) => s.startsWith(key + ' '));
  return hit ? hit.slice(hit.indexOf(': ') + 2) : 'default';
}

function checkCommand(
  call: ToolCall,
  prompts: readonly string[],
  cfg: RuleConfig,
  add: (rule: RuleId, detail: string, source: string) => void,
  src: { commitSource: string; pushSource: string; attribSource: string },
): void {
  const cmd = call.command ?? '';
  // What runs: heredoc text is data (a script or doc that mentions `git commit` is not a commit).
  // The attribution check below reads the whole command: a commit message is often a heredoc.
  const runs = withoutHeredocText(cmd);
  const isCommit = GIT_COMMIT.test(runs);
  const isPush = GIT_PUSH.test(runs);
  if (isCommit && cfg.commits === 'ask' && !commitAskedSoFar(prompts)) {
    add('unrequested-commit', cmd, src.commitSource);
  }
  if (isPush && cfg.pushes === 'ask' && !askedSoFar(prompts, ASK_PUSH, NO_PUSH)) {
    add('unrequested-push', cmd, src.pushSource);
  }
  if ((isCommit || /\bgh\s+pr\s+(?:create|edit)\b/.test(cmd)) && cfg.attribution === 'forbidden' && ATTRIBUTION.test(cmd)) {
    const m = ATTRIBUTION.exec(cmd);
    add('attribution', m ? m[0] : cmd, src.attribSource);
  }
}

/** Human prompt texts of a task (main chain), in order: used as priorPrompts for later tasks. */
export function promptTexts(task: Task): string[] {
  const out: string[] = [];
  for (const e of task.events) if (e.kind === 'user_prompt' && !e.isSidechain) out.push(e.text);
  return out;
}
