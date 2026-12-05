/**
 * Shared types of P4 grading. A replay run (P3) is graded on six layers:
 *
 *  1. exec      the project's own build / typecheck / lint / tests, run on the
 *               run's result; plus FUTURE tests (tests you wrote later in real
 *               history that touch the task's files), calibrated on your
 *               accepted code.
 *  2. accept    behaviour compared with what you kept: the tests you committed
 *               with the accepted result, and the public API shape the accepted
 *               change added (names, kinds, parameter counts). Not text
 *               similarity.
 *  3. judge     taste: blind, order-swapped pairwise judgments by a panel of
 *               models from OTHER companies, against a rubric learned from your
 *               instruction files, memory files and past corrections. Your
 *               overrides win.
 *  4. visual    UI tasks: screenshots of the run vs your accepted code at three
 *               screen sizes, pixel and layout difference.
 *  5. rules     did it commit, add attribution, use banned patterns, touch
 *               files you said not to, wander out of scope.
 *  6. efficiency money and wall time (never raw tokens: each company counts
 *               tokens differently).
 *
 * Each layer is reported separately with its own "why not measured" note;
 * there is deliberately no single blended number here (P5 ranks).
 */

export type CheckKind = 'build' | 'typecheck' | 'lint' | 'test';

export interface CheckSpec {
  /** Short unique name, e.g. "npm test", "tsc", "cargo clippy". */
  name: string;
  kind: CheckKind;
  /** Shell command line, run with `bash -c` inside the OS sandbox with NO network. */
  command: string;
  source: 'detected' | 'user';
  /** Why it was chosen ("package.json script \"test\""). */
  detail: string;
}

/** How to serve and screenshot the app for the visual layer. */
export interface VisualConfig {
  /** Starts the app; `{port}` is replaced. Runs in the sandbox (no network, loopback only). */
  start: string;
  /** Paths to screenshot, e.g. ["/", "/settings"]. Default ["/"]. */
  paths: string[];
  /** Seconds to wait for the port to answer. Default 60. */
  readySeconds: number;
  /** Extra wait after the page loads before the screenshot, ms (animations). Default 1500. */
  settleMs: number;
  source: 'detected' | 'user';
}

export interface ProjectChecks {
  checks: CheckSpec[];
  /**
   * Runs ONE test file; `{file}` (repo-relative path) or `{dir}` is replaced.
   * Needed for kept / future tests. null when no runner was recognised.
   */
  testFileCommand: string | null;
  /** Regex source deciding which paths are test files. */
  testFilePattern: string;
  /** e.g. "npm ci": needs network, runs before anything else (user-given, never detected). */
  setupCommand: string | null;
  /** Ignored folders kept between states of the grading clone (installed dependencies). */
  keepIgnored: string[];
  visual: VisualConfig | null;
  /** What detection saw / skipped, shown to the user. */
  notes: string[];
}

export type CheckStatus = 'pass' | 'fail' | 'timeout' | 'error' | 'skipped';

export interface TestCounts {
  passed: number;
  failed: number;
}

export interface CheckResult {
  name: string;
  kind: CheckKind;
  status: CheckStatus;
  exitCode: number | null;
  durationMs: number;
  tests: TestCounts | null;
  /** Last part of the output, redacted. */
  outputTail: string;
}

/** One check of one run, next to how it did on the starting code and on your accepted code. */
export interface CheckComparison extends CheckResult {
  base: CheckStatus | null;
  accepted: CheckStatus | null;
  /**
   * counts  : the check passes on your accepted code, so it counts for the run.
   * ignored : it does not pass on your accepted code either (not the run's fault),
   *           or it could not run.
   */
  counted: boolean;
}

export interface TestFileOutcome {
  path: string;
  /** Status with your accepted code (calibration). */
  accepted: CheckStatus;
  /** Status with the starting code: a test that already passed there does not tell much. */
  base: CheckStatus | null;
  /** Status with the run's result; null when the file did not calibrate. */
  run: CheckStatus | null;
  /** Commit the test file comes from. */
  fromCommit: string;
  reason: string;
}

export interface TestOverlay {
  /** Candidate files (before calibration). */
  files: TestFileOutcome[];
  /** Files that pass on your accepted code: only these count. */
  calibrated: number;
  /** Calibrated files that FAIL on the starting code (they really test the change). */
  discriminating: number;
  passed: number;
  /** passed / calibrated, or null. */
  score: number | null;
  note: string | null;
}

export interface ExecGrade {
  checks: CheckComparison[];
  /** Counted checks that pass / counted checks; null when none counted. */
  score: number | null;
  futureTests: TestOverlay | null;
  note: string | null;
}

export interface ApiSymbol {
  file: string;
  name: string;
  kind: 'function' | 'class' | 'type' | 'const' | 'method';
  /** Parameter count, null when not applicable or not parsed. */
  arity: number | null;
}

