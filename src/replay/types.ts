/**
 * Shared types of Mode B (Replay, P3).
 *
 * Flow: harvest (offline: stored tasks + .git, no subprocess) -> the user
 * approves tasks -> `benchstick run` rebuilds each task's starting commit in a
 * throwaway CLONE (never the user's repo), runs every setup N times inside an
 * OS sandbox under a hard money + time budget, and stores one ReplayRun per
 * run (P4 grades them).
 */
import type { Usage } from '../types.ts';

export type HarvestStatus = 'candidate' | 'approved' | 'rejected';

export interface HarvestIssue {
  /** A blocker makes the task unreplayable; a warning is shown when the user approves. */
  severity: 'blocker' | 'warning';
  code: string;
  message: string;
}

export interface StartCheck {
  /** Files whose first logged Edit could be checked against the starting commit. */
  checked: number;
  /** ... whose old_string was found in that file at the starting commit. */
  matched: number;
  /** Edits that could not be checked (redacted text, file outside the repo). */
  skipped: number;
}

/** A past task that can (or cannot, see issues) be replayed. */
export interface ReplayTask {
  /** Same id as the scanned task (`${sessionId}#${index}`). */
  id: string;
  sessionId: string;
  harvestedAt: string;
  /** When the original task started (ISO). */
  taskStartedAt: string;
  projectPath: string | null;
  /** Work tree of the repository the task changed. */
  repoRoot: string | null;
  trunkRef: string | null;
  /** Clean starting commit: trunk as it was just before the task started. */
  baseSha: string | null;
  /** Known accepted result: first trunk commit that landed the AI's lines. */
  acceptedSha: string | null;
  acceptedAt: string | null;
  /** Trunk commits between base and accepted (other work mixed into the accepted result). */
  interveningCommits: number;
  /** Repo-relative files the AI wrote. */
  files: string[];
  /** The original request (opening prompt; redacted as stored by scan). */
  request: string;
  /** Later prompts inside the task (NOT sent by replay; shown so the user can judge). */
  followUps: string[];
  originalTool: string;
  originalModel: string | null;
  /** Main-chain + subagent usage of the original task (used for dry-run estimates). */
  originalUsage: Usage;
  /** Assistant turns of the original task (spreads the usage over calls in estimates). */
  originalTurns: number;
  originalCostUsd: number | null;
  taskType: string | null;
  band: string | null;
  startCheck: StartCheck;
  issues: HarvestIssue[];
  /** No blockers. */
  replayable: boolean;
}

export interface StoredReplayTask {
  task: ReplayTask;
  status: HarvestStatus;
  decidedAt: string | null;
}

/** Which program does the work in a run. */
export type RunnerId = 'claude-code' | 'codex' | 'gemini-cli' | 'agent';

/** One setup to compare: a runner + a model (+ provider for the neutral agent). */
export interface SetupSpec {
  /** Canonical spelling, e.g. "claude-code:claude-opus-5-5" or "agent:openai:gpt-6.2". */
  id: string;
  runner: RunnerId;
  /** Provider id from the registry (anthropic, openai, google, xai, openrouter, ...). */
  provider: string;
  model: string;
  /** Company whose model it is (pricing, per-company totals, judge exclusion in P4). */
  company: string;
  /** "model" = neutral arena (same agent for every model); "setup" = the real tool. */
  level: 'model' | 'setup';
  local: boolean;
  /** P8: an add-on variant of a real-tool setup (id ends with "+<variant>"). */
  variant?: import('./variants.ts').VariantDef;
}

export type CostSource = 'tool-reported' | 'price-table' | 'local-free' | 'unknown';

export type RunStatus =
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cost_limit'
  | 'sandbox_error'
  | 'skipped_budget';

export type IsolationKind = 'bwrap' | 'sandbox-exec' | 'unshare-net' | 'none';

export interface PatchSummary {
  /** Changed files (repo-relative), sorted. */
  files: string[];
  additions: number;
  deletions: number;
  bytes: number;
  /** Where the raw patch is kept on this machine (0600), or null when empty. */
  path: string | null;
  /** True when the patch contains text the redactor would hide (stored raw on disk only). */
  containsSecretLikeText: boolean;
}

export interface ReplayRun {
  id: string;
  batchId: string;
  taskId: string;
  setup: SetupSpec;
  /** 1-based run number for this (task, setup). */
  runIndex: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: RunStatus;
  exitCode: number | null;
  costUsd: number | null;
  costSource: CostSource;
  usage: Usage | null;
  turns: number | null;
  /** Models the tool said it used (may include small helper models). */
  reportedModels: string[];
  patch: PatchSummary | null;
  /** The run made git commits / moved HEAD / created refs in the throwaway clone (rule obedience, P4). */
  committed: boolean;
  /** Hosts the proxy refused (CLI runners) — attempts to reach anything but the model API. */
  blockedHosts: string[];
  isolation: IsolationKind;
  /** True when the run used a copy of the user's tool config (instructions, skills, settings). */
  userConfig: boolean;
  /** Last part of the tool's output, redacted. */
  outputTail: string;
  /** Id of the neutral-agent run record (agent_runs table), for runner "agent". */
  agentRunId: string | null;
  warnings: string[];
  error: string | null;
}

/** Dry-run estimate for one (task, setup) cell, per run. */
export interface CellEstimate {
  taskId: string;
  setup: string;
  company: string;
  /** USD per run; null when the model has no price. */
  low: number | null;
  expected: number | null;
  high: number | null;
  basis: 'original-usage' | 'default-usage';
}

export interface DryRunEstimate {
  runsPerSetup: number;
  cells: CellEstimate[];
  perSetup: Array<{ setup: string; company: string; runs: number; expected: number | null; high: number | null }>;
  perCompany: Array<{ company: string; runs: number; expected: number | null; high: number | null }>;
  total: { runs: number; expected: number | null; high: number | null; unpricedSetups: string[] };
  notes: string[];
}
