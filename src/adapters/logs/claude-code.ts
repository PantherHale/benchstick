/**
 * Claude Code log adapter.
 *
 * Reads ~/.claude/projects/<project>/<sessionId>.jsonl transcripts (plus
 * subagent transcripts) and normalizes them into `Session`s.
 *
 * The format is undocumented; everything here is defensive. A bad line never
 * throws: it becomes a warning on the session(s) produced from that file.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { redactText, redactValue } from '../../privacy/redact.ts';
import { hookRunFrom } from '../../signals/hooks.ts';
import { emptyUsage } from '../../types.ts';
import type { AssistantEvent, HookRun, Session, SessionEvent, ToolCall, ToolCostWindow, ToolResult, Usage, ToolVersionMark } from '../../types.ts';

export const MAX_TOOL_RESULT_CHARS = 2000;
export const MAX_ASSISTANT_TEXT_CHARS = 4000;
export const SYNTHETIC_MODEL = '<synthetic>';
/** Entry types we know about and deliberately skip (no warning). Anything else is reported. */
export const KNOWN_IGNORED_TYPES: ReadonlySet<string> = new Set([
  'summary',
  'file-history-snapshot',
  'queue-operation',
  'attachment',
  'tools-used',
  'last-prompt',
  'atis-latch',
  // Seen in real Claude Code transcripts (checked 2026-12-04).
  'ai-title',
  'mode',
  'file-history-delta',
  'session-owner',
  'cost-state',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'data-flow-records',
]);

const INTERRUPT_RESPONSE = '[Request interrupted by user]';
const INTERRUPT_TOOL_USE = '[Request interrupted by user for tool use]';
const SKIP_PREFIXES = [
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<system-reminder>',
  'Caveat:',
  '<task-notification>',
];

/**
 * Who sent a user entry. Newer Claude Code versions (seen in 2.1.x) add
 * `origin: { kind }`, `turnOrigin` and `promptSource`; "sdk" means a program
 * sent it (e.g. a hook running `claude -p`). Absent fields mean "unknown"
 * (older versions), which is treated as human.
 */
function promptOrigin(entry: Record<string, unknown>): string | null {
  const origin = entry['origin'];
  if (typeof origin === 'object' && origin !== null && !Array.isArray(origin)) {
    const kind = (origin as Record<string, unknown>)['kind'];
    if (typeof kind === 'string') return kind;
  }
  const turn = entry['turnOrigin'];
  if (typeof turn === 'string') return turn;
  if (entry['promptSource'] === 'system') return 'system';
  return null;
}

function isHumanOrigin(origin: string | null): boolean {
  return origin === null || origin === 'human';
}
const FILE_WRITING_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Shell tools whose command is kept on the call (rule checks, retries, shell writes).
const BASH_TOOLS = new Set(['Bash', 'PowerShell']);

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Default root: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects. */
export function defaultClaudeCodeRoot(): string {
  const configDir = process.env['CLAUDE_CONFIG_DIR'];
  if (configDir && configDir.trim() !== '') return path.join(configDir, 'projects');
  return path.join(os.homedir(), '.claude', 'projects');
}

/** Recursively list *.jsonl files under root (sorted). Missing/unreadable dir → []. */
export function findClaudeCodeLogs(root?: string): string[] {
  const base = root ?? defaultClaudeCodeRoot();
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 10) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(base, 0);
  return out.sort();
}

/**
 * True for subagent transcripts: `<proj>/<sessionId>/subagents/agent-*.jsonl`
 * (newer) or `<proj>/agent-*.jsonl` (some 2.0.x versions).
 */
export function isSubagentFile(filePath: string): boolean {
  const parts = filePath.split(/[\\/]/);
  if (parts.includes('subagents')) return true;
  const base = parts[parts.length - 1] ?? '';
  return base.startsWith('agent-');
}

/** Session id implied by the file path (fallback when entries lack sessionId). */
function sessionIdFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  const idx = parts.lastIndexOf('subagents');
  if (idx > 0) {
    const parent = parts[idx - 1];
    if (parent) return parent;
  }
  return path.basename(filePath, '.jsonl');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}
