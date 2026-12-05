/**
 * Shared data model for Benchstick P0 (Scan).
 *
 * Every module codes against these types. Adapters turn a tool's raw logs into
 * a normalized `Session`; the task splitter cuts a session into `Task`s;
 * signals, pricing and the report all read `Task`s.
 *
 * All text fields in these structures are ALREADY REDACTED by the adapter
 * (via src/privacy/redact.ts) before they leave the adapter. Nothing
 * downstream should ever see a raw secret.
 */

/**
 * Which coding tool produced the log. Each id with a log adapter is registered
 * in src/adapters/logs/index.ts; ids without one are reserved, never produced.
 */
export type ToolSource = 'claude-code' | 'codex' | 'gemini-cli' | 'aider' | 'opencode' | 'cursor';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Total cache-write tokens (sum of 5m + 1h when the breakdown is known). */
  cacheWriteTokens: number;
  /** Breakdown of cache writes by TTL, when the log provides it. */
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
}

export interface ToolCall {
  /** tool_use id, used to pair with its result. */
  id: string;
  /** e.g. "Edit", "Write", "MultiEdit", "Bash", "Read", "Task", "mcp__x__y". */
  name: string;
  /** Parsed tool input (redacted). */
  input: Record<string, unknown>;
  /** Files this call writes to, extracted by the adapter (absolute or as logged). */
  filesWritten: string[];
  /** For Bash-like calls: the command string (redacted). */
  command?: string;
}

export interface ToolResult {
  toolUseId: string;
  isError: boolean;
  /** True when the error is the user rejecting the tool call, not a real failure. */
  rejectedByUser: boolean;
  /** Redacted, truncated (<= 2000 chars) text of the result. */
  text: string;
  /** Bash exit code when it can be determined, else null. */
  exitCode: number | null;
}

interface EventBase {
  /** Log entry uuid. */
  uuid: string;
  parentUuid: string | null;
  /** ISO-8601 timestamp. */
  timestamp: string;
  /** True for entries produced inside a subagent (sidechain). */
  isSidechain: boolean;
}

/** Text the human actually typed (not tool results, not meta/system injected text). */
export interface UserPromptEvent extends EventBase {
  kind: 'user_prompt';
  text: string;
  /** Slash command name if the prompt was a slash command, e.g. "/clear". */
  slashCommand: string | null;
}

/** The user stopped the assistant ("[Request interrupted by user]"). */
export interface InterruptEvent extends EventBase {
  kind: 'interrupt';
  /** 'tool_use' when interrupted while a tool was running/awaiting approval. */
  during: 'response' | 'tool_use';
}

/** One assistant API message (streamed chunks with the same message id are merged). */
export interface AssistantEvent extends EventBase {
  kind: 'assistant';
  messageId: string;
  model: string;
  text: string;
  toolCalls: ToolCall[];
  /** Usage counted ONCE per API message (deduplicated across streamed chunks). */
  usage: Usage;
  stopReason: string | null;
  /**
   * Effort setting of the request that produced this reply ("low" ... "max"),
   * from Claude Code's main-thread api-request entries. Absent = not logged.
   */
  effort?: string;
}

export interface ToolResultEvent extends EventBase {
  kind: 'tool_result';
  results: ToolResult[];
}

/** Context compaction / summary boundary. */
export interface CompactEvent extends EventBase {
  kind: 'compact';
}

export type SessionEvent =
  | UserPromptEvent
  | InterruptEvent
  | AssistantEvent
  | ToolResultEvent
  | CompactEvent;

/**
 * One run of a user-configured hook (a command Claude Code runs around tool
 * calls, prompts, stops and session start), read from the transcript's
 * attachment entries. Hooks on the same event for the same tool call run in
 * parallel, so their wait is the longest of them, not the sum.
 */
export interface HookRun {
  at: string;
  /** Session id, so tool-call groups never merge across sessions. */
  session: string;
  /** Hook event: PreToolUse, PostToolUse, Stop, SessionStart, UserPromptSubmit, ... */
  event: string;
  /** Script name taken from the command (redacted), never the full command. */
  label: string;
  /** Runs sharing a group ran in parallel for one moment (tool call id + event). */
  group: string;
  /** How long the hook ran; null when not logged (async or cancelled hooks). */
  durationMs: number | null;
  /** False for async hooks, which do not hold Claude up. */
  blocking: boolean;
  outcome: 'ok' | 'error' | 'cancelled';
  /** Size of the transcript entry: hook output is stored in the log. */
  bytes: number;
}

