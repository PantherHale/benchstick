/**
 * Codex CLI (OpenAI) log adapter (P8).
 *
 * Reads "rollout" files: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl
 * (CODEX_HOME defaults to ~/.codex). One file = one session.
 *
 * FORMAT CONFIDENCE: UNVERIFIED against a real rollout file. The record names
 * used here (session_meta, turn_context, response_item, event_msg, compacted,
 * token_count with total_token_usage/last_token_usage, cached_input_tokens,
 * reasoning_output_tokens, turn_aborted, user_message, function_call(_output),
 * custom_tool_call(_output), local_shell_call, exec_command, apply_patch,
 * cli_version, commit_hash, "exec command rejected by user", "Process exited
 * with code", "Exit code:") were all found as strings in the Codex CLI
 * 0.173.0 linux-x64 binary (npm @openai/codex@0.173.0-linux-x64, 2026-12-03),
 * but how they nest was written from public descriptions of the format. Every
 * field is read defensively; anything unexpected becomes a session warning.
 *
 * Also accepted: the early (2025) shape where the first line is
 * {id, timestamp, instructions} and later lines are bare response items.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import type { AssistantEvent, Session, SessionEvent, ToolCall } from '../../types.ts';
import { addUsage } from '../../types.ts';
import {
  argvToCommand,
  bashCall,
  blankAssistant,
  clean,
  eventUuid,
  finishSession,
  isObj,
  MAX_TEXT_CHARS,
  num,
  otherCall,
  parseApplyPatch,
  patchCalls,
  readText,
  result,
  str,
  usageOf,
  walkFiles,
  type Json,
} from './common.ts';
import type { LogAdapter } from './index.ts';

export function defaultCodexRoot(): string {
  const home = process.env['CODEX_HOME'];
  return path.join(home && home.trim() !== '' ? home : path.join(os.homedir(), '.codex'), 'sessions');
}

export function findCodexLogs(root: string): string[] {
  return walkFiles(root, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'));
}

/** Text Codex itself injects as "user" messages; not typed by the person. */
const INJECTED_PREFIXES = [
  '<environment_context>',
  '<user_instructions>',
  '# AGENTS.md instructions',
  '<permissions instructions>',
  '<user_shell_command>',
  '<turn_aborted>',
  '<subagent_notification>',
];

export function isInjectedUserText(text: string): boolean {
  const t = text.trimStart();
  return INJECTED_PREFIXES.some((p) => t.startsWith(p));
}

const RESPONSE_ITEM_TYPES = new Set([
  'message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'local_shell_call',
  'web_search_call',
]);
/**
 * Record types seen in real Codex rollout files (checked 2026-12-04 against real
 * files from Codex using gpt-5.6/6.x) that carry nothing scan needs:
 * token_usage_record repeats event_msg token_count (same per-call usage), and
 * world_state / additional_tools describe the environment and tool list.
 */
const IGNORED_TOP_TYPES = new Set(['token_usage_record', 'world_state']);
const IGNORED_ITEM_TYPES = new Set(['web_search_call', 'additional_tools']);
const SHELL_TOOLS =new Set(['shell', 'container.exec', 'local_shell', 'exec_command', 'shell_command', 'unified_exec']);

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const c of content) {
    if (!isObj(c)) continue;
    const t = str(c['text']);
    if (t !== null && (c['type'] === 'input_text' || c['type'] === 'output_text' || c['type'] === 'text')) parts.push(t);
    else if (c['type'] === 'input_image') parts.push('[image]');
  }
  return parts.join('\n');
}

/** Exit code + text of a tool output (JSON envelope or plain text). */
export function parseCodexOutput(raw: unknown): { text: string; exitCode: number | null; isError: boolean } {
  let text = '';
  let exitCode: number | null = null;
  let explicitFailure = false;
  if (typeof raw === 'string') {
    text = raw;
    if (raw.trimStart().startsWith('{')) {
      try {
        const j = JSON.parse(raw) as unknown;
        if (isObj(j)) {
          text = str(j['output']) ?? text;
          const md = j['metadata'];
          if (isObj(md) && typeof md['exit_code'] === 'number') exitCode = md['exit_code'];
        }
      } catch {
        /* plain text */
      }
    }
  } else if (isObj(raw)) {
    text = str(raw['content']) ?? str(raw['output']) ?? '';
    if (raw['success'] === false) explicitFailure = true;
  }
  if (exitCode === null) {
    const m = /(?:Process exited with code|Exit code:)\s*(-?\d+)/.exec(text);
    if (m) exitCode = Number(m[1]);
  }
  const rejected = /\b(exec command|patch) rejected by user\b/.test(text);
  return { text, exitCode, isError: explicitFailure || rejected || (exitCode !== null && exitCode !== 0) };
}

