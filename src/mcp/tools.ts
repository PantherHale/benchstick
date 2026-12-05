/**
 * The five Benchstick MCP tools.
 *
 *   benchstick_scan       offline   read your coding-tool logs into the local database
 *   benchstick_compare    offline   your setups side by side (logs + graded replays)
 *   benchstick_recommend  offline   the recommendation card per project
 *   benchstick_replay     NETWORK   replay approved tasks under a hard budget (preview, then confirm)
 *   benchstick_apply      WRITES    write per-project model settings (preview diff, then confirm)
 *
 * Every call runs `benchstick <command>` in a child process (spawn.ts), so the
 * offline commands run under the same offline guard as in a terminal.
 *
 * replay and apply never act on the first call. Without `confirm_token` they
 * return a preview (cost estimate / settings diff) and a token bound to those
 * exact arguments; only a second call with that token acts, and when the
 * client supports MCP elicitation the server ALSO asks the human directly.
 * replay additionally requires `budget_usd` (a hard cap) that must be within
 * the server's --max-budget, refuses a second batch while one is running, and
 * does not expose --allow-weak-sandbox / --allow-unpriced (terminal only).
 */
import { ConfirmTokens } from './confirm.ts';
import { createJobDir, jobStatus, newJobId, runningJobs, saveJob, type JobRecord } from './jobs.ts';
import { textResult, ToolInputError, type ElicitResult, type ToolContext, type ToolHandler, type ToolResult } from './protocol.ts';
import type { CliResult, RunCli, StartJob } from './spawn.ts';
import { formatDigest, type ScanDigest } from '../report/digest.ts';

export const DEFAULT_MAX_BUDGET_USD = 10;

export interface ToolDeps {
  runCli: RunCli;
  startJob: StartJob;
  tokens: ConfirmTokens;
  /** ~/.benchstick (jobs live under it). */
  home: string;
  maxBudgetUsd: number;
  /** Extra args for every child (e.g. ['--db=/x.db']). */
  dbArgs: string[];
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
}

// ---------------------------------------------------------------- arguments

type Args = Record<string, unknown>;

function checkKeys(args: Args, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length) throw new ToolInputError(`Unknown argument(s): ${extra.join(', ')}. Allowed: ${allowed.join(', ') || 'none'}.`);
}

function optString(args: Args, key: string, max = 4096): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.trim() === '') throw new ToolInputError(`${key} must be a non-empty string.`);
  if (v.length > max || /[\0\n\r]/.test(v)) throw new ToolInputError(`${key} is too long or contains control characters.`);
  return v.trim();
}

function optBool(args: Args, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new ToolInputError(`${key} must be true or false.`);
  return v;
}

function optNumber(args: Args, key: string, opts: { min: number; integer?: boolean }): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < opts.min || (opts.integer && !Number.isInteger(v))) {
    throw new ToolInputError(`${key} must be a ${opts.integer ? 'whole ' : ''}number >= ${opts.min}.`);
  }
  return v;
}

function optList(args: Args, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const items = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v : null;
  if (!items || !items.every((x) => typeof x === 'string')) throw new ToolInputError(`${key} must be a list of strings.`);
  const out = (items as string[]).map((x) => x.trim()).filter(Boolean);
  if (out.some((x) => x.includes(',') || /[\0\n\r]/.test(x) || x.length > 300)) throw new ToolInputError(`${key} has an invalid entry.`);
  return out.length ? out : undefined;
}

function oneOf<T extends string>(args: Args, key: string, allowed: readonly T[]): T | undefined {
  const v = optString(args, key);
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new ToolInputError(`${key} must be one of: ${allowed.join(', ')}.`);
  return v as T;
}

/** Always `--name=value`, so a value that starts with "-" can never be read as a flag. */
const flag = (name: string, v: string | number | undefined): string[] => (v === undefined ? [] : [`--${name}=${v}`]);

// ---------------------------------------------------------------- children