function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}
function clean(text: string, max?: number): string {
  const r = redactText(text);
  return max === undefined ? r : truncate(r, max);
}

/** Text of a user message's content (string or array of blocks). */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b === 'string') parts.push(b);
    else if (isObj(b)) {
      if (b['type'] === 'text' && typeof b['text'] === 'string') parts.push(b['text']);
      else if (b['type'] === 'image') parts.push('[image]');
    }
  }
  return parts.join('\n');
}

function parseUsage(u: unknown): Usage {
  const usage = emptyUsage();
  if (!isObj(u)) return usage;
  usage.inputTokens = num(u['input_tokens']);
  usage.outputTokens = num(u['output_tokens']);
  usage.cacheReadTokens = num(u['cache_read_input_tokens']);
  const total = num(u['cache_creation_input_tokens']);
  const cc = u['cache_creation'];
  if (isObj(cc)) {
    usage.cacheWrite5mTokens = num(cc['ephemeral_5m_input_tokens']);
    usage.cacheWrite1hTokens = num(cc['ephemeral_1h_input_tokens']);
    usage.cacheWriteTokens = Math.max(total, usage.cacheWrite5mTokens + usage.cacheWrite1hTokens);
  } else {
    // No TTL breakdown: Claude Code's default cache TTL is 5 minutes.
    usage.cacheWriteTokens = total;
    usage.cacheWrite5mTokens = total;
  }
  return usage;
}

function maxUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    cacheWrite5mTokens: Math.max(a.cacheWrite5mTokens, b.cacheWrite5mTokens),
    cacheWrite1hTokens: Math.max(a.cacheWrite1hTokens, b.cacheWrite1hTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
  };
}

function parseSlashCommand(text: string): { name: string; text: string } | null {
  const m = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (!m) return null;
  let name = (m[1] ?? '').trim();
  if (name === '') return null;
  if (!name.startsWith('/')) name = '/' + name;
  const a = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  const args = (a?.[1] ?? '').trim();
  return { name, text: args ? `${name} ${args}` : name };
}

function toolCallFrom(block: Json): ToolCall {
  const name = str(block['name']) ?? 'unknown';
  const rawInput = isObj(block['input']) ? block['input'] : {};
  const call: ToolCall = {
    id: str(block['id']) ?? '',
    name,
    input: redactValue(rawInput),
    filesWritten: [],
  };
  if (FILE_WRITING_TOOLS.has(name)) {
    const fp = str(rawInput['file_path']) ?? str(rawInput['notebook_path']);
    if (fp) call.filesWritten = [redactText(fp)];
  }
  if (BASH_TOOLS.has(name)) {
    const cmd = str(rawInput['command']);
    if (cmd !== null) call.command = redactText(cmd);
  }
  return call;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return contentText(content);
}

function isRejection(isError: boolean, text: string): boolean {
  if (!isError) return false;
  const t = text.trimStart();
  return (
    t.startsWith("The user doesn't want to proceed with this tool use") ||
    t.includes('tool use was rejected') ||
    t.startsWith(INTERRUPT_TOOL_USE)
  );
}

