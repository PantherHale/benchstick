/**
 * Hook overhead: how long Claude waited on the user's own hooks.
 *
 * Claude Code writes every hook run into the transcript as an attachment entry
 * (seen in real 2.1.x logs, 2026-12-05):
 *   hook_success / hook_non_blocking_error / hook_blocking_error:
 *     hookEvent, hookName, toolUseID, command, durationMs, exitCode, stdout, stderr
 *   hook_cancelled:      hookEvent, toolUseID (no duration)
 *   async_hook_response: an async hook's result; it did not hold Claude up
 *   hook_additional_context: text a hook added; not a run of its own
 *
 * Hooks on the same event for the same tool call run in parallel, so the wait
 * for one moment is the longest hook in it. "Wait" sums those per moment;
 * "process time" sums every hook's own duration (the CPU side, and the only
 * fair number per hook). Parallel sessions are each counted, so wait can add
 * up to more than the clock time that passed.
 */
import { redactText } from '../privacy/redact.ts';
import type { HookRun } from '../types.ts';

const SCRIPT = /[\w.-]+\.(?:js|mjs|cjs|ts|sh|py|ps1|cmd|bat|rb|exe)\b(?:['"]?[ \t]+([A-Za-z][\w:-]*))?/g;
const MAX_LABEL = 60;

/** A short, safe name for a hook command: the last script it runs (plus a plain first argument), never the full command. */
export function hookLabel(command: string): string {
  const cmd = command.trim();
  if (cmd === '') return '(no command recorded)';
  const matches = [...cmd.matchAll(SCRIPT)];
  const last = matches[matches.length - 1];
  const label = last ? last[0].replace(/['"]/g, '').replace(/\s+/g, ' ') : cmd;
  const safe = redactText(label);
  return safe.length > MAX_LABEL ? `${safe.slice(0, MAX_LABEL - 1)}…` : safe;
}

/** Hook attachment types that are runs. hook_additional_context is output of a run already counted. */
export function isHookRunType(type: string): boolean {
  return type.startsWith('hook_') ? type !== 'hook_additional_context' : type === 'async_hook_response';
}

function toMs(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Build a HookRun from one attachment entry; null when it is not a hook run. */
export function hookRunFrom(
  attachment: Record<string, unknown>,
  ctx: { at: string; session: string; uuid: string; bytes: number },
): HookRun | null {
  const type = typeof attachment['type'] === 'string' ? attachment['type'] : '';
  if (!isHookRunType(type)) return null;
  const event = typeof attachment['hookEvent'] === 'string' ? attachment['hookEvent'] : 'unknown';
  const toolUse = typeof attachment['toolUseID'] === 'string' ? attachment['toolUseID'] : `entry:${ctx.uuid}`;
  const exit = attachment['exitCode'];
  const cancelled = type === 'hook_cancelled';
  const failed = type.includes('error') || (typeof exit === 'number' && exit !== 0);
  return {
    at: ctx.at,
    session: ctx.session,
    event,
    label: hookLabel(typeof attachment['command'] === 'string' ? attachment['command'] : ''),
    group: `${toolUse}|${event}`,
    durationMs: cancelled ? null : toMs(attachment['durationMs']),
    blocking: type !== 'async_hook_response',
    outcome: cancelled ? 'cancelled' : failed ? 'error' : 'ok',
    bytes: ctx.bytes,
  };
}

export interface HookEventRow {
  event: string;
  runs: number;
  /** Moments Claude waited (tool calls, stops, starts) on this event. */
  waits: number;
  waitMs: number;
}

export interface HookRow {
  label: string;
  event: string;
  runs: number;
  /** Sum of this hook's own durations. */
  processMs: number;
  errors: number;
}

export interface HookSummary {
  /** Sessions with at least one hook run. */
  sessions: number;
  runs: number;
  asyncRuns: number;
  /** Time Claude waited on blocking hooks (longest per parallel group, summed). */
  waitMs: number;
  /** Sum of every hook's own duration. */
  processMs: number;
  /** Blocking runs that failed. */
  errors: number;
  /** Async runs that reported a non-zero exit code (often with no command recorded). */
  asyncErrors: number;
  cancelled: number;
  /** Transcript bytes taken by hook entries. */
  bytes: number;
  byEvent: HookEventRow[];
  /** Hooks by process time, most first (top 10). */
  top: HookRow[];
  /** Hooks in sessions no person typed into (started by scripts or hooks): reported apart, not in the wait above. */
  background?: { sessions: number; runs: number; waitMs: number };
}

export const HOOK_TOP_ROWS = 10;

export function summarizeHooks(runs: readonly HookRun[], sessions: number): HookSummary {
  const groups = new Map<string, { event: string; maxMs: number }>();
  const events = new Map<string, HookEventRow>();
  const hooks = new Map<string, HookRow>();
  const s: HookSummary = { sessions, runs: runs.length, asyncRuns: 0, waitMs: 0, processMs: 0, errors: 0, asyncErrors: 0, cancelled: 0, bytes: 0, byEvent: [], top: [] };
  for (const r of runs) {
    s.bytes += r.bytes;
    if (r.outcome === 'error') {
      if (r.blocking) s.errors++;
      else s.asyncErrors++;
    }
    if (r.outcome === 'cancelled') s.cancelled++;
    if (!r.blocking) s.asyncRuns++;
    const ev = events.get(r.event) ?? { event: r.event, runs: 0, waits: 0, waitMs: 0 };
    ev.runs++;
    events.set(r.event, ev);
    const ms = r.durationMs ?? 0;
    s.processMs += ms;
    const hk = `${r.event}\u0000${r.label}`;
    const h = hooks.get(hk) ?? { label: r.label, event: r.event, runs: 0, processMs: 0, errors: 0 };
    h.runs++;
    h.processMs += ms;
    if (r.outcome === 'error') h.errors++;
    hooks.set(hk, h);
    if (!r.blocking) continue;
    const gk = `${r.session}\u0000${r.group}`;
    const g = groups.get(gk);
    if (g) g.maxMs = Math.max(g.maxMs, ms);
    else groups.set(gk, { event: r.event, maxMs: ms });
  }
  for (const g of groups.values()) {
    s.waitMs += g.maxMs;
    const ev = events.get(g.event);
    if (ev) {
      ev.waits++;
      ev.waitMs += g.maxMs;
    }
  }
  s.byEvent = [...events.values()].sort((a, b) => b.waitMs - a.waitMs || b.runs - a.runs);
  s.top = [...hooks.values()].sort((a, b) => b.processMs - a.processMs || b.runs - a.runs).slice(0, HOOK_TOP_ROWS);
  return s;
}