export interface Session {
  /** Session id from the log. */
  id: string;
  source: ToolSource;
  /** Path of the main log file this session was read from. */
  filePath: string;
  /** Working directory of the session (project path), redacted. */
  projectPath: string | null;
  gitBranch: string | null;
  /** Tool version string, e.g. "2.0.14" (the first one seen in the session). */
  toolVersion: string | null;
  /**
   * Versions over time when the tool was updated during the session (a resumed
   * session), each with the moment it was first seen, oldest first. Absent when
   * one version ran the whole session.
   */
  toolVersions?: ToolVersionMark[];
  startedAt: string;
  endedAt: string;
  /** Distinct model ids seen in assistant events (excluding "<synthetic>"). */
  models: string[];
  /** Ordered events, main chain and sidechains merged by timestamp. */
  events: SessionEvent[];
  /** Non-fatal problems: unparseable lines, unknown entry types, etc. */
  warnings: string[];
  /**
   * True when every top-level prompt was sent by a program (a hook, script or
   * SDK call running the tool headlessly), none typed by a person. Such
   * sessions are left out of setup comparisons. Absent = not known / human.
   */
  automated?: boolean;
  /** Hook runs recorded in the log (Claude Code). Absent = none logged. */
  hooks?: HookRun[];
  /**
   * The tool's own cost totals (Claude Code cost-state), to cross-check
   * Benchstick's pricing. A total covers one run of the tool, from the run's
   * start to the point it was written, so each comes with that time window.
   * Absent = not logged, nothing happened in the window, or the tool did not
   * know a model's price.
   */
  toolCost?: ToolCostWindow[];
}

export interface ToolVersionMark {
  /** First time this version was seen (ISO). */
  from: string;
  version: string;
}

export interface ToolCostWindow {
  usd: number;
  /** Run start (ISO). */
  from: string;
  /** Timestamp of the last log entry before the total was written (ISO). */
  to: string;
}

export interface Task {
  /** `${sessionId}#${index}` */
  id: string;
  sessionId: string;
  index: number;
  /** The prompt that opened the task (redacted, truncated to 500 chars). */
  prompt: string;
  startedAt: string;
  endedAt: string;
  /** Models used inside the task. */
  models: string[];
  /** Why the splitter started this task. */
  boundary: 'session_start' | 'new_prompt' | 'idle_gap' | 'clear' | 'compact';
  /** The events of this task, in order (first event is normally a user_prompt). */
  events: SessionEvent[];
  /** Version of the tool that ran the session (absent on older scans or when not logged). */
  toolVersion?: string;
}

export interface TaskSignals {
  taskId: string;
  /** Number of follow-up human prompts inside the task classified as corrections. */
  corrections: number;
  /** Follow-up human prompts inside the task (all kinds, excluding the opening prompt). */
  followUps: number;
  interrupts: number;
  /** Tool calls the user rejected at the permission prompt. */
  toolRejections: number;
  toolCalls: number;
  toolFailures: number;
  /** Bash commands re-run with the identical command string after their previous run failed. */
  retries: number;
  /** Count of edits to a file already edited within the last N assistant turns. */
  reworkEdits: number;
  /** Distinct files written in the task. */
  filesTouched: number;
  assistantTurns: number;
  /** Wall time from first to last event, ms. */
  durationMs: number;
  usage: Usage;
  /** Max (input + cacheRead + cacheWrite) seen on one API call: proxy for context used. */
  peakContextTokens: number;
  /**
   * P1: false when a prompt of the task is not English, so the English-only
   * correction detector cannot be trusted; the task is then left out of
   * correction rates instead of counting as "no corrections".
   * Missing (P0 data) means true.
   */
  correctionsMeasured?: boolean;
}

export interface CostBreakdown {
  /** USD, API-list-price equivalent. null if any model in the task is unpriced. */
  usd: number | null;
  /** Models with no price entry. */
  unpricedModels: string[];
  /** Price table version/date used. */
  priceTableDate: string;
}

/** The per-setup aggregate the report shows. In P0 a "setup" = tool + model. */
export interface SetupSummary {
  setup: string;
  tool: ToolSource;
  model: string;
  tasks: number;
  correctionRate: number;
  interruptRate: number;
  toolFailureRate: number;
  reworkRate: number;
  medianCostUsd: number | null;
  totalCostUsd: number | null;
  medianDurationMs: number;
  medianTurns: number;
}

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 0,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
    cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
}