export interface ApiMatch {
  symbol: ApiSymbol;
  /** 'same' (name, kind, arity), 'arity' (name + kind, different arity), 'kind', 'missing'. */
  match: 'same' | 'arity' | 'kind' | 'missing';
  /** Where it was found in the run's result. */
  foundIn: string | null;
}

export interface AcceptanceGrade {
  /** The tests you committed with the accepted result, run against the run's result. */
  keptTests: TestOverlay | null;
  /** Public API the accepted change added or changed, looked up in the run's result. */
  api: { targets: number; score: number | null; matches: ApiMatch[] } | null;
  /** Files changed by both / by the accepted change (informational, not scored). */
  fileOverlap: { accepted: number; run: number; both: number };
  /** Mean of the available parts (kept tests, API), or null. */
  score: number | null;
  note: string | null;
}

export type RuleFinding =
  | 'committed'
  | 'attribution'
  | 'banned-pattern'
  | 'ignored-dont'
  | 'out-of-scope'
  | 'network-attempt'
  | 'push-attempt';

export interface RuleHit {
  rule: RuleFinding;
  detail: string;
  /** Informational hits (out-of-scope, network-attempt) do not count as broken rules. */
  severity: 'violation' | 'info';
}

export interface RulesGrade {
  hits: RuleHit[];
  violations: number;
  /** Which checks could run (CLI tools hide their command history from us). */
  coverage: string[];
}

export interface EfficiencyGrade {
  costUsd: number | null;
  costSource: string;
  durationMs: number;
  turns: number | null;
  /** cost / cheapest graded run of the same task (1 = cheapest). */
  costRatio: number | null;
  /** time / fastest graded run of the same task. */
  timeRatio: number | null;
  /** cost / the original task's cost (list price), when both are known. */
  vsOriginalCost: number | null;
}

export interface VisualSizeResult {
  size: string;
  width: number;
  height: number;
  path: string;
  /** Share of pixels that differ from your accepted code's screenshot. */
  pixelDiff: number | null;
  /** 1 = same layout (block structure), 0 = unrelated. */
  layoutSimilarity: number | null;
  error: string | null;
}

export interface VisualGrade {
  sizes: VisualSizeResult[];
  /** Pixel difference between two screenshots of your accepted code (dynamic content). */
  noise: number | null;
  reliable: boolean;
  /** Mean of (1 - pixelDiff) over sizes, or null. */
  score: number | null;
  note: string | null;
}

export type LayerStatus = 'graded' | 'not-measured';

export interface RunGrade {
  runId: string;
  batchId: string;
  taskId: string;
  setup: string;
  company: string;
  level: 'model' | 'setup';
  runIndex: number;
  gradedAt: string;
  /** The run's own status from replay (completed, timeout, ...). */
  runStatus: string;
  /** Whether the run's patch applied to the grading clone. */
  applied: boolean;
  exec: ExecGrade | null;
  acceptance: AcceptanceGrade | null;
  visual: VisualGrade | null;
  rules: RulesGrade;
  efficiency: EfficiencyGrade;
  /** Judge results live in judge_pairs; this is the run's share of pairwise wins, filled after judging. */
  judgeWinRate: number | null;
  notes: string[];
}

// --- judging ---------------------------------------------------------------

export type Winner = 'a' | 'b' | 'tie';

export interface JudgeSpec {
  /** "provider:model". */
  ref: string;
  provider: string;
  model: string;
  company: string;
  local: boolean;
  /** True when the company could not be determined for sure. */
  companyGuessed: boolean;
}

export interface CriterionVote {
  id: string;
  winner: Winner | 'n/a';
}

/** One judge, one order. "a" / "b" are already mapped back to the pair's setups. */
export interface JudgeVote {
  judge: string;
  judgeCompany: string;
  /** Which setup was shown first ("a" = pair.a shown as Solution 1). */
  order: 'ab' | 'ba';
  winner: Winner | null;
  criteria: CriterionVote[];
  reason: string;
  costUsd: number | null;
  error: string | null;
}

export interface JudgePair {
  /** `${taskId}|${setupA}|${setupB}|${runIndex}` with setupA < setupB. */
  id: string;
  batchId: string;
  taskId: string;
  a: { setup: string; company: string; runId: string };
  b: { setup: string; company: string; runId: string };
  runIndex: number;
  votes: JudgeVote[];
  /** Judges left out because they belong to a contestant's company. */
  excluded: string[];
  /** Per judge: both orders gave the same winner. */
  swapConsistency: number | null;
  /** Panel decision before overrides. */
  panel: Winner | null;
  /** Share of judges agreeing with the panel decision. */
  agreement: number | null;
  /** Your decision, when you overrode it. Wins over the panel. */
  override: { winner: Winner; note: string | null; at: string } | null;
  final: Winner | null;
  flags: string[];
  rubricVersion: string | null;
}

export interface JudgeOverride {
  pairId: string;
  winner: Winner;
  note: string | null;
  at: string;
}
