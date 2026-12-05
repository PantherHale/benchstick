/**
 * Hand-built normalized Session objects for tests.
 *
 * Timestamps: every builder takes `ts`, either an ISO string or a number of SECONDS
 * after T0 (2026-01-01T00:00:00.000Z). If omitted, a module-level clock advances by
 * one second per event; call `resetClock()` in tests that rely on it.
 */
import type {
  AssistantEvent,
  CompactEvent,
  InterruptEvent,
  Session,
  SessionEvent,
  Task,
  ToolCall,
  ToolResult,
  ToolResultEvent,
  Usage,
  UserPromptEvent,
} from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';

export const T0 = Date.parse('2026-01-01T00:00:00.000Z');
export type Ts = string | number;

let clock = 0;
let seq = 0;

export function resetClock(): void {
  clock = 0;
  seq = 0;
}

/** Seconds after T0 -> ISO. */
export function at(seconds: number): string {
  return new Date(T0 + seconds * 1000).toISOString();
}
export const minutes = (m: number): number => m * 60;

function stamp(ts: Ts | undefined): string {
  if (typeof ts === 'string') return ts;
  if (typeof ts === 'number') {
    clock = ts;
    return at(ts);
  }
  clock += 1;
  return at(clock);
}

function base(ts: Ts | undefined, sidechain = false) {
  seq += 1;
  return { uuid: `u${seq}`, parentUuid: seq > 1 ? `u${seq - 1}` : null, timestamp: stamp(ts), isSidechain: sidechain };
}

export interface EventOpts {
  sidechain?: boolean;
}

export function prompt(text: string, ts?: Ts, opts: EventOpts & { slashCommand?: string | null } = {}): UserPromptEvent {
  return { ...base(ts, opts.sidechain), kind: 'user_prompt', text, slashCommand: opts.slashCommand ?? null };
}

/** A slash-command prompt, e.g. slash('/clear'). */
export function slash(command: string, ts?: Ts, args = ''): UserPromptEvent {
  return prompt(args ? `${command} ${args}` : command, ts, { slashCommand: command });
}

export function usage(u: Partial<Usage> = {}): Usage {
  const x = { ...emptyUsage(), ...u };
  if (u.cacheWriteTokens === undefined) x.cacheWriteTokens = x.cacheWrite5mTokens + x.cacheWrite1hTokens;
  return x;
}

export interface AssistantSpec {
  model?: string;
  text?: string;
  toolCalls?: ToolCall[];
  usage?: Partial<Usage>;
  sidechain?: boolean;
  stopReason?: string | null;
}

export function assistant(spec: AssistantSpec = {}, ts?: Ts): AssistantEvent {
  const b = base(ts, spec.sidechain);
  return {
    ...b,
    kind: 'assistant',
    messageId: `msg_${b.uuid}`,
    model: spec.model ?? 'claude-sonnet-4-5',
    text: spec.text ?? '',
    toolCalls: spec.toolCalls ?? [],
    usage: usage(spec.usage),
    stopReason: spec.stopReason ?? (spec.toolCalls && spec.toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
  };
}

export function toolCall(name: string, input: Record<string, unknown>, extra: Partial<ToolCall> & { id: string }): ToolCall {
  return { name, input, filesWritten: [], ...extra };
}

export function bash(id: string, command: string): ToolCall {
  return toolCall('Bash', { command }, { id, command });
}

export function edit(id: string, file: string): ToolCall {
  return toolCall('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, { id, filesWritten: [file] });
}

export function write(id: string, file: string): ToolCall {
  return toolCall('Write', { file_path: file, content: 'x' }, { id, filesWritten: [file] });
}

export function read(id: string, file: string): ToolCall {
  return toolCall('Read', { file_path: file }, { id });
}

export function ok(toolUseId: string, text = 'ok', exitCode: number | null = null): ToolResult {
  return { toolUseId, isError: false, rejectedByUser: false, text, exitCode };
}

export function fail(toolUseId: string, text = 'Error', exitCode: number | null = 1): ToolResult {
  return { toolUseId, isError: true, rejectedByUser: false, text, exitCode };
}

export function rejected(toolUseId: string): ToolResult {
  return { toolUseId, isError: true, rejectedByUser: true, text: "The user doesn't want to proceed with this tool use.", exitCode: null };
}

export function toolResult(results: ToolResult | ToolResult[], ts?: Ts, opts: EventOpts = {}): ToolResultEvent {
  return { ...base(ts, opts.sidechain), kind: 'tool_result', results: Array.isArray(results) ? results : [results] };
}

export function interrupt(during: 'response' | 'tool_use' = 'response', ts?: Ts): InterruptEvent {
  return { ...base(ts), kind: 'interrupt', during };
}

export function compact(ts?: Ts): CompactEvent {
  return { ...base(ts), kind: 'compact' };
}

export function session(events: SessionEvent[], id = 'sess-test'): Session {
  const models = [
    ...new Set(events.flatMap((e) => (e.kind === 'assistant' && e.model !== '<synthetic>' ? [e.model] : []))),
  ];
  return {
    id,
    source: 'claude-code',
    filePath: `/home/dev/.claude/projects/example/${id}.jsonl`,
    projectPath: '/home/dev/example',
    gitBranch: 'main',
    toolVersion: '2.0.14',
    startedAt: events[0]?.timestamp ?? at(0),
    endedAt: events[events.length - 1]?.timestamp ?? at(0),
    models,
    events,
    warnings: [],
  };
}

/** Wrap events directly into a Task (for signal tests that bypass the splitter). */
export function task(events: SessionEvent[], id = 'sess-test#0'): Task {
  const first = events.find((e) => e.kind === 'user_prompt');
  return {
    id,
    sessionId: id.split('#')[0] ?? id,
    index: 0,
    prompt: first?.kind === 'user_prompt' ? first.text : '',
    startedAt: events[0]?.timestamp ?? at(0),
    endedAt: events[events.length - 1]?.timestamp ?? at(0),
    models: [],
    boundary: 'session_start',
    events,
  };
}
