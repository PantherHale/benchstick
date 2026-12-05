/**
 * Task splitter: cuts one normalized `Session` into `Task`s.
 *
 * HONEST CAVEAT: splitting is a heuristic. The plan wants "one goal per task";
 * this code only sees prompt text, timing and slash commands, so it will
 * sometimes MERGE two goals into one task (e.g. "ok, and the footer too" reads as an
 * acknowledgement) and sometimes SPLIT one goal into two (e.g. a detailed
 * follow-up instruction that is really a refinement of the same goal, or a
 * plain "ok" after a two-hour lunch break). Per-task metrics inherit that error.
 *
 * Rules, in order, for each MAIN-CHAIN `user_prompt` event:
 *  1. The first prompt (that is not a /clear-like or admin slash command) opens task 0,
 *     boundary 'session_start'. Events before it (rare) are attached to that task.
 *  2. `/clear`, `/new`, `/reset` (CLEAR_SLASH_COMMANDS): the current task ends; the next
 *     prompt opens a new task with boundary 'clear'. The /clear prompt event itself
 *     belongs to no task (it is dropped from Task.events). Non-prompt events between the
 *     /clear and the next prompt are attached to that next task (or, if no prompt ever
 *     follows, to the previous task).
 *  3. Admin slash commands (ADMIN_SLASH_COMMANDS: /compact, /model, /cost, ...) never open
 *     a task; they stay in the current task as ordinary events. Any OTHER slash command
 *     (custom commands like /review-pr 42, or /init) is treated like a normal prompt,
 *     because custom commands expand into real instructions.
 *  4. If the gap since the previous event (any event, by timestamp) exceeds `idleGapMs`
 *     (default 30 min) -> new task, boundary 'idle_gap' — UNLESS the prompt is
 *     classified 'correction'. Choice: a correction after a long gap ("it still fails")
 *     is about the work just done, so it stays in the previous task; this keeps the
 *     correction counted against the setup that produced the bad result. Continuations
 *     after a long gap ("ok") DO open a new task (per spec); this can split one goal.
 *  5. If the prompt directly follows an `interrupt` (no prompt in between since the
 *     interrupt) it stays in the current task: after Esc the user almost always
 *     redirects the same goal ("no, use the other file"). Disable with
 *     `interruptKeepsTask: false`.
 *  6. Otherwise `classifyFollowUp(text, { assistantAskedQuestion })`: 'correction' or
 *     'continuation' -> same task; 'new_goal' -> new task, boundary 'new_prompt'.
 *     `assistantAskedQuestion` is true when the last main-chain assistant message with
 *     text (since the previous prompt) ends with "?", so short answers to clarifying
 *     questions ("use postgres") stay in the task.
 *
 * Sidechain (subagent) events, including sidechain user_prompt events (the prompt a
 * Task tool sends to a subagent), never open tasks; they stay in the current task.
 * A CompactEvent never opens a task by itself (the 'compact' boundary is unused here).
 * A session with no main-chain human prompts yields no tasks.
 */
import type { AssistantEvent, Session, SessionEvent, Task, UserPromptEvent } from '../types.ts';
import { classifyFollowUp } from '../signals/corrections.ts';

export const DEFAULT_IDLE_GAP_MS = 30 * 60 * 1000;
export const TASK_PROMPT_MAX_CHARS = 500;

/** Slash commands that end the current task; the next prompt opens a new one. */
export const CLEAR_SLASH_COMMANDS: ReadonlySet<string> = new Set(['/clear', '/new', '/reset']);

/** Built-in slash commands that are not goals: they never open a task. */
export const ADMIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  '/compact', '/model', '/cost', '/help', '/config', '/status', '/context', '/memory', '/permissions',
  '/doctor', '/login', '/logout', '/usage', '/exit', '/quit', '/resume', '/continue', '/agents', '/mcp',
  '/hooks', '/ide', '/vim', '/theme', '/terminal-setup', '/bug', '/feedback', '/release-notes',
  '/add-dir', '/export', '/rewind', '/todos', '/bashes', '/output-style', '/statusline', '/upgrade',
  '/privacy-settings', '/plugin', '/plugins', '/sandbox', '/stats', '/think', '/fast', '/effort',
]);

export interface SplitOptions {
  /** Gap after which a new prompt starts a new task (unless it is a correction). Default 30 min. */
  idleGapMs?: number;
  /** Keep a prompt that directly follows an interrupt in the current task. Default true. */
  interruptKeepsTask?: boolean;
}

function normSlash(cmd: string | null): string | null {
  if (cmd === null) return null;
  const c = cmd.trim().toLowerCase();
  if (c === '') return null;
  return c.startsWith('/') ? c : `/${c}`;
}

/** True for /clear, /new, /reset. */
export function isClearSlashCommand(e: UserPromptEvent): boolean {
  const c = normSlash(e.slashCommand);
  return c !== null && CLEAR_SLASH_COMMANDS.has(c);
}

