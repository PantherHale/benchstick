/**
 * Optional end-of-task hook for Claude Code (plugin/hooks/hooks.json).
 *
 * Claude Code runs `benchstick hook record` when the assistant finishes a
 * turn (Stop) and when a session ends (SessionEnd), passing a JSON payload on
 * stdin. If you switched recording on (`benchstick hook enable`), Benchstick
 * ingests THAT session's transcript into its local database right away.
 *
 * Why this makes future data richer: Claude Code deletes transcripts after 30
 * days by default (cleanupPeriodDays). Tasks ingested at the moment they end
 * are kept in Benchstick's database even if you never run a full scan within
 * those 30 days, so code-survival checkpoints and long-run comparisons keep
 * their history. The full `benchstick scan` still does survival and the report.
 *
 * What it does NOT do (honest limits):
 *  - It cannot know whether you were happy with the result: Claude Code's hook
 *    payload has no outcome field. Outcomes still come from the transcript
 *    (corrections, interrupts, rework) and from git (survival) at scan time.
 *  - Payload field names (session_id, transcript_path, hook_event_name, cwd)
 *    follow Claude Code's documented hook input; anything unexpected is
 *    recorded as a skipped event instead of guessed at.
 *
 * Safety: offline (the caller switches the guard on), never writes to stdout,
 * and the command always exits 0 so it can never block or slow Claude Code
 * beyond one transcript parse.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { findClaudeCodeLogs } from '../adapters/logs/claude-code.ts';
import { runScan } from '../scan.ts';

export interface HookConfig {
  recordOutcomes: boolean;
}

export interface HookPayload {
  sessionId: string;
  transcriptPath: string;
  event: string;
  cwd: string | null;
  reason: string | null;
}

export interface HookEvent {
  at: string;
  event: string;
  sessionId: string | null;
  status: 'ingested' | 'disabled' | 'skipped' | 'error';
  tasks?: number;
  detail?: string;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KNOWN_EVENTS = new Set(['Stop', 'SubagentStop', 'SessionEnd']);

export const hookConfigPath = (home: string): string => join(home, 'hook.json');
export const hookEventsPath = (home: string): string => join(home, 'hook-events.jsonl');

export function readHookConfig(home: string): HookConfig {
  try {
    const raw = JSON.parse(readFileSync(hookConfigPath(home), 'utf8')) as unknown;
    return { recordOutcomes: typeof raw === 'object' && raw !== null && (raw as { recordOutcomes?: unknown }).recordOutcomes === true };
  } catch {
    return { recordOutcomes: false };
  }
}

export function writeHookConfig(home: string, cfg: HookConfig): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(hookConfigPath(home), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

/** Parse Claude Code's hook stdin. Returns a reason string when it is not usable. */
export function parseHookPayload(text: string): HookPayload | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'payload is not JSON';
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'payload is not a JSON object';
  const o = raw as Record<string, unknown>;
  const str = (k: string): string | null => (typeof o[k] === 'string' && (o[k] as string).length > 0 ? (o[k] as string) : null);
  const sessionId = str('session_id');
  const transcriptPath = str('transcript_path');
  const event = str('hook_event_name') ?? 'unknown';
  if (!sessionId || !SESSION_ID.test(sessionId)) return 'missing or unusual session_id';
  if (!transcriptPath || !transcriptPath.endsWith('.jsonl')) return 'missing transcript_path (.jsonl)';
  if (!KNOWN_EVENTS.has(event)) return `event "${event}" is not one Benchstick records`;
  return { sessionId, transcriptPath, event, cwd: str('cwd'), reason: str('reason') };
}

/** The session's own transcript plus its subagent transcripts (<dir>/<sessionId>/subagents/*.jsonl). */
export function sessionFiles(p: HookPayload): string[] {
  const subDir = join(dirname(p.transcriptPath), basename(p.transcriptPath, '.jsonl'));
  const subs = existsSync(subDir) ? findClaudeCodeLogs(subDir) : [];
  return [p.transcriptPath, ...subs];
}

export interface RecordOptions {
  home: string;
  dbPath?: string;
  now?: () => Date;
}

function log(home: string, e: HookEvent): void {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    appendFileSync(hookEventsPath(home), JSON.stringify(e) + '\n', { mode: 0o600 });
  } catch {
    // Never fail the hook because the log could not be written.
  }
}

/** Handle one hook invocation. Never throws. */
export function recordHook(stdin: string, opts: RecordOptions): HookEvent {
  const at = (opts.now ?? (() => new Date()))().toISOString();
  const cfg = readHookConfig(opts.home);
  if (!cfg.recordOutcomes) return { at, event: 'unknown', sessionId: null, status: 'disabled' };
  const p = parseHookPayload(stdin);
  if (typeof p === 'string') {
    const e: HookEvent = { at, event: 'unknown', sessionId: null, status: 'skipped', detail: p };
    log(opts.home, e);
    return e;
  }
  let e: HookEvent;
  try {
    if (!existsSync(p.transcriptPath) || !statSync(p.transcriptPath).isFile()) {
      e = { at, event: p.event, sessionId: p.sessionId, status: 'skipped', detail: 'transcript file not found' };
    } else {
      const r = runScan({ sessionFiles: sessionFiles(p), dbPath: opts.dbPath ?? join(opts.home, 'benchstick.db'), skipSurvival: true, ...(opts.now && { now: opts.now }) });
      e = { at, event: p.event, sessionId: p.sessionId, status: 'ingested', tasks: r.tasks };
    }
  } catch (err) {
    e = { at, event: p.event, sessionId: p.sessionId, status: 'error', detail: err instanceof Error ? err.message.slice(0, 300) : 'unknown error' };
  }
  log(opts.home, e);
  return e;
}

/** Last `n` recorded events (for `benchstick hook status`). */
export function recentHookEvents(home: string, n = 10): HookEvent[] {
  try {
    const lines = readFileSync(hookEventsPath(home), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-n).flatMap((l) => {
      try {
        return [JSON.parse(l) as HookEvent];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
