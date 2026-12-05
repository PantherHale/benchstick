/**
 * Small helpers shared by the P8 log adapters (Codex CLI, Gemini CLI, Aider).
 * Pure and offline: node:fs/node:path only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactText, redactValue } from '../../privacy/redact.ts';
import type { AssistantEvent, Session, SessionEvent, ToolCall, ToolResult, Usage } from '../../types.ts';
import { emptyUsage } from '../../types.ts';

export type Json = Record<string, unknown>;

export const MAX_RESULT_CHARS = 2000;
export const MAX_TEXT_CHARS = 4000;

export function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
export function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}
export function clean(text: string, max?: number): string {
  const r = redactText(text);
  return max !== undefined && r.length > max ? r.slice(0, max) : r;
}

/** Recursively list files under root accepted by `want` (sorted). Missing dir -> []. Root may be a file. */
export function walkFiles(root: string, want: (name: string, full: string) => boolean, maxDepth = 8): string[] {
  const out: string[] = [];
  try {
    if (fs.statSync(root).isFile()) return want(path.basename(root), root) ? [root] : [];
  } catch {
    return [];
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && want(e.name, full)) out.push(full);
    }
  };
  walk(root, 0);
  return out.sort();
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Canonical tool calls (see the contract in index.ts)
// ---------------------------------------------------------------------------

export function writeCall(id: string, filePath: string, content: string, originalTool: string): ToolCall {
  const fp = redactText(filePath);
  return { id, name: 'Write', input: { file_path: fp, content: redactText(content), originalTool }, filesWritten: [fp] };
}

export function editCall(id: string, filePath: string, oldString: string, newString: string, originalTool: string): ToolCall {
  const fp = redactText(filePath);
  return {
    id,
    name: 'Edit',
    input: { file_path: fp, old_string: redactText(oldString), new_string: redactText(newString), originalTool },
    filesWritten: [fp],
  };
}

export function deleteCall(id: string, filePath: string, originalTool: string): ToolCall {
  const fp = redactText(filePath);
  return { id, name: 'Delete', input: { file_path: fp, originalTool }, filesWritten: [fp] };
}

export function bashCall(id: string, command: string, originalTool: string): ToolCall {
  const c = redactText(command);
  return { id, name: 'Bash', input: { command: c, originalTool }, filesWritten: [], command: c };
}

export function readCall(id: string, filePath: string, originalTool: string): ToolCall {
  return { id, name: 'Read', input: { file_path: redactText(filePath), originalTool }, filesWritten: [] };
}

export function otherCall(id: string, name: string, input: unknown): ToolCall {
  return { id, name, input: isObj(input) ? redactValue(input) : {}, filesWritten: [] };
}

export function result(toolUseId: string, isError: boolean, text: string, exitCode: number | null, rejectedByUser = false): ToolResult {
  return { toolUseId, isError, rejectedByUser, text: clean(text, MAX_RESULT_CHARS), exitCode };
}