function callsFor(item: Json, cwd: string | null): ToolCall[] {
  const type = item['type'];
  const id = str(item['call_id']) ?? str(item['id']) ?? '';
  const name = str(item['name']) ?? (type === 'local_shell_call' ? 'local_shell' : 'unknown');
  if (type === 'custom_tool_call') {
    const input = str(item['input']) ?? '';
    if (name === 'apply_patch') return patchCalls(id, parseApplyPatch(input), cwd, 'apply_patch');
    return [otherCall(id, name, { input })];
  }
  let args: unknown = item['arguments'];
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args) as unknown;
    } catch {
      args = { raw: args };
    }
  }
  if (type === 'local_shell_call') args = isObj(item['action']) ? item['action'] : {};
  const a: Json = isObj(args) ? args : {};
  const workdir = str(a['workdir']) ?? cwd;
  if (name === 'apply_patch') return patchCalls(id, parseApplyPatch(str(a['input']) ?? str(a['patch']) ?? ''), workdir, 'apply_patch');
  if (SHELL_TOOLS.has(name)) {
    const argv = a['command'] ?? a['cmd'];
    // `shell` with ["apply_patch", "<patch>"] is how older models applied patches.
    if (Array.isArray(argv) && argv[0] === 'apply_patch' && typeof argv[1] === 'string') {
      return patchCalls(id, parseApplyPatch(argv[1]), workdir, 'apply_patch');
    }
    const cmd = argvToCommand(argv);
    if (cmd !== null) {
      const m = /^apply_patch <<'?EOF'?\n([\s\S]*)\nEOF\s*$/.exec(cmd);
      if (m) return patchCalls(id, parseApplyPatch(m[1] ?? ''), workdir, 'apply_patch');
      return [bashCall(id, cmd, name)];
    }
  }
  return [otherCall(id, name, a)];
}