function exitCodeFrom(toolUseResult: unknown, isError: boolean, text: string): number | null {
  if (isObj(toolUseResult)) {
    for (const k of ['returnCode', 'exitCode', 'code']) {
      const v = toolUseResult[k];
      if (typeof v === 'number' && Number.isInteger(v)) return v;
    }
  }
  if (isError) {
    const m = /^\s*(?:Error:\s*)?Exit code (-?\d+)/.exec(text);
    if (m) return Number(m[1]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Core parser
// ---------------------------------------------------------------------------

interface Acc {
  id: string;
  projectPath: string | null;
  gitBranch: string | null;
  toolVersion: string | null;
  minTs: number;
  maxTs: number;
  minIso: string;
  maxIso: string;
  events: { ev: SessionEvent; ts: number; seq: number }[];
  /** message.id → merged assistant event (+ text chunks). */
  assistants: Map<string, { ev: AssistantEvent; texts: string[] }>;
  /** uuids of compact_boundary entries, to dedupe the following compact summary. */
  compactUuids: Set<string>;
  /** Bash tool_use ids, to infer exit code 0 for successful Bash results. */
  bashIds: Set<string>;
  /** Top-level prompts labelled as typed by a person / sent by a program (SDK). */
  humanPrompts: number;
  sdkPrompts: number;
  /** tool results awaiting a final exit-code pass. */
  pendingResults: { r: ToolResult; hadExplicit: boolean }[];
  /** Main-thread request efforts, in log order (api-request entries without agentId). */
  effortMarks: { ts: number; effort: string }[];
  /** Tool version changes, in log order (a resumed session can run on a newer version). */
  versionMarks: { ts: number; iso: string; version: string }[];
  /** cost-state: latest total per process run (startTime), or null once a total had an unknown model price. */
  toolCostByRun: Map<number, ToolCostWindow> | null;
  /** Hook runs from attachment entries, in log order. */
  hooks: HookRun[];
}

/**
 * Parse the lines of one Claude Code .jsonl file into sessions (one per
 * sessionId). Pure: no I/O. `filePath` is recorded on the sessions and used
 * to detect subagent transcripts (all their events become sidechain events).
 */
export function parseClaudeCodeLines(lines: string[], filePath: string): Session[] {
  const forceSidechain = isSubagentFile(filePath);
  const fallbackId = sessionIdFromPath(filePath);
  const fileWarnings: string[] = [];
  const unknownTypes = new Map<string, number>();
  const accs = new Map<string, Acc>();
  let seq = 0;
  let lastTs = 0;
  let lastIso = '';
  let maxTs = -Infinity;

  const getAcc = (id: string): Acc => {
    let a = accs.get(id);
    if (!a) {
      a = {
        id,
        projectPath: null,
        gitBranch: null,
        toolVersion: null,
        minTs: Infinity,
        maxTs: -Infinity,
        minIso: '',
        maxIso: '',
        events: [],
        assistants: new Map(),
        compactUuids: new Set(),
        bashIds: new Set(),
        humanPrompts: 0,
        sdkPrompts: 0,
        pendingResults: [],
        effortMarks: [],
        versionMarks: [],
        toolCostByRun: new Map(),
        hooks: [],
      };
      accs.set(id, a);
    }
    return a;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === undefined || raw.trim() === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      fileWarnings.push(`${path.basename(filePath)}:${i + 1}: unparseable JSON line skipped`);
      continue;
    }
    if (!isObj(entry)) {
      fileWarnings.push(`${path.basename(filePath)}:${i + 1}: line is not a JSON object`);
      continue;
    }
    try {
      handleEntry(entry, i + 1, raw.length);
    } catch (err) {
      fileWarnings.push(
        `${path.basename(filePath)}:${i + 1}: entry skipped (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  function handleEntry(entry: Json, lineNo: number, bytes: number): void {
    const type = str(entry['type']);
    if (type === 'attachment') {
      readHookRun(entry, lineNo, bytes);
      return;
    }
    if (type === 'api-request' || type === 'cost-state') {
      readBookkeeping(type, entry);
      return;
    }
    if (type !== 'user' && type !== 'assistant' && type !== 'system') {
      // Bookkeeping entry types seen in real logs that carry nothing P0 needs.
      if (type !== null && KNOWN_IGNORED_TYPES.has(type)) return;
      const key = type ?? '(missing type)';
      unknownTypes.set(key, (unknownTypes.get(key) ?? 0) + 1);
      return;
    }

    const acc = getAcc(str(entry['sessionId']) ?? fallbackId);
    const timestamp = str(entry['timestamp']) ?? '';
    let ts = Date.parse(timestamp);
    if (Number.isNaN(ts)) {
      if (timestamp !== '' || type !== 'system') {
        fileWarnings.push(`${path.basename(filePath)}:${lineNo}: missing or invalid timestamp`);
      }
      ts = lastTs;
    } else {
      lastTs = ts;
      // Entries are a few ms out of order at times: keep the latest moment seen.
      if (ts > maxTs) {
        maxTs = ts;
        lastIso = timestamp;
      }
      if (ts < acc.minTs) {
        acc.minTs = ts;
        acc.minIso = timestamp;
      }
      if (ts > acc.maxTs) {
        acc.maxTs = ts;
        acc.maxIso = timestamp;
      }
    }
    if (acc.projectPath === null) {
      const cwd = str(entry['cwd']);
      if (cwd) acc.projectPath = redactText(cwd);
    }
    if (acc.gitBranch === null) {
      const b = str(entry['gitBranch']);
      if (b) acc.gitBranch = redactText(b);
    }
    const version = str(entry['version']);
    if (version) {
      acc.toolVersion ??= version;
      const lastMark = acc.versionMarks[acc.versionMarks.length - 1];
      if (!Number.isNaN(Date.parse(timestamp)) && lastMark?.version !== version) acc.versionMarks.push({ ts, iso: timestamp, version });
    }

    const base = {
      uuid: str(entry['uuid']) ?? `line-${lineNo}`,
      parentUuid: str(entry['parentUuid']),
      timestamp,
      isSidechain: forceSidechain || entry['isSidechain'] === true,
    };
    const push = (ev: SessionEvent): void => {
      acc.events.push({ ev, ts, seq: seq++ });
    };

    if (type === 'system') {
      if (entry['subtype'] === 'compact_boundary') {
        acc.compactUuids.add(base.uuid);
        push({ ...base, kind: 'compact' });
      }
      return;
    }

    const message = isObj(entry['message']) ? entry['message'] : null;
    if (!message) {
      fileWarnings.push(`${path.basename(filePath)}:${lineNo}: ${type} entry without message`);
      return;
    }

    if (type === 'assistant') {
      const model = str(message['model']) ?? 'unknown';
      const messageId = str(message['id']) ?? base.uuid;
      const synthetic = model === SYNTHETIC_MODEL;
      const usage = synthetic ? emptyUsage() : parseUsage(message['usage']);
      const blocks = Array.isArray(message['content'])
        ? message['content']
        : typeof message['content'] === 'string'
          ? [{ type: 'text', text: message['content'] }]
          : [];
      const texts: string[] = [];
      const calls: ToolCall[] = [];
      for (const b of blocks) {
        if (!isObj(b)) continue;
        if (b['type'] === 'text' && typeof b['text'] === 'string') texts.push(b['text']);
        else if (b['type'] === 'tool_use') {
          const call = toolCallFrom(b);
          if (BASH_TOOLS.has(call.name)) acc.bashIds.add(call.id);
          calls.push(call);
        }
      }
      const stopReason = str(message['stop_reason']);
      const existing = acc.assistants.get(messageId);
      if (existing) {
        existing.texts.push(...texts);
        for (const c of calls) {
          if (!existing.ev.toolCalls.some((x) => x.id === c.id && c.id !== '')) existing.ev.toolCalls.push(c);
        }
        existing.ev.usage = maxUsage(existing.ev.usage, usage);
        if (stopReason !== null) existing.ev.stopReason = stopReason;
        if (base.isSidechain) existing.ev.isSidechain = true;
        return;
      }
      const ev: AssistantEvent = {
        ...base,
        kind: 'assistant',
        messageId,
        model,
        text: '',
        toolCalls: calls,
        usage,
        stopReason,
      };
      acc.assistants.set(messageId, { ev, texts });
      push(ev);
      return;
    }

    // type === 'user'
    const content = message['content'];
    if (Array.isArray(content) && content.some((b) => isObj(b) && b['type'] === 'tool_result')) {
      const results: ToolResult[] = [];
      const tur = entry['toolUseResult'];
      const resultBlocks = content.filter((b): b is Json => isObj(b) && b['type'] === 'tool_result');
      for (const b of resultBlocks) {
        const rawText = toolResultText(b['content']);
        const isError = b['is_error'] === true;
        // toolUseResult describes the result of the entry; only trust it when there is one result.
        const structured = resultBlocks.length === 1 ? tur : undefined;
        const exitCode = exitCodeFrom(structured, isError, rawText);
        const r: ToolResult = {
          toolUseId: str(b['tool_use_id']) ?? '',
          isError,
          rejectedByUser: isRejection(isError, rawText),
          text: clean(rawText, MAX_TOOL_RESULT_CHARS),
          exitCode,
        };
        acc.pendingResults.push({ r, hadExplicit: exitCode !== null });
        results.push(r);
      }
      push({ ...base, kind: 'tool_result', results });
      return;
    }

    if (entry['isMeta'] === true) return;
    if (entry['isCompactSummary'] === true) {
      if (base.parentUuid !== null && acc.compactUuids.has(base.parentUuid)) return;
      push({ ...base, kind: 'compact' });
      return;
    }

    const text = contentText(content);
    const trimmed = text.trim();
    if (trimmed === INTERRUPT_RESPONSE) {
      push({ ...base, kind: 'interrupt', during: 'response' });
      return;
    }
    if (trimmed === INTERRUPT_TOOL_USE) {
      push({ ...base, kind: 'interrupt', during: 'tool_use' });
      return;
    }
    if (trimmed === '') return;
    if (SKIP_PREFIXES.some((p) => trimmed.startsWith(p))) return;
    // Sidechain "user" text is the prompt written by the parent model, not the human.
    if (base.isSidechain) return;
    // Newer versions label who produced a user turn; drop anything not typed by a human
    // (task notifications, peer/agent messages, system wakes, SDK/headless calls).
    const origin = promptOrigin(entry);
    if (origin === 'human') acc.humanPrompts++;
    else if (origin === 'sdk') acc.sdkPrompts++;
    if (!isHumanOrigin(origin)) return;

    const slash = parseSlashCommand(text);
    push({
      ...base,
      kind: 'user_prompt',
      text: redactText(slash ? slash.text : text),
      slashCommand: slash ? slash.name : null,
    });
  }

  /** Effort of main-thread requests and the tool's own cost total: kept, never warned about. */
  /** A hook run (attachment entry): kept apart from events, it is not conversation. */
  function readHookRun(entry: Json, lineNo: number, bytes: number): void {
    const attachment = entry['attachment'];
    if (!isObj(attachment)) return;
    const id = str(entry['sessionId']) ?? fallbackId;
    const run = hookRunFrom(attachment, { at: str(entry['timestamp']) ?? '', session: id, uuid: str(entry['uuid']) ?? `line-${lineNo}`, bytes });
    if (run) getAcc(id).hooks.push(run);
  }

  function readBookkeeping(type: 'api-request' | 'cost-state', entry: Json): void {
    const id = str(entry['sessionId']);
    if (id === null) return;
    if (type === 'api-request') {
      if (entry['agentId'] !== undefined) return; // a subagent's request, not the main thread's setting
      const params = isObj(entry['params']) ? entry['params'] : null;
      const config = params && isObj(params['output_config']) ? params['output_config'] : null;
      const effort = config ? str(config['effort']) : null;
      const ts = Date.parse(str(entry['timestamp']) ?? '');
      if (effort !== null && !Number.isNaN(ts)) getAcc(id).effortMarks.push({ ts, effort });
      return;
    }
    const acc = getAcc(id);
    if (acc.toolCostByRun === null) return;
    if (entry['hasUnknownModelCost'] === true) {
      acc.toolCostByRun = null;
      return;
    }
    const total = entry['totalCostUSD'];
    const start = entry['startTime'];
    if (typeof total !== 'number' || !Number.isFinite(total) || typeof start !== 'number' || !Number.isFinite(start)) return;
    // The total covers this run from its start up to here; a run that began after the last entry made no calls we can see.
    if (lastIso === '' || maxTs < start) return;
    const prev = acc.toolCostByRun.get(start);
    if (prev && prev.usd > total) return;
    acc.toolCostByRun.set(start, { usd: total, from: new Date(start).toISOString(), to: lastIso });
  }

  if (unknownTypes.size > 0) {
    const total = [...unknownTypes.values()].reduce((s, n) => s + n, 0);
    const detail = [...unknownTypes.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([t, n]) => `${t} x${n}`)
      .join(', ');
    fileWarnings.push(`${path.basename(filePath)}: ignored ${total} entries of other types (${detail})`);
  }

  const sessions: Session[] = [];
  for (const acc of accs.values()) {
    for (const { ev, texts } of acc.assistants.values()) {
      ev.text = clean(texts.join('\n'), MAX_ASSISTANT_TEXT_CHARS);
    }
    for (const { r, hadExplicit } of acc.pendingResults) {
      // A successful Bash call with no recorded code exited 0.
      if (!hadExplicit && !r.isError && acc.bashIds.has(r.toolUseId)) r.exitCode = 0;
    }
    if (acc.events.length === 0) continue;
    const sorted = acc.events.slice().sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    attachEfforts(sorted, acc.effortMarks);
    const events = sorted.map((e) => e.ev);
    const first = events[0];
    const last = events[events.length - 1];
    sessions.push({
      id: acc.id,
      source: 'claude-code',
      filePath,
      projectPath: acc.projectPath,
      gitBranch: acc.gitBranch,
      toolVersion: acc.toolVersion,
      startedAt: acc.minIso || first?.timestamp || '',
      endedAt: acc.maxIso || last?.timestamp || '',
      models: modelsOf(events),
      events,
      warnings: [...fileWarnings],
      automated: acc.sdkPrompts > 0 && acc.humanPrompts === 0,
      ...(acc.hooks.length > 0 ? { hooks: acc.hooks } : {}),
      ...toolCost(acc.toolCostByRun),
      ...versionHistory(acc.versionMarks.slice().sort((a, b) => a.ts - b.ts).map((m) => ({ from: m.iso, version: m.version }))),
    });
  }
  return sessions;
}

/** Drop marks that repeat the version before them; keep the list only when the version changed. */
function versionHistory(marks: readonly ToolVersionMark[]): { toolVersions?: ToolVersionMark[] } {
  const out: ToolVersionMark[] = [];
  for (const m of marks) if (out[out.length - 1]?.version !== m.version) out.push(m);
  return out.length > 1 ? { toolVersions: out } : {};
}

const versionMarksOf = (s: Session): ToolVersionMark[] =>
  s.toolVersions ?? (s.toolVersion && s.startedAt ? [{ from: s.startedAt, version: s.toolVersion }] : []);

function toolCost(byRun: Map<number, ToolCostWindow> | null): { toolCost?: ToolCostWindow[] } {
  if (byRun === null || byRun.size === 0) return {};
  return { toolCost: [...byRun.values()].sort((a, b) => a.from.localeCompare(b.from)) };
}

/** Give each main-chain reply the effort of the last main-thread request at or before it. */
function attachEfforts(events: { ev: SessionEvent; ts: number }[], marks: { ts: number; effort: string }[]): void {
  if (marks.length === 0) return;
  const sortedMarks = [...marks].sort((a, b) => a.ts - b.ts);
  let i = -1;
  for (const { ev, ts } of events) {
    while (i + 1 < sortedMarks.length && (sortedMarks[i + 1]?.ts ?? Infinity) <= ts) i++;
    if (ev.kind !== 'assistant' || i < 0) continue;
    const mark = sortedMarks[i];
    if (mark && ev.effort === undefined) ev.effort = mark.effort;
  }
}

function modelsOf(events: SessionEvent[]): string[] {
  const set = new Set<string>();
  for (const e of events) {
    if (e.kind === 'assistant' && e.model !== SYNTHETIC_MODEL && e.model !== 'unknown') set.add(e.model);
  }
  return [...set];
}

// ---------------------------------------------------------------------------
// File-level API
// ---------------------------------------------------------------------------

/** Read and parse one .jsonl file. Unreadable file → []. */
export function readClaudeCodeFile(filePath: string): Session[] {
  let data: string;
  try {
    data = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  return parseClaudeCodeLines(data.split(/\r?\n/), filePath);
}

function eventKey(e: SessionEvent): string {
  return e.kind === 'assistant' ? `a:${e.messageId}` : `${e.kind}:${e.uuid}`;
}

/** Merge `extra` into `target` (same session id): dedupe events, re-sort, recompute metadata. */
function mergeInto(target: Session, extra: Session): void {
  const marks = [...versionMarksOf(target), ...versionMarksOf(extra)].sort((a, b) => Date.parse(a.from) - Date.parse(b.from));
  const seen = new Set(target.events.map(eventKey));
  for (const e of extra.events) {
    const k = eventKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    target.events.push(e);
  }
  const keyed = target.events.map((ev, i) => ({ ev, i, ts: Date.parse(ev.timestamp) }));
  keyed.sort((a, b) => {
    const at = Number.isNaN(a.ts) ? 0 : a.ts;
    const bt = Number.isNaN(b.ts) ? 0 : b.ts;
    return at - bt || a.i - b.i;
  });
  target.events = keyed.map((k) => k.ev);
  if (extra.startedAt && (!target.startedAt || Date.parse(extra.startedAt) < Date.parse(target.startedAt))) {
    target.startedAt = extra.startedAt;
  }
  if (extra.endedAt && (!target.endedAt || Date.parse(extra.endedAt) > Date.parse(target.endedAt))) {
    target.endedAt = extra.endedAt;
  }
  target.projectPath ??= extra.projectPath;
  target.gitBranch ??= extra.gitBranch;
  target.toolVersion ??= extra.toolVersion;
  const history = versionHistory(marks).toolVersions;
  if (history) target.toolVersions = history;
  else delete target.toolVersions;
  // Subagent files have no top-level prompts (automated=false), so OR keeps the main file's answer.
  target.automated = (target.automated ?? false) || (extra.automated ?? false);
  if (extra.toolCost !== undefined) {
    // Same run in two files: the later, larger total covers more of the run.
    const byRun = new Map((target.toolCost ?? []).map((w) => [w.from, w]));
    for (const w of extra.toolCost) {
      const prev = byRun.get(w.from);
      if (!prev || w.usd > prev.usd || (w.usd === prev.usd && w.to > prev.to)) byRun.set(w.from, w);
    }
    target.toolCost = [...byRun.values()].sort((a, b) => a.from.localeCompare(b.from));
  }
  if (extra.hooks !== undefined) {
    const key = (h: HookRun): string => `${h.group}|${h.at}|${h.label}|${h.durationMs}`;
    const have = new Set((target.hooks ?? []).map(key));
    target.hooks = [...(target.hooks ?? []), ...extra.hooks.filter((h) => !have.has(key(h)))];
  }
  target.models = modelsOf(target.events);
  for (const w of extra.warnings) if (!target.warnings.includes(w)) target.warnings.push(w);
}

/**
 * Load every session under root. Subagent transcripts are attached to their
 * parent session (by the entries' sessionId, else the `<sessionId>/subagents`
 * directory name). The same sessionId found in several main files is merged.
 */
export function loadClaudeCodeSessions(root?: string): Session[] {
  return loadClaudeCodeSessionFiles(findClaudeCodeLogs(root));
}

/** Same as loadClaudeCodeSessions, for an explicit list of .jsonl files (the hook ingests one session). */
export function loadClaudeCodeSessionFiles(files: readonly string[]): Session[] {
  const mainFiles = files.filter((f) => !isSubagentFile(f));
  const subFiles = files.filter((f) => isSubagentFile(f));
  const byId = new Map<string, Session>();

  for (const f of mainFiles) {
    for (const s of readClaudeCodeFile(f)) {
      const existing = byId.get(s.id);
      if (existing) mergeInto(existing, s);
      else byId.set(s.id, s);
    }
  }
  for (const f of subFiles) {
    const dirId = sessionIdFromPath(f);
    for (const s of readClaudeCodeFile(f)) {
      const parent = byId.get(s.id) ?? byId.get(dirId);
      if (parent) {
        mergeInto(parent, s);
      } else {
        s.warnings.push(`subagent transcript ${path.basename(f)} has no parent session in scan`);
        byId.set(s.id, s);
      }
    }
  }
  return [...byId.values()].sort(
    (a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id),
  );
}
