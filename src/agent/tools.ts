/**
 * The four tools of Benchstick's neutral minimal agent: read_file, edit_file,
 * bash, search. Every model gets exactly these specs (hashed into the run
 * record as toolsHash).
 *
 * Workspace boundary (read_file / edit_file / search): every path resolves
 * inside the workspace root. Absolute paths outside it, `..` escapes and
 * symlinks whose real path leaves the workspace are rejected (realpath check
 * of the path, or of its deepest existing ancestor for files being created).
 * search never follows symlinks. bash is NOT confined (see bash.ts): P2 has
 * no sandbox.
 *
 * executeTool never throws: unknown tools, bad arguments and I/O failures
 * come back as `{ isError: true, content: <message for the model> }`.
 * Output is the RAW tool output (the model needs real file contents);
 * redaction happens only when the transcript is stored (loop.ts).
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolCallPart, ToolSpec } from '../adapters/providers/types.ts';
import { CappedOutput, runBash, type BashWrapper } from './bash.ts';
import { hashValue } from './hash.ts';
import type { AgentLimits } from './limits.ts';

export const TOOL_SPECS: readonly ToolSpec[] = Object.freeze([
  {
    name: 'read_file',
    description:
      'Read a text file in the workspace. Returns numbered lines ("<line number>\\t<text>"). ' +
      'Use offset (1-based first line) and limit (number of lines) to page through large files. ' +
      'Reading a directory lists its entries.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace root.' },
        offset: { type: 'integer', description: 'First line to return, 1-based. Default 1.' },
        limit: { type: 'integer', description: 'Maximum number of lines to return.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Edit a file by replacing exactly one occurrence of old_string with new_string. old_string must match the file ' +
      'exactly (whitespace and indentation included) and must be unique in the file; include surrounding lines to make it unique. ' +
      'To create a new file, pass an empty old_string and the whole content as new_string (fails if the file exists).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace root.' },
        old_string: { type: 'string', description: 'Exact text to replace; empty to create a new file.' },
        new_string: { type: 'string', description: 'Replacement text (or the new file content).' },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },
  {
    name: 'bash',
    description:
      'Run a shell command with bash in the workspace root and return its exit code and combined stdout/stderr. ' +
      'Use it to run tests, builds, git and other commands. Commands have a time limit; long output is truncated.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to run.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description:
      'Search file contents in the workspace with a JavaScript regular expression. Returns matching lines as ' +
      '"path:line: text". Skips .git, node_modules, binary and very large files. ' +
      'Optionally limit to a directory or file (path) and to file names matching a glob (e.g. "*.ts" or "src/**/*.py").',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'Directory or file to search, relative to the workspace root. Default: the root.' },
        glob: { type: 'string', description: 'Only search files whose path matches this glob.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
] satisfies ToolSpec[]);

/** sha256 of the tool specs (names, descriptions, schemas). */
export function toolsHash(): string {
  return hashValue(TOOL_SPECS);
}

export interface ToolContext {
  /** Workspace root (resolved to its real path internally). */
  workspace: string;
  limits: AgentLimits;
  /** Environment for bash (already scrubbed by the caller). */
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Overrides limits.bashTimeoutMs (the loop lowers it near the wall-time limit). */
  bashTimeoutMs?: number;
  /** P3 replay: run bash commands inside this OS sandbox wrapper. */
  bashWrap?: BashWrapper;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

/** Files larger than this are not read by read_file / edit_file. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** search skips files larger than this. */
const SEARCH_MAX_FILE_BYTES = 1024 * 1024;
/** search stops after visiting this many files. */
const SEARCH_MAX_FILES = 50_000;
const MAX_LINE_CHARS = 2000;
const SEARCH_LINE_CHARS = 300;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

class ToolInputError extends Error {}

const fail = (message: string): never => {
  throw new ToolInputError(message);
};

/** Truncate to maxChars keeping head and tail, with a "[truncated N chars]" marker. */
export function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const c = new CappedOutput(maxChars);
  c.push(text);
  return c.toString();
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function checkKeys(args: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(args)) {
    if (!allowed.includes(k)) fail(`unknown argument "${k}"; allowed arguments: ${allowed.join(', ')}`);
  }
}

