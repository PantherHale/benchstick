/**
 * What the AI actually wrote in a task: one record per successful file-writing
 * tool call (Edit, MultiEdit, Write), with the lines it ADDED.
 *
 * "Added" = lines of the new text whose trimmed form does not appear in the
 * replaced text (old_string). For Write, every line of `content` is added
 * (we do not know what the file held before; survival.ts removes lines that
 * already existed in the repo before the task).
 *
 * Calls whose result was an error, or that the user rejected, wrote nothing
 * and are skipped. A call with no result at all (log cut off) is kept: the
 * write most likely happened.
 *
 * NotebookEdit is not handled (cell JSON, not lines). Shell commands that
 * write files (sed -i, cat > file, codegen) are not edits here, so survival
 * does not follow them: honest limit. Task classification does count them
 * (shell-writes.ts).
 *
 * All text here was redacted by the adapter. Lines containing a redaction
 * placeholder are dropped, because they no longer match what is on disk.
 */
import type { AssistantEvent, Task, ToolCall } from '../types.ts';

export interface AiEdit {
  callId: string;
  tool: string;
  /** File path as logged (absolute in Claude Code logs). */
  file: string;
  /** Lines added by this call, as written (not trimmed), in order. */
  addedLines: string[];
  timestamp: string;
  sidechain: boolean;
}

const REDACTED = '[REDACTED:';

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function addedBetween(oldText: string, newText: string): string[] {
  const before = new Set(splitLines(oldText).map((l) => l.trim()));
  return splitLines(newText).filter((l) => !before.has(l.trim()));
}

/** Added lines of one tool call, before redaction filtering. */
export function addedLinesOf(call: ToolCall): string[] {
  const input = call.input;
  switch (call.name) {
    case 'Write':
      return splitLines(str(input['content']) ?? '');
    case 'Edit':
      return addedBetween(str(input['old_string']) ?? '', str(input['new_string']) ?? '');
    case 'MultiEdit': {
      const edits = Array.isArray(input['edits']) ? input['edits'] : [];
      const out: string[] = [];
      for (const e of edits) {
        if (typeof e !== 'object' || e === null) continue;
        const rec = e as Record<string, unknown>;
        out.push(...addedBetween(str(rec['old_string']) ?? '', str(rec['new_string']) ?? ''));
      }
      return out;
    }
    default:
      return [];
  }
}

const LINE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/** All successful line-level writes of a task, in event order. */
export function extractAiEdits(task: Task): AiEdit[] {
  const failed = new Set<string>();
  for (const e of task.events) {
    if (e.kind !== 'tool_result') continue;
    for (const r of e.results) if (r.isError || r.rejectedByUser) failed.add(r.toolUseId);
  }
  const out: AiEdit[] = [];
  for (const e of task.events) {
    if (e.kind !== 'assistant') continue;
    for (const call of (e as AssistantEvent).toolCalls) {
      if (!LINE_TOOLS.has(call.name) || failed.has(call.id)) continue;
      const file = call.filesWritten[0];
      if (!file || file.includes(REDACTED)) continue;
      out.push({
        callId: call.id,
        tool: call.name,
        file,
        addedLines: addedLinesOf(call).filter((l) => !l.includes(REDACTED)),
        timestamp: e.timestamp,
        sidechain: e.isSidechain,
      });
    }
  }
  return out;
}

/** Distinct files written by successful calls (any file-writing tool, incl. NotebookEdit). */
export function filesWrittenOk(task: Task): string[] {
  const failed = new Set<string>();
  for (const e of task.events) {
    if (e.kind !== 'tool_result') continue;
    for (const r of e.results) if (r.isError || r.rejectedByUser) failed.add(r.toolUseId);
  }
  const files = new Set<string>();
  for (const e of task.events) {
    if (e.kind !== 'assistant') continue;
    for (const c of e.toolCalls) {
      if (failed.has(c.id)) continue;
      for (const f of c.filesWritten) files.add(f);
    }
  }
  return [...files];
}