/** A shell argv as one command line; unwraps ["bash","-lc","cmd"] style wrappers. */
export function argvToCommand(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  const a = v as string[];
  if (a.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(a[0] ?? '') && (a[1] === '-lc' || a[1] === '-c')) return a[2] ?? '';
  return a.map((x) => (/^[\w./:=@%+-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`)).join(' ');
}

// ---------------------------------------------------------------------------
// "*** Begin Patch" format (Codex apply_patch)
// ---------------------------------------------------------------------------

export interface PatchFile {
  op: 'add' | 'update' | 'delete';
  path: string;
  movedTo: string | null;
  /** add: whole new file. update: lines removed (+ context). */
  oldText: string;
  /** add: whole content. update: lines added (+ context). */
  newText: string;
}

/**
 * Parse the apply_patch envelope. Context lines (" ") go to both sides, "-" to
 * old, "+" to new, so `addedLinesOf` (src/tasks/edits.ts) sees exactly the
 * added lines. Unknown lines are ignored; never throws.
 */
export function parseApplyPatch(text: string): PatchFile[] {
  const out: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let oldL: string[] = [];
  let newL: string[] = [];
  const flush = (): void => {
    if (cur) {
      if (cur.op === 'add') cur.newText = newL.join('\n') + (newL.length ? '\n' : '');
      else if (cur.op === 'update') {
        cur.oldText = oldL.join('\n');
        cur.newText = newL.join('\n');
      }
      out.push(cur);
    }
    cur = null;
    oldL = [];
    newL = [];
  };
  for (const line of text.split(/\r?\n/)) {
    let m: RegExpExecArray | null;
    if ((m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line))) {
      flush();
      const op = m[1] === 'Add' ? 'add' : m[1] === 'Update' ? 'update' : 'delete';
      cur = { op, path: (m[2] ?? '').trim(), movedTo: null, oldText: '', newText: '' };
      continue;
    }
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch') || line === '*** End of File') continue;
    if (!cur) continue;
    const c: PatchFile = cur;
    if ((m = /^\*\*\* Move to: (.+)$/.exec(line))) {
      c.movedTo = (m[1] ?? '').trim();
      continue;
    }
    if (line.startsWith('@@')) continue;
    if (c.op === 'add') {
      if (line.startsWith('+')) newL.push(line.slice(1));
      continue;
    }
    if (c.op === 'update') {
      if (line.startsWith('+')) newL.push(line.slice(1));
      else if (line.startsWith('-')) oldL.push(line.slice(1));
      else if (line.startsWith(' ')) {
        oldL.push(line.slice(1));
        newL.push(line.slice(1));
      } else if (line === '') {
        oldL.push('');
        newL.push('');
      }
    }
  }
  flush();
  return out;
}

const WINDOWS_PATH = /^[A-Za-z]:[\\/]|^\\\\/;

/**
 * Resolve `p` against `base` in the base path's OWN style (Windows or POSIX),
 * not the scanning machine's: logs written on Linux/WSL keep "/" paths when
 * scanned on Windows, and logs written on Windows keep "\" paths on Linux.
 */
export function resolveLogPath(base: string | null, p: string): string {
  if (!base || p === '') return p;
  if (WINDOWS_PATH.test(p) || p.startsWith('/')) return p;
  return WINDOWS_PATH.test(base) ? path.win32.join(base, p) : path.posix.join(base, p);
}

/** Turn a parsed patch into canonical calls with ids `<id>#<n>`. Relative paths resolve against cwd. */
export function patchCalls(callId: string, files: PatchFile[], cwd: string | null, originalTool: string): ToolCall[] {
  const abs = (p: string): string => resolveLogPath(cwd, p);
  return files.map((f, i) => {
    const id = files.length === 1 ? callId : `${callId}#${i + 1}`;
    if (f.op === 'add') return writeCall(id, abs(f.path), f.newText, originalTool);
    if (f.op === 'delete') return deleteCall(id, abs(f.path), originalTool);
    return editCall(id, abs(f.movedTo ?? f.path), f.oldText, f.newText, originalTool);
  });
}

// ---------------------------------------------------------------------------
// Session assembly
// ---------------------------------------------------------------------------

/** Deterministic per-run event uuid (adapters without per-entry ids). */
export function eventUuid(sessionId: string, n: number): string {
  return `${sessionId}/${n}`;
}

export function blankAssistant(sessionId: string, n: number, timestamp: string, model: string, messageId?: string): AssistantEvent {
  return {
    kind: 'assistant',
    uuid: eventUuid(sessionId, n),
    parentUuid: null,
    timestamp,
    isSidechain: false,
    messageId: messageId ?? `${sessionId}/m${n}`,
    model,
    text: '',
    toolCalls: [],
    usage: emptyUsage(),
    stopReason: null,
  };
}

export function usageOf(input: number, output: number, cacheRead: number): Usage {
  const u = emptyUsage();
  u.inputTokens = Math.max(0, input);
  u.outputTokens = Math.max(0, output);
  u.cacheReadTokens = Math.max(0, cacheRead);
  return u;
}

/** Fill startedAt/endedAt/models from events; drops nothing. */
export function finishSession(s: Omit<Session, 'startedAt' | 'endedAt' | 'models'> & Partial<Pick<Session, 'startedAt' | 'endedAt'>>): Session {
  const times = s.events.map((e) => e.timestamp).filter((t) => !Number.isNaN(Date.parse(t))).sort();
  const models = [...new Set(s.events.flatMap((e) => (e.kind === 'assistant' && e.model ? [e.model] : [])))];
  return {
    ...s,
    startedAt: s.startedAt ?? times[0] ?? '',
    endedAt: s.endedAt ?? times[times.length - 1] ?? s.startedAt ?? '',
    models,
  } as Session;
}

export function sortEvents(events: SessionEvent[]): SessionEvent[] {
  return events
    .map((ev, i) => ({ ev, i, t: Date.parse(ev.timestamp) }))
    .sort((a, b) => (Number.isNaN(a.t) ? 0 : a.t) - (Number.isNaN(b.t) ? 0 : b.t) || a.i - b.i)
    .map((x) => x.ev);
}