function failure(what: string, r: CliResult): ToolResult {
  if (r.timedOut) return textResult(`${what} took too long and was stopped.`, undefined, true);
  const msg = (r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`).split('\n').slice(-12).join('\n');
  return textResult(`${what} failed: ${msg.replace(/^benchstick: /, '')}`, undefined, true);
}

async function run(deps: ToolDeps, args: string[], ctx: ToolContext): Promise<CliResult> {
  return deps.runCli([...args, ...deps.dbArgs], { signal: ctx.signal });
}

function parseJson<T>(r: CliResult, what: string): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(`${what}: could not read the result (not JSON). Output started with: ${r.stdout.slice(0, 200)}`);
  }
}

const CONFIRM_SCHEMA = {
  type: 'object',
  properties: { confirm: { type: 'boolean', title: 'Yes, go ahead', description: 'Tick to approve exactly what is described above.', default: false } },
  required: ['confirm'],
};

/** When the client can ask the human, ask; returns a refusal message or null when approved (or not supported). */
async function askHuman(ctx: ToolContext, message: string): Promise<string | null> {
  if (!ctx.elicit) return null;
  let r: ElicitResult;
  try {
    r = await ctx.elicit(message, CONFIRM_SCHEMA);
  } catch (e) {
    return `Could not ask you to confirm (${e instanceof Error ? e.message : String(e)}); nothing was done.`;
  }
  if (r.action === 'accept' && r.content?.['confirm'] === true) return null;
  return r.action === 'accept' ? 'Not confirmed (the box was not ticked); nothing was done.' : `You ${r.action === 'decline' ? 'declined' : 'cancelled'}; nothing was done.`;
}

const OFFLINE = ' Offline: reads local files only, nothing leaves this machine.';

// ---------------------------------------------------------------- tools

function scanTool(deps: ToolDeps): ToolHandler {
  const allowed = ['logs_dir', 'skip_survival'];
  return {
    definition: {
      name: 'benchstick_scan',
      title: 'Scan coding-AI logs',
      description:
        'Read the local Claude Code logs into Benchstick\'s database and summarise how each setup (coding tool + model) did on your real tasks: ' +
        'corrections, interrupts, rule violations, code survival in git, cost, with 95% intervals and only statistically clear findings. ' +
        'Use when the user asks which AI/model works best for them, how their setups compare, or to refresh data before compare/recommend.' +
        OFFLINE +
        ' Free (no model calls). Also rewrites the local HTML report.',
      inputSchema: {
        type: 'object',
        properties: {
          logs_dir: { type: 'string', description: 'Claude Code projects folder (default ~/.claude/projects).' },
          skip_survival: { type: 'boolean', description: 'Skip reading git history this time (faster; stored survival results are kept).' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Scan coding-AI logs', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async call(args, ctx) {
      checkKeys(args, allowed);
      const logs = optString(args, 'logs_dir');
      const skip = optBool(args, 'skip_survival');
      const r = await run(deps, ['scan', '--json', ...flag('logs', logs), ...(skip ? ['--skip-survival'] : [])], ctx);
      if (r.code !== 0) return failure('Scan', r);
      const out = parseJson<{ result: { scannedFiles: number; sessions: number; tasks: number; reportPath: string; warnings: string[]; unpricedModels: string[]; survival: { measured: number; skipped: boolean } }; digest: ScanDigest }>(r, 'scan');
      const head =
        `Scanned ${out.result.scannedFiles} log file(s): ${out.result.sessions} session(s), ${out.result.tasks} task(s). ` +
        `Report: ${out.result.reportPath}` +
        (out.result.survival.skipped ? '\nCode survival: skipped this time.' : `\nCode survival: ${out.result.survival.measured} task(s) checked against git this scan (results are in the per-setup survival numbers below).`) +
        (out.result.unpricedModels.length ? `\nUnpriced models (no cost shown): ${out.result.unpricedModels.join(', ')}` : '') +
        (out.result.warnings.length ? `\n${out.result.warnings.length} warning(s), listed in the report.` : '');
      return textResult(`${head}\n\n${formatDigest(out.digest)}`, { result: out.result, digest: out.digest as unknown as Record<string, unknown> });
    },
  };
}

function compareTool(deps: ToolDeps): ToolHandler {
  const allowed = ['project', 'task_type', 'setups', 'level'];
  return {
    definition: {
      name: 'benchstick_compare',
      title: 'Compare AI coding setups',
      description:
        'Compare the user\'s setups (tool + model) from data already in Benchstick\'s database: observational numbers from their logs with 95% intervals, ' +
        'and, when graded replays exist, the controlled Bradley-Terry ranking. Filter by project (folder name or path), task type ' +
        '(ui, bugfix, feature, refactor, tests, docs, infra, research, review, game) or setups (substring match). Run benchstick_scan first if the data may be stale.' +
        OFFLINE,
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project folder name or full path.' },
          task_type: { type: 'string', enum: ['ui', 'bugfix', 'feature', 'refactor', 'tests', 'docs', 'infra', 'research', 'review', 'game'] },
          setups: { type: 'array', items: { type: 'string' }, description: 'Only setups whose name contains one of these (e.g. ["opus", "codex"]).' },
          level: { type: 'string', enum: ['setup', 'model'], description: 'Replay ranking level: setup = real tool, model = neutral arena.' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Compare AI coding setups', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async call(args, ctx) {
      checkKeys(args, allowed);
      const setups = optList(args, 'setups');
      const r = await run(
        deps,
        ['compare', ...flag('project', optString(args, 'project')), ...flag('type', optString(args, 'task_type')), ...flag('setups', setups?.join(',')), ...flag('level', oneOf(args, 'level', ['setup', 'model'] as const))],
        ctx,
      );
      if (r.code !== 0) return failure('Compare', r);
      return textResult(r.stdout);
    },
  };
}

function recommendTool(deps: ToolDeps): ToolHandler {
  const allowed = ['project'];
  return {
    definition: {
      name: 'benchstick_recommend',
      title: 'Recommend a setup per project',
      description:
        'The recommendation card for each project: which setup to use per task type, with head-to-head win rates and intervals, a cheaper "as good" ' +
        'option when the data supports one, and what the logs suggest (labelled observational). Recommendations need graded replays; ' +
        'without them this says so and shows the observational findings instead. Never invents a "% of quality" figure.' +
        OFFLINE,
      inputSchema: {
        type: 'object',
        properties: { project: { type: 'string', description: 'Project folder name or full path (default: all projects).' } },
        additionalProperties: false,
      },
      annotations: { title: 'Recommend a setup per project', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async call(args, ctx) {
      checkKeys(args, allowed);
      const project = optString(args, 'project');
      const r = await run(deps, ['recommend', ...flag('project', project)], ctx);
      if (r.code !== 0) return failure('Recommend', r);
      if (!/^No graded replay runs yet/.test(r.stdout)) return textResult(r.stdout);
      const c = await run(deps, ['compare', ...flag('project', project)], ctx);
      const tail = c.code === 0 ? `\nUntil then, from your logs only:\n${c.stdout}` : '';
      return textResult(
        'No recommendation yet: a recommendation needs controlled data (graded replays of your own tasks). ' +
          'Steps: `benchstick harvest` (pick tasks), benchstick_replay (preview cost, then run within a budget), `benchstick grade`.\n' +
          tail,
      );
    },
  };
}

interface EstimateJson {
  total: { runs: number; expected: number | null; high: number | null; unpricedSetups: string[] };
}

function replayTool(deps: ToolDeps): ToolHandler {
  const allowed = ['setups', 'budget_usd', 'tasks', 'runs', 'time_budget_min', 'confirm_token', 'job_id'];
  const now = deps.now ?? (() => new Date());
  return {
    definition: {
      name: 'benchstick_replay',
      title: 'Replay tasks with several setups (costs money)',
      description:
        'Mode B: re-run the user\'s approved tasks (`benchstick harvest`) with each setup in throwaway sandboxed clones, under a hard money cap. ' +
        'This CALLS MODEL PROVIDERS AND SPENDS MONEY. Two steps: (1) call WITHOUT confirm_token: returns the cost estimate per setup/company and a confirm_token; ' +
        'nothing runs. Show the estimate to the user and ask them. (2) Only after the user explicitly says yes, call again with the SAME arguments plus confirm_token: ' +
        'the batch starts in the background and a job_id comes back. (3) Call with only job_id to check progress. ' +
        `budget_usd is required and may not exceed the server limit ($${deps.maxBudgetUsd}). ` +
        'Setups: claude-code:<model>, codex:<model>, gemini-cli:<model>, agent:<provider>:<model>.',
      inputSchema: {
        type: 'object',
        properties: {
          setups: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Setups to compare, e.g. ["claude-code:claude-opus-5-5", "codex:gpt-6.2-sol"].' },
          budget_usd: { type: 'number', exclusiveMinimum: 0, maximum: deps.maxBudgetUsd, description: 'Hard money cap for the whole batch, in US dollars.' },
          tasks: { type: 'array', items: { type: 'string' }, description: 'Only these approved task ids (default: all approved).' },
          runs: { type: 'integer', minimum: 1, maximum: 10, description: 'Runs per setup per task (default 3).' },
          time_budget_min: { type: 'number', minimum: 1, maximum: 1440, description: 'Hard time cap for the batch in minutes (default 120).' },
          confirm_token: { type: 'string', description: 'From the preview. Pass only after the user approved that estimate.' },
          job_id: { type: 'string', description: 'Check a started batch (pass alone).' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Replay tasks (spends money)', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async call(args, ctx) {
      checkKeys(args, allowed);
      const jobId = optString(args, 'job_id', 200);
      if (jobId !== undefined) {
        if (Object.keys(args).some((k) => k !== 'job_id' && args[k] !== undefined)) throw new ToolInputError('Pass job_id alone to check a batch.');
        const s = jobStatus(deps.home, jobId, deps.isAlive);
        if (!s) throw new ToolInputError(`No replay job "${jobId}".`);
        const sum = s.summary as { batchId?: string; runs?: unknown[]; planned?: number; spentUsd?: number; stopped?: { message: string } | null } | null;
        const lines = [`Job ${jobId}: ${s.state}. Budget $${s.job.budgetUsd.toFixed(2)}. Started ${s.job.startedAt}.`];
        if (sum) {
          lines.push(`Batch ${sum.batchId}: ${sum.runs?.length ?? 0} of ${sum.planned ?? '?'} run(s) done, spent $${(sum.spentUsd ?? 0).toFixed(2)}.`);
          if (sum.stopped) lines.push(`Stopped early: ${sum.stopped.message}`);
          lines.push('Next: `benchstick grade` to grade the batch, then benchstick_recommend.');
        }
        if (s.logTail.length) lines.push('', 'Latest log lines:', ...s.logTail.map((l) => `  ${l}`));
        return textResult(lines.join('\n') + '\n', { state: s.state, job: s.job as unknown as Record<string, unknown>, summary: (sum ?? null) as unknown as Record<string, unknown> });
      }

      const setups = optList(args, 'setups');
      if (!setups) throw new ToolInputError('setups is required (one or more), e.g. ["claude-code:claude-opus-5-5", "codex:gpt-6.2-sol"].');
      const budget = optNumber(args, 'budget_usd', { min: 0 });
      if (budget === undefined || budget <= 0) throw new ToolInputError('budget_usd is required: a hard money cap for the whole batch (e.g. 5).');
      if (budget > deps.maxBudgetUsd) {
        throw new ToolInputError(`budget_usd $${budget} is above this server's limit of $${deps.maxBudgetUsd}. Lower it, or the user can restart the server with --max-budget, or run \`benchstick run\` in a terminal.`);
      }
      const tasks = optList(args, 'tasks');
      const runs = optNumber(args, 'runs', { min: 1, integer: true });
      if (runs !== undefined && runs > 10) throw new ToolInputError('runs must be 10 or fewer.');
      const timeBudget = optNumber(args, 'time_budget_min', { min: 1 });
      if (timeBudget !== undefined && timeBudget > 1440) throw new ToolInputError('time_budget_min must be 1440 (24 h) or less.');
      const token = optString(args, 'confirm_token', 500);
      const bound = { setups, budget_usd: budget, tasks, runs, time_budget_min: timeBudget };
      const cliArgs = [
        ...flag('setups', setups.join(',')),
        ...flag('budget', budget),
        ...flag('tasks', tasks?.join(',')),
        ...flag('runs', runs),
        ...flag('time-budget', timeBudget),
      ];

      if (token === undefined) {
        const r = await run(deps, ['run', '--dry-run', ...cliArgs], ctx);
        if (r.code !== 0) return failure('Estimate', r);
        const j = await run(deps, ['run', '--dry-run', '--json', ...cliArgs], ctx);
        const est = j.code === 0 ? parseJson<EstimateJson>(j, 'estimate') : null;
        const t = deps.tokens.issue('benchstick_replay', bound);
        return textResult(
          `${r.stdout}\nNOTHING HAS RUN. This would call model providers and spend up to $${budget.toFixed(2)}.\n` +
            'Show this estimate to the user. Only if they explicitly approve, call benchstick_replay again with the same arguments and ' +
            `confirm_token "${t}" (valid 15 minutes).\n`,
          { confirm_token: t, budget_usd: budget, estimate: (est?.total ?? null) as unknown as Record<string, unknown> },
        );
      }

      deps.tokens.verify('benchstick_replay', bound, token);
      const busy = runningJobs(deps.home, deps.isAlive);
      if (busy.length) throw new ToolInputError(`A replay batch is already running (job ${busy[0]!.id}). Wait for it, or check it with job_id.`);
      const refusal = await askHuman(ctx, `Benchstick wants to replay tasks with ${setups.join(', ')}. This calls those model providers and spends up to $${budget.toFixed(2)}. Start it?`);
      if (refusal) return textResult(refusal, undefined, true);

      const started = now();
      const id = newJobId(started);
      const files = createJobDir(deps.home, id);
      const fullArgs = ['run', '--json', ...cliArgs, ...deps.dbArgs];
      const child = deps.startJob(fullArgs, { stdout: files.stdout, stderr: files.stderr });
      const job: JobRecord = { id, kind: 'replay', startedAt: started.toISOString(), pid: child.pid, args: fullArgs, budgetUsd: budget };
      saveJob(deps.home, job);
      child.onExit((code) => {
        try {
          saveJob(deps.home, { ...job, exitCode: code, endedAt: new Date().toISOString() });
        } catch {
          // status falls back to "process gone" if this can't be written
        }
      });
      return textResult(
        `Started replay job ${id} in the background (hard cap $${budget.toFixed(2)}). Check progress with benchstick_replay {"job_id": "${id}"}. ` +
          `Logs: ${files.stderr}\n`,
        { job_id: id },
      );
    },
  };
}