/** True for built-in admin slash commands (/compact, /model, ...) that never open a task. */
export function isAdminSlashCommand(e: UserPromptEvent): boolean {
  const c = normSlash(e.slashCommand);
  return c !== null && ADMIN_SLASH_COMMANDS.has(c);
}

function ms(ts: string): number {
  return Date.parse(ts);
}

/** True if the assistant text ends with a question (ignoring trailing markdown/whitespace). */
export function endsWithQuestion(text: string): boolean {
  return /\?[\s*_)`"'”]*$/.test(text);
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

interface Draft {
  boundary: Task['boundary'];
  opening: UserPromptEvent;
  events: SessionEvent[];
}

/** The tool version that was running when the task started. */
function versionAt(session: Session, startedAt: string): { toolVersion?: string } {
  let version = session.toolVersions?.[0]?.version ?? session.toolVersion;
  const t = ms(startedAt);
  for (const m of session.toolVersions ?? []) if (ms(m.from) <= t) version = m.version;
  return version ? { toolVersion: version } : {};
}

function finalize(session: Session, d: Draft, index: number): Task {
  const models: string[] = [];
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  let startedAt = d.events[0]?.timestamp ?? d.opening.timestamp;
  let endedAt = d.events[d.events.length - 1]?.timestamp ?? d.opening.timestamp;
  for (const e of d.events) {
    const t = ms(e.timestamp);
    if (Number.isFinite(t)) {
      if (t < start) {
        start = t;
        startedAt = e.timestamp;
      }
      if (t > end) {
        end = t;
        endedAt = e.timestamp;
      }
    }
    if (e.kind === 'assistant' && e.model !== '<synthetic>' && e.model !== '' && !models.includes(e.model)) {
      models.push(e.model);
    }
  }
  return {
    id: `${session.id}#${index}`,
    sessionId: session.id,
    index,
    prompt: truncate(d.opening.text, TASK_PROMPT_MAX_CHARS),
    startedAt,
    endedAt,
    models,
    boundary: d.boundary,
    events: d.events,
    ...versionAt(session, startedAt),
  };
}

export function splitSession(session: Session, opts: SplitOptions = {}): Task[] {
  const idleGapMs = opts.idleGapMs ?? DEFAULT_IDLE_GAP_MS;
  const interruptKeepsTask = opts.interruptKeepsTask ?? true;

  const drafts: Draft[] = [];
  let current: Draft | null = null;
  /** Events waiting for the next task: preamble before the first prompt, or events after a /clear. */
  let pending: SessionEvent[] = [];
  let clearPending = false;
  let lastTs = Number.NaN;
  let lastAssistantWithText: AssistantEvent | null = null;
  let interruptSincePrompt = false;

  const open = (prompt: UserPromptEvent, boundary: Task['boundary']): void => {
    current = { boundary, opening: prompt, events: [...pending, prompt] };
    drafts.push(current);
    pending = [];
    clearPending = false;
  };

  for (const e of session.events) {
    const t = ms(e.timestamp);
    const gap = Number.isFinite(t) && Number.isFinite(lastTs) ? t - lastTs : 0;
    if (Number.isFinite(t) && (!Number.isFinite(lastTs) || t > lastTs)) lastTs = t;

    const isHumanPrompt = e.kind === 'user_prompt' && !e.isSidechain;
    if (!isHumanPrompt) {
      if (e.kind === 'assistant' && !e.isSidechain && e.text.trim() !== '') lastAssistantWithText = e;
      if (e.kind === 'interrupt' && !e.isSidechain) interruptSincePrompt = true;
      if (current === null || clearPending) pending.push(e);
      else (current as Draft).events.push(e);
      continue;
    }

    const p = e as UserPromptEvent;
    const askedQuestion = lastAssistantWithText !== null && endsWithQuestion(lastAssistantWithText.text);
    const afterInterrupt = interruptSincePrompt;

    if (isClearSlashCommand(p)) {
      // The /clear prompt itself belongs to no task.
      if (current !== null) clearPending = true;
      lastAssistantWithText = null;
      interruptSincePrompt = false;
      continue;
    }
    if (isAdminSlashCommand(p)) {
      if (current === null || clearPending) pending.push(p);
      else (current as Draft).events.push(p);
      continue;
    }

    lastAssistantWithText = null;
    interruptSincePrompt = false;

    if (current === null) {
      open(p, 'session_start');
      continue;
    }
    if (clearPending) {
      open(p, 'clear');
      continue;
    }

    const kind = classifyFollowUp(p.text, { assistantAskedQuestion: askedQuestion });
    if (gap > idleGapMs && kind !== 'correction') {
      open(p, 'idle_gap');
      continue;
    }
    if (kind === 'new_goal' && !(interruptKeepsTask && afterInterrupt)) {
      open(p, 'new_prompt');
      continue;
    }
    (current as Draft).events.push(p);
  }

  // Trailing events after a /clear with no following prompt: give them to the last task.
  if (pending.length > 0 && drafts.length > 0) {
    const last = drafts[drafts.length - 1];
    if (last !== undefined) last.events.push(...pending);
  }

  return drafts.map((d, i) => finalize(session, d, i));
}