function reqString(args: Record<string, unknown>, name: string, allowEmpty = false): string {
  const v = args[name];
  if (v === undefined || v === null) return fail(`missing required argument "${name}"`);
  if (typeof v !== 'string') return fail(`argument "${name}" must be a string`);
  if (!allowEmpty && v.length === 0) return fail(`argument "${name}" must not be empty`);
  return v;
}

function optString(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') return fail(`argument "${name}" must be a string`);
  return v.length === 0 ? undefined : v;
}

function optPositiveInt(args: Record<string, unknown>, name: string): number | undefined {
  let v = args[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) v = Number(v);
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return fail(`argument "${name}" must be a positive integer`);
  return v;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

interface ResolvedPath {
  /** Real absolute path (symlinks resolved for the existing part). */
  abs: string;
  /** Path relative to the workspace root, for messages. */
  rel: string;
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a model-given path inside the workspace or throw a ToolInputError. */
export function resolveInWorkspace(root: string, p: string): ResolvedPath {
  if (p.includes('\0')) fail('path contains a NUL byte');
  const abs = resolve(root, p);
  if (!isInside(root, abs)) fail(`path "${p}" is outside the workspace; use a path relative to the workspace root`);
  let cur = abs;
  while (!exists(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let real: string;
  try {
    real = realpathSync(cur);
  } catch {
    // Dangling symlink or unreadable: refuse rather than guess.
    return fail(`path "${p}" cannot be resolved (broken symlink?)`);
  }
  if (!isInside(root, real)) fail(`path "${p}" resolves (through a symlink) outside the workspace`);
  const full = cur === abs ? real : join(real, relative(cur, abs));
  return { abs: full, rel: toPosix(relative(root, full)) || '.' };
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readTextFile(r: ResolvedPath): string {
  let st;
  try {
    st = statSync(r.abs);
  } catch {
    return fail(`file not found: ${r.rel}`);
  }
  if (st.isDirectory()) return fail(`${r.rel} is a directory, not a file`);
  if (!st.isFile()) return fail(`${r.rel} is not a regular file`);
  if (st.size > MAX_FILE_BYTES) return fail(`${r.rel} is too large (${st.size} bytes); use bash (e.g. head, sed -n) to inspect it`);
  const buf = readFileSync(r.abs);
  if (isBinary(buf)) return fail(`${r.rel} looks like a binary file`);
  return buf.toString('utf8');
}

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

function readFileTool(args: Record<string, unknown>, root: string, limits: AgentLimits): ToolResult {
  checkKeys(args, ['path', 'offset', 'limit']);
  const r = resolveInWorkspace(root, reqString(args, 'path'));
  const offset = optPositiveInt(args, 'offset') ?? 1;
  const limit = Math.min(optPositiveInt(args, 'limit') ?? limits.readMaxLines, limits.readMaxLines);

  if (existsSync(r.abs) && statSync(r.abs).isDirectory()) {
    const entries = readdirSync(r.abs, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? e.name + '/' : e.name))
      .sort();
    const shown = entries.slice(0, limits.searchMaxResults);
    const more = entries.length - shown.length;
    return {
      content: `${r.rel} is a directory with ${entries.length} entries:\n${shown.join('\n')}${more > 0 ? `\n[${more} more entries not shown]` : ''}`,
      isError: false,
    };
  }

  const text = readTextFile(r);
  if (text.length === 0) return { content: `(${r.rel} is empty)`, isError: false };
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  if (offset > total) return fail(`offset ${offset} is past the end of ${r.rel} (${total} lines)`);
  const end = Math.min(total, offset - 1 + limit);
  const width = String(end).length;
  const out: string[] = [];
  for (let i = offset - 1; i < end; i++) {
    let line = lines[i] ?? '';
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS) + ` ... [line truncated, ${line.length} chars]`;
    out.push(`${String(i + 1).padStart(width)}\t${line}`);
  }
  if (end < total) out.push(`[showing lines ${offset}-${end} of ${total}; use offset=${end + 1} to continue]`);
  return { content: out.join('\n'), isError: false };
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

function countOccurrences(hay: string, needle: string): { count: number; first: number } {
  let count = 0;
  let first = -1;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    if (first < 0) first = i;
    count++;
    from = i + needle.length;
  }
  return { count, first };
}

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function editFileTool(args: Record<string, unknown>, root: string): ToolResult {
  checkKeys(args, ['path', 'old_string', 'new_string']);
  const r = resolveInWorkspace(root, reqString(args, 'path'));
  const oldS = reqString(args, 'old_string', true);
  const newS = reqString(args, 'new_string', true);

  if (oldS === '') {
    if (exists(r.abs)) {
      return fail(
        `${r.rel} already exists. To change it, pass the exact text to replace as old_string (read_file it first); ` +
          'an empty old_string only creates new files.',
      );
    }
    mkdirSync(dirname(r.abs), { recursive: true });
    writeFileSync(r.abs, newS, { flag: 'wx' });
    const n = newS.length === 0 ? 0 : newS.split('\n').length - (newS.endsWith('\n') ? 1 : 0);
    return { content: `Created ${r.rel} (${n} lines).`, isError: false };
  }

  if (oldS === newS) return fail('old_string and new_string are identical; nothing would change');
  const text = readTextFile(r);
  const { count, first } = countOccurrences(text, oldS);
  if (count === 0) {
    let hint = 'It must match the file exactly, including whitespace and indentation; read the file again and copy the exact text.';
    if (text.includes('\r\n') && oldS.includes('\n') && !oldS.includes('\r\n')) {
      hint += ' Note: this file uses CRLF (\\r\\n) line endings.';
    }
    return fail(`old_string was not found in ${r.rel}. ${hint}`);
  }
  if (count > 1) {
    return fail(`old_string matches ${count} places in ${r.rel}; include more surrounding lines so that it matches exactly one place.`);
  }
  const updated = text.slice(0, first) + newS + text.slice(first + oldS.length);
  writeFileSync(r.abs, updated);
  const startLine = lineOf(updated, first);
  const endLine = startLine + (newS.match(/\n/g)?.length ?? 0);
  return { content: `Edited ${r.rel}: replaced 1 occurrence (now lines ${startLine}-${endLine}).`, isError: false };
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

/** Minimal glob: `**`, `*`, `?`, `{a,b}`. A glob without "/" matches the file name only. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let inBrace = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') re += '[^/]';
    else if (c === '{' && !inBrace) {
      inBrace = true;
      re += '(?:';
    } else if (c === '}' && inBrace) {
      inBrace = false;
      re += ')';
    } else if (c === ',' && inBrace) re += '|';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (inBrace) re += ')';
  return new RegExp('^' + re + '$');
}

function searchTool(args: Record<string, unknown>, root: string, limits: AgentLimits): ToolResult {
  checkKeys(args, ['pattern', 'path', 'glob']);
  const pattern = reqString(args, 'pattern');
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch (err) {
    return fail(`invalid regular expression: ${(err as Error).message}`);
  }
  const start = resolveInWorkspace(root, optString(args, 'path') ?? '.');
  const glob = optString(args, 'glob');
  const globRe = glob ? globToRegExp(glob) : null;
  const globOnPath = glob ? glob.includes('/') : false;
  if (!exists(start.abs)) return fail(`path not found: ${start.rel}`);

  const max = limits.searchMaxResults;
  const results: string[] = [];
  let capped = false;
  let filesVisited = 0;

  const searchFile = (abs: string): void => {
    const rel = toPosix(relative(root, abs));
    if (globRe && !globRe.test(globOnPath ? rel : basename(abs))) return;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > SEARCH_MAX_FILE_BYTES) return;
    filesVisited++;
    let buf: Buffer;
    try {
      // Binary sniff before reading the whole file.
      const fd = openSync(abs, 'r');
      try {
        const head = Buffer.alloc(Math.min(8000, st.size));
        readSync(fd, head, 0, head.length, 0);
        if (isBinary(head)) return;
      } finally {
        closeSync(fd);
      }
      buf = readFileSync(abs);
    } catch {
      return;
    }
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i] as string;
      if (!regex.test(line)) continue;
      if (results.length >= max) {
        capped = true;
        return;
      }
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > SEARCH_LINE_CHARS) line = line.slice(0, SEARCH_LINE_CHARS) + ' ...';
      results.push(`${rel}:${i + 1}: ${line}`);
    }
  };

  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (capped || filesVisited >= SEARCH_MAX_FILES) return;
      const abs = join(dir, e.name);
      if (e.isSymbolicLink()) continue; // never follow symlinks
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(abs);
      } else if (e.isFile()) {
        searchFile(abs);
      }
    }
  };

  if (statSync(start.abs).isDirectory()) walk(start.abs);
  else searchFile(start.abs);

  if (results.length === 0) return { content: 'No matches.', isError: false };
  let content = results.join('\n');
  if (capped) content += `\n[results capped at ${max}; narrow the pattern, path or glob]`;
  else if (filesVisited >= SEARCH_MAX_FILES) content += `\n[stopped after ${SEARCH_MAX_FILES} files; narrow the path or glob]`;
  return { content, isError: false };
}

// ---------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------

async function bashTool(args: Record<string, unknown>, root: string, ctx: ToolContext): Promise<ToolResult> {
  checkKeys(args, ['command']);
  const command = reqString(args, 'command');
  const timeoutMs = ctx.bashTimeoutMs ?? ctx.limits.bashTimeoutMs;
  const opts: Parameters<typeof runBash>[1] = {
    cwd: root,
    timeoutMs,
    maxOutputChars: ctx.limits.toolOutputMaxChars,
    env: ctx.env,
  };
  if (ctx.signal) opts.signal = ctx.signal;
  if (ctx.bashWrap) opts.wrap = ctx.bashWrap;
  const r = await runBash(command, opts);
  const body = r.output.length > 0 ? r.output : '(no output)';
  if (r.timedOut) {
    return { content: `[timed out after ${Math.round(timeoutMs / 1000)}s; the command and its child processes were killed]\n${body}`, isError: true };
  }
  if (r.aborted) return { content: `[aborted]\n${body}`, isError: true };
  if (r.exitCode === null) return { content: `[killed by ${r.signal ?? 'unknown signal'}]\n${body}`, isError: true };
  return { content: `[exit code ${r.exitCode}]\n${body}`, isError: r.exitCode !== 0 };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Run one tool call. Never throws; errors become isError results the model can read. */
export async function executeTool(call: ToolCallPart, ctx: ToolContext): Promise<ToolResult> {
  const max = ctx.limits.toolOutputMaxChars;
  try {
    if (!TOOL_SPECS.some((t) => t.name === call.name)) {
      return { content: `Error: unknown tool "${call.name}". Available tools: ${TOOL_SPECS.map((t) => t.name).join(', ')}.`, isError: true };
    }
    if (call.argumentsError !== undefined) {
      return { content: `Error: the arguments for ${call.name} are not a valid JSON object (${call.argumentsError}). Send a JSON object matching the tool schema.`, isError: true };
    }
    const args = call.arguments;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { content: `Error: the arguments for ${call.name} must be a JSON object.`, isError: true };
    }
    const root = realpathSync(ctx.workspace);
    let r: ToolResult;
    switch (call.name) {
      case 'read_file':
        r = readFileTool(args, root, ctx.limits);
        break;
      case 'edit_file':
        r = editFileTool(args, root);
        break;
      case 'search':
        r = searchTool(args, root, ctx.limits);
        break;
      default:
        r = await bashTool(args, root, ctx);
    }
    return { content: truncateOutput(r.content, max), isError: r.isError };
  } catch (err) {
    const msg = err instanceof ToolInputError ? err.message : `${call.name} failed: ${(err as Error)?.message ?? String(err)}`;
    return { content: truncateOutput(`Error: ${msg}`, max), isError: true };
  }
}
