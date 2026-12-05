/**
 * Tool call / failure / retry counts.
 *
 * - toolCalls: all tool calls in assistant events, main chain AND sidechain.
 * - toolFailures: tool results with isError && !rejectedByUser (main chain and sidechain).
 *   A user rejection is not a failure (it is counted as a toolRejection instead).
 * - retries: a Bash-like call (one whose adapter set `command`) whose exact command string
 *   (trimmed) was run before in this task AND whose most recent previous run failed.
 *   Each such re-run counts once ("pytest" fails, fails, passes -> 2 retries).
 *   "Failed" = the result has isError && !rejectedByUser, or a non-zero exitCode.
 *   A run with no matching result (interrupted / missing) is not a failure.
 *   Retries are tracked across main chain and sidechains together (a subagent running the
 *   same failing command as the main agent counts); this is an approximation.
 *   Known misses: re-runs with a trivially different command ("npm test" vs
 *   "npm test -- --verbose") are not retries; legitimately polling commands that fail
 *   until a server comes up ARE counted.
 */
import type { SessionEvent, ToolResult } from '../types.ts';

export interface FailureSignals {
  toolCalls: number;
  toolFailures: number;
  retries: number;
}

export function isFailedResult(r: ToolResult): boolean {
  if (r.rejectedByUser) return false;
  return r.isError || (r.exitCode !== null && r.exitCode !== 0);
}

export function computeFailures(events: readonly SessionEvent[]): FailureSignals {
  const results = new Map<string, ToolResult>();
  let toolFailures = 0;
  for (const e of events) {
    if (e.kind !== 'tool_result') continue;
    for (const r of e.results) {
      results.set(r.toolUseId, r);
      if (r.isError && !r.rejectedByUser) toolFailures++;
    }
  }

  let toolCalls = 0;
  let retries = 0;
  const lastRunFailed = new Map<string, boolean>();
  for (const e of events) {
    if (e.kind !== 'assistant') continue;
    for (const call of e.toolCalls) {
      toolCalls++;
      if (typeof call.command !== 'string') continue;
      const cmd = call.command.trim();
      if (cmd === '') continue;
      if (lastRunFailed.get(cmd) === true) retries++;
      const r = results.get(call.id);
      lastRunFailed.set(cmd, r !== undefined && isFailedResult(r));
    }
  }
  return { toolCalls, toolFailures, retries };
}