/** Parse one rollout file's lines. Pure. */
export function parseCodexLines(lines: string[], filePath: string): Session[] {
  const warnings: string[] = [];
  const events: SessionEvent[] = [];
  let id: string | null = null;
  let cwd: string | null = null;
  let branch: string | null = null;
  let version: string | null = null;
  let model = 'unknown';
  let lastTs = '';
  let n = 0;
  let cur = null as AssistantEvent | null;
  let curClosed = true;
  const texts = new Map<AssistantEvent, string[]>();
  /** call ids -> ids of the canonical calls they became (multi-file patches). */
  const callMap = new Map<string, string[]>();
  let prevTotal: string | null = null;
  let sawTokenCount = false;
  const unknownTypes = new Set<string>();

  // Newer files log the typed prompt twice (response_item user message + event_msg user_message).
  // Prefer user_message events when the file has any.
  const parsed: { obj: Json; line: number }[] = [];
  let hasUserMessageEvents = false;
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    try {
      const o = JSON.parse(line) as unknown;
      if (!isObj(o)) throw new Error('not an object');
      parsed.push({ obj: o, line: i + 1 });
      if (o['type'] === 'event_msg' && isObj(o['payload']) && o['payload']['type'] === 'user_message') hasUserMessageEvents = true;
    } catch {
      warnings.push(`line ${i + 1}: not valid JSON`);
    }
  });

  const sid = (): string => `codex:${id ?? path.basename(filePath, '.jsonl')}`;
  const newAssistant = (ts: string): AssistantEvent => {
    const a = blankAssistant(sid(), n++, ts, model);
    events.push(a);
    texts.set(a, []);
    cur = a;
    curClosed = false;
    return a;
  };
  const assistantFor = (ts: string): AssistantEvent => (cur && !curClosed ? cur : newAssistant(ts));
  const prompt = (text: string, ts: string): void => {
    const t = text.trim();
    if (t === '' || isInjectedUserText(t)) return;
    const slash = /^\/[\w-]+/.exec(t);
    events.push({ kind: 'user_prompt', uuid: eventUuid(sid(), n++), parentUuid: null, timestamp: ts, isSidechain: false, text: clean(t), slashCommand: slash ? slash[0] : null });
    curClosed = true;
  };

  for (const { obj, line } of parsed) {
    const ts = str(obj['timestamp']) ?? lastTs;
    if (ts) lastTs = ts;
    let type = str(obj['type']);
    let payload: Json = isObj(obj['payload']) ? obj['payload'] : {};
    // Early format: first line {id, timestamp, instructions}; bare response items after.
    if (type === null && str(obj['id']) && n === 0 && id === null) {
      id = str(obj['id']);
      continue;
    }
    if (type === null && obj['record_type'] === 'state') continue;
    if (type !== null && RESPONSE_ITEM_TYPES.has(type) && !isObj(obj['payload'])) {
      payload = obj;
      type = 'response_item';
    }
    switch (type) {
      case 'session_meta': {
        const meta: Json = isObj(payload['meta']) ? payload['meta'] : payload;
        id = str(meta['id']) ?? id;
        cwd = str(meta['cwd']) ?? cwd;
        version = str(meta['cli_version']) ?? version;
        const git = isObj(payload['git']) ? payload['git'] : isObj(meta['git']) ? meta['git'] : null;
        if (git) branch = str(git['branch']) ?? branch;
        break;
      }
      case 'turn_context':
        model = str(payload['model']) ?? model;
        cwd = cwd ?? str(payload['cwd']);
        break;
      case 'compacted':
        events.push({ kind: 'compact', uuid: eventUuid(sid(), n++), parentUuid: null, timestamp: ts, isSidechain: false });
        curClosed = true;
        break;
      case 'event_msg': {
        const et = str(payload['type']);
        if (et === 'user_message') prompt(str(payload['message']) ?? '', ts);
        else if (et === 'turn_aborted') {
          events.push({ kind: 'interrupt', uuid: eventUuid(sid(), n++), parentUuid: null, timestamp: ts, isSidechain: false, during: 'response' });
          curClosed = true;
        } else if (et === 'token_count') {
          sawTokenCount = true;
          const info = payload['info'];
          if (!isObj(info)) break;
          const total = isObj(info['total_token_usage']) ? info['total_token_usage'] : null;
          const key = total ? JSON.stringify(total) : null;
          if (key !== null && key === prevTotal) break; // the same count logged twice
          prevTotal = key;
          const last = isObj(info['last_token_usage']) ? info['last_token_usage'] : null;
          if (!last) {
            warnings.push(`line ${line}: token_count without last_token_usage; usage for this call skipped`);
            break;
          }
          // OpenAI input_tokens INCLUDE cached ones; output_tokens include reasoning.
          const cached = num(last['cached_input_tokens']);
          const u = usageOf(num(last['input_tokens']) - cached, num(last['output_tokens']), cached);
          const a = cur && !curClosed ? cur : newAssistant(ts);
          a.usage = addUsage(a.usage, u);
          curClosed = true;
        }
        break;
      }
      case 'response_item': {
        const it = str(payload['type']);
        if (it === 'message') {
          const role = str(payload['role']);
          const text = contentText(payload['content']);
          if (role === 'user') {
            if (!hasUserMessageEvents) prompt(text, ts);
          } else if (role === 'assistant') {
            const a = assistantFor(ts);
            texts.get(a)?.push(text);
          }
        } else if (it === 'reasoning') {
          assistantFor(ts);
        } else if (it === 'function_call' || it === 'custom_tool_call' || it === 'local_shell_call') {
          const a = assistantFor(ts);
          const calls = callsFor(payload, cwd);
          a.toolCalls.push(...calls);
          const callId = str(payload['call_id']) ?? str(payload['id']) ?? '';
          callMap.set(callId, calls.map((c) => c.id));
        } else if (it === 'function_call_output' || it === 'custom_tool_call_output') {
          const callId = str(payload['call_id']) ?? '';
          const out = parseCodexOutput(payload['output']);
          const rejected = /\b(exec command|patch) rejected by user\b/.test(out.text);
          const ids = callMap.get(callId) ?? [callId];
          events.push({
            kind: 'tool_result',
            uuid: eventUuid(sid(), n++),
            parentUuid: null,
            timestamp: ts,
            isSidechain: false,
            results: ids.map((tid) => result(tid, out.isError, out.text, out.exitCode, rejected)),
          });
        } else if (it !== null && !IGNORED_ITEM_TYPES.has(it)) {
          unknownTypes.add(`response_item:${it}`);
        }
        break;
      }
      default:
        if (type !== null && !IGNORED_TOP_TYPES.has(type)) unknownTypes.add(type);
    }
  }
  for (const [a, t] of texts) a.text = clean(t.filter((x) => x.trim() !== '').join('\n'), MAX_TEXT_CHARS);
  for (const u of unknownTypes) warnings.push(`unknown record type "${u}" skipped`);
  if (!sawTokenCount && events.some((e) => e.kind === 'assistant')) warnings.push('usage not logged in this file: cost unknown');
  if (events.length === 0) return [];
  return [
    finishSession({
      id: sid(),
      source: 'codex',
      filePath,
      projectPath: cwd === null ? null : clean(cwd),
      gitBranch: branch,
      toolVersion: version,
      events,
      warnings,
    }),
  ];
}

export function loadCodexFiles(files: readonly string[]): Session[] {
  const out: Session[] = [];
  for (const f of files) {
    const text = readText(f);
    if (text === null) continue;
    out.push(...parseCodexLines(text.split(/\r?\n/), f));
  }
  return out;
}

export const codexAdapter: LogAdapter = {
  id: 'codex',
  label: 'Codex CLI',
  defaultRoot: defaultCodexRoot,
  find: findCodexLogs,
  load: loadCodexFiles,
  formatConfidence: 'unverified',
  formatNote:
    'record names checked against the Codex CLI 0.173.0 binary, and the parse checked on a few real rollout files (2026-12-04, Windows)',
};