interface PlanJson {
  planHash: string;
  basis: string[];
  skipped: string[];
  changes: Array<{ path: string; tool: string; setup: string; model: string; diff: string; unverified: boolean }>;
}

function applyTool(deps: ToolDeps): ToolHandler {
  const allowed = ['project', 'task_type', 'prefer', 'allow_model_level', 'confirm_token'];
  return {
    definition: {
      name: 'benchstick_apply',
      title: 'Apply recommended models to project settings (writes files)',
      description:
        'Write the recommended model into each project\'s settings for the coding tools the user uses there (Claude Code .claude/settings.local.json; ' +
        'Gemini CLI and Codex locations are unverified and flagged). Two steps: (1) call WITHOUT confirm_token: returns the exact diff and a confirm_token; nothing is written. ' +
        'Show the diff to the user. (2) Only after they explicitly approve, call again with the same arguments plus confirm_token. Originals are backed up; ' +
        'if anything changed since the preview, nothing is written. Undo in a terminal: `benchstick apply --undo <backup id>`.' +
        OFFLINE,
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project folder name or full path (default: all projects with a recommendation).' },
          task_type: { type: 'string', description: 'Decide from this task type instead of "all types".' },
          prefer: { type: 'string', enum: ['value', 'quality'], description: 'value (default): the cheaper as-good setup when there is one; quality: only a clearly best setup.' },
          allow_model_level: { type: 'boolean', description: 'Also use neutral-arena (model-level) results when there are no real-tool results.' },
          confirm_token: { type: 'string', description: 'From the preview. Pass only after the user approved that diff.' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Apply model settings (writes files)', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async call(args, ctx) {
      checkKeys(args, allowed);
      const project = optString(args, 'project');
      const taskType = optString(args, 'task_type');
      const prefer = oneOf(args, 'prefer', ['value', 'quality'] as const);
      const allowModel = optBool(args, 'allow_model_level');
      const token = optString(args, 'confirm_token', 500);
      const bound = { project, task_type: taskType, prefer, allow_model_level: allowModel };
      const cliArgs = [...flag('project', project), ...flag('type', taskType), ...flag('prefer', prefer), ...(allowModel ? ['--allow-model-level'] : [])];

      if (token === undefined) {
        const r = await run(deps, ['apply', '--json', ...cliArgs], ctx);
        if (r.code !== 0) return failure('Apply preview', r);
        if (!r.stdout.trim().startsWith('{')) return textResult(r.stdout);
        const plan = parseJson<PlanJson>(r, 'apply preview');
        const lines = [...plan.basis, ...plan.skipped.map((s) => `skip: ${s}`)];
        if (plan.changes.length === 0) return textResult(`${lines.join('\n')}\nNothing to write.\n`, { planHash: plan.planHash, changes: [] });
        for (const c of plan.changes) {
          lines.push('', c.diff);
          if (c.unverified) lines.push(`  (the ${c.tool} settings location/key is unverified against the tool's current docs)`);
        }
        const t = deps.tokens.issue('benchstick_apply', bound, plan.planHash);
        lines.push(
          '',
          `NOTHING HAS BEEN WRITTEN. Show this diff to the user. Only if they explicitly approve, call benchstick_apply again with the same arguments and confirm_token "${t}" (valid 15 minutes).`,
        );
        return textResult(lines.join('\n') + '\n', { confirm_token: t, planHash: plan.planHash, files: plan.changes.map((c) => c.path) });
      }

      const planHash = deps.tokens.verify('benchstick_apply', bound, token);
      const refusal = await askHuman(ctx, 'Benchstick wants to write the model settings shown in the diff it just previewed (originals are backed up). Write them?');
      if (refusal) return textResult(refusal, undefined, true);
      const r = await run(deps, ['apply', '--json', '--yes', `--expect-plan=${planHash}`, ...cliArgs], ctx);
      if (r.code === 3) return textResult('The plan changed since the preview (new grades or an edited settings file); nothing was written. Preview again.', undefined, true);
      if (r.code !== 0) return failure('Apply', r);
      const done = parseJson<{ written: number; backupId: string | null; files?: string[] }>(r, 'apply');
      return textResult(
        done.written === 0
          ? 'Nothing to write.\n'
          : `Wrote ${done.written} file(s): ${(done.files ?? []).join(', ')}. Backup ${done.backupId}; undo in a terminal with: benchstick apply --undo ${done.backupId}\n`,
        done as unknown as Record<string, unknown>,
      );
    },
  };
}

export function benchstickTools(deps: ToolDeps): ToolHandler[] {
  return [scanTool(deps), compareTool(deps), recommendTool(deps), replayTool(deps), applyTool(deps)];
}

export const SERVER_INSTRUCTIONS =
  'Benchstick benchmarks the user\'s own AI coding setups (tool + model) on their real tasks. ' +
  'benchstick_scan, benchstick_compare and benchstick_recommend are free and offline: use them to answer "which AI should I use for this project?". ' +
  'benchstick_replay spends money and benchstick_apply writes settings files: both return a preview first; always show it and get the user\'s explicit yes ' +
  'before calling again with confirm_token. Report numbers with their intervals and labels (observational vs controlled); do not turn win rates into "% of quality".';
