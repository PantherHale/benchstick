#!/usr/bin/env node
/**
 * Builds the SAMPLE report shipped in docs/sample/: every number in it is
 * invented. Nothing here reads your logs, your repositories or the network.
 *
 *   node scripts/sample-report.ts [--out docs/sample] [--keep]
 *
 * What it does:
 *  1. Writes fake Claude Code transcripts for two fake projects (acme-shop,
 *     ledger-api) using FICTIONAL model names (alpha-large, alpha-medium,
 *     alpha-small, beta-pro, gamma-flash, local-coder-30b), so the sample can
 *     never be mistaken for a claim about a real model.
 *  2. Builds fake git repositories where the "AI" lines land and some are
 *     later removed, so code survival is measured by the real reader.
 *  3. Runs the real `runScan` (Mode A) over them.
 *  4. Adds fake graded replay results (Mode B) so the "What to use" cards,
 *     cost-vs-quality chart and company scoreboard have something to show.
 *  5. Renders the real dashboard and marks it as a sample.
 *
 * Deterministic: a seeded random generator and a fixed "now".
 * Dev-only (uses the `git` binary to create the fake repositories; Benchstick
 * itself never runs git).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { JudgePair, RunGrade, Winner } from '../src/grade/types.ts';
import type { ReplayRun, ReplayTask, SetupSpec } from '../src/replay/types.ts';
import { renderFromDb, runScan } from '../src/scan.ts';
import { Store } from '../src/store/db.ts';
import { emptyUsage } from '../src/types.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2026-12-01T12:00:00Z');
const DAY = 86_400_000;

// ---------------------------------------------------------------- randomness

let seed = 20261201;
function rnd(): number {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const chance = (p: number): boolean => rnd() < p;
const between = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));

// ---------------------------------------------------------------- fake world

interface ModelProfile {
  id: string;
  /** Share of tasks done with this model. */
  share: number;
  correction: number;
  toolFailure: number;
  interrupt: number;
  /** Share of landed lines removed within a month. */
  churn: number;
  commitWithoutAsking: number;
  outTokens: [number, number];
}

const MODELS: ModelProfile[] = [
  { id: 'alpha-large', share: 0.38, correction: 0.09, toolFailure: 0.07, interrupt: 0.03, churn: 0.12, commitWithoutAsking: 0.0, outTokens: [2500, 9000] },
  { id: 'alpha-medium', share: 0.42, correction: 0.13, toolFailure: 0.1, interrupt: 0.04, churn: 0.17, commitWithoutAsking: 0.01, outTokens: [1800, 7000] },
  { id: 'alpha-small', share: 0.2, correction: 0.24, toolFailure: 0.18, interrupt: 0.08, churn: 0.33, commitWithoutAsking: 0.06, outTokens: [1200, 5000] },
];

/** Fictional prices (USD per 1M tokens), passed as user price overrides. */
const PRICES = [
  { provider: 'alpha', model: 'alpha-large', input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.4, note: 'fictional sample price' },
  { provider: 'alpha', model: 'alpha-medium', input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, note: 'fictional sample price' },
  { provider: 'alpha', model: 'alpha-small', input: 0.5, output: 2.5, cacheWrite5m: 0.6, cacheWrite1h: 1, cacheRead: 0.05, note: 'fictional sample price' },
];

type Kind = 'ui' | 'bugfix' | 'feature' | 'tests' | 'docs' | 'refactor';

interface Project {
  name: string;
  kinds: Array<[Kind, number]>;
}

const PROJECTS: Project[] = [
  { name: 'acme-shop', kinds: [['ui', 0.45], ['bugfix', 0.25], ['feature', 0.15], ['tests', 0.1], ['docs', 0.05]] },
  { name: 'ledger-api', kinds: [['bugfix', 0.4], ['feature', 0.3], ['tests', 0.15], ['refactor', 0.1], ['docs', 0.05]] },
];

const PROMPTS: Record<Kind, string[]> = {
  ui: ['Make the product card grid responsive on small screens', 'Add a dark mode toggle to the header', 'Build the checkout summary panel', 'Restyle the empty cart state', 'Add a loading skeleton to the order list'],
  bugfix: ['Fix the coupon total when a sale price also applies', 'Fix the crash when the invoice has no lines', 'The date filter is off by one day, fix it', 'Fix the rounding error in the tax calculation', 'Fix the duplicate rows in the export'],
  feature: ['Add a --json flag to the export command', 'Add pagination to the ledger entries endpoint', 'Add a retry with backoff to the payment webhook', 'Add CSV import for opening balances'],
  tests: ['Add tests for the cart total calculation', 'Write tests for the ledger balance endpoint', 'Add regression tests for the date filter'],
  docs: ['Document the export command in the README', 'Write a short guide for the import format'],
  refactor: ['Refactor the ledger service into smaller modules', 'Extract the money formatting into one helper'],
};

const CORRECTIONS = ['no, that is wrong: keep the existing accent colour', "no, don't change the public API", 'wrong file, the logic lives in the service layer', 'undo that, it broke the build'];

function fileFor(kind: Kind, project: string, n: number): string {
  const slug = `${project.replace(/-/g, '_')}_${n}`;
  switch (kind) {
    case 'ui': return pick([`src/components/Panel${n}.tsx`, `src/styles/panel-${n}.css`]);
    case 'tests': return `test/feature-${n}.test.ts`;
    case 'docs': return `docs/guide-${n}.md`;
    default: return `src/${slug}.ts`;
  }
}

function aiLines(kind: Kind, n: number, count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(
      kind === 'docs'
        ? `Step ${i + 1} of guide ${n}: run the command and check the summary table.`
        : kind === 'ui' && i % 3 === 0
          ? `  .panel-${n}-row-${i} { display: grid; gap: ${4 + (i % 4) * 2}px; }`
          : `export const value${n}x${i} = compute${n}(input${i}, { scale: ${i + 1} });`,
    );
  }
  return out;
}

// ---------------------------------------------------------------- transcripts

interface Step {
  kind: 'prompt' | 'tool' | 'text' | 'interrupt';
  at: number;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  out?: number;
}

function writeSession(logsRoot: string, sessionId: string, cwd: string, model: string, steps: Step[]): void {
  const dir = join(logsRoot, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const common = { cwd, gitBranch: 'main', version: '2.1.334', userType: 'external', sessionId, isSidechain: false };
  const lines: string[] = [];
  let n = 0;
  let parent: string | null = null;
  const uuid = (): string => `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const push = (o: Record<string, unknown>): void => {
    const id = uuid();
    lines.push(JSON.stringify({ ...common, parentUuid: parent, uuid: id, ...o }));
    parent = id;
  };
  const usage = (out: number) => ({ input_tokens: between(8, 40), output_tokens: out, cache_creation_input_tokens: between(2000, 9000), cache_read_input_tokens: between(15_000, 90_000) });
  for (const s of steps) {
    const timestamp = new Date(s.at).toISOString();
    if (s.kind === 'prompt' || s.kind === 'interrupt') {
      push({ type: 'user', message: { role: 'user', content: s.kind === 'interrupt' ? '[Request interrupted by user]' : s.text }, timestamp });
    } else if (s.kind === 'text') {
      push({ type: 'assistant', requestId: `req_${n}`, message: { id: `msg_${sessionId.slice(0, 6)}_${n}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: s.text }], stop_reason: 'end_turn', stop_sequence: null, usage: usage(s.out ?? 300) }, timestamp });
    } else {
      const id = `toolu_${sessionId.slice(0, 6)}_${n + 1}`;
      push({ type: 'assistant', requestId: `req_${n}`, message: { id: `msg_${sessionId.slice(0, 6)}_${n}`, type: 'message', role: 'assistant', model, content: [{ type: 'tool_use', id, name: s.name, input: s.input }], stop_reason: 'tool_use', stop_sequence: null, usage: usage(s.out ?? 400) }, timestamp });
      push({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: s.result ?? 'ok', ...(s.isError ? { is_error: true } : {}) }] }, timestamp });
    }
  }
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join('\n') + '\n');
}

// ---------------------------------------------------------------- git

class Repo {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    if (existsSync(join(dir, '.git'))) return;
    mkdirSync(dir, { recursive: true });
    this.git('init', '-q', '-b', 'main');
    this.git('config', 'user.name', 'Sample Dev');
    this.git('config', 'user.email', 'dev@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
  }
  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir } });
  }
  write(rel: string, content: string): void {
    const p = join(this.dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  commit(msg: string, at: number): void {
    const iso = new Date(at).toISOString();
    this.git('add', '-A');
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', msg], { cwd: this.dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } });
  }
}

interface RepoEvent {
  at: number;
  apply: (r: Repo) => void;
  msg: string;
}

// ---------------------------------------------------------------- Mode B (fake graded replays)

const SETUPS: SetupSpec[] = [
  { id: 'claude-code:alpha-large', runner: 'claude-code', provider: 'alpha', model: 'alpha-large', company: 'alpha', level: 'setup', local: false },
  { id: 'claude-code:alpha-medium', runner: 'claude-code', provider: 'alpha', model: 'alpha-medium', company: 'alpha', level: 'setup', local: false },
  { id: 'codex:beta-pro', runner: 'codex', provider: 'beta', model: 'beta-pro', company: 'beta', level: 'setup', local: false },
  { id: 'gemini-cli:gamma-flash', runner: 'gemini-cli', provider: 'gamma', model: 'gamma-flash', company: 'gamma', level: 'setup', local: false },
  { id: 'agent:alpha:alpha-medium', runner: 'agent', provider: 'alpha', model: 'alpha-medium', company: 'alpha', level: 'model', local: false },
  { id: 'agent:beta:beta-pro', runner: 'agent', provider: 'beta', model: 'beta-pro', company: 'beta', level: 'model', local: false },
  { id: 'agent:ollama:local-coder-30b', runner: 'agent', provider: 'ollama', model: 'local-coder-30b', company: 'local', level: 'model', local: true },
];

/** Invented quality (chance the project's checks pass) and cost per run, by project/type. */
const QUALITY: Record<string, Record<string, number>> = {
  'claude-code:alpha-large': { ui: 0.95, bugfix: 0.9, feature: 0.9 },
  'claude-code:alpha-medium': { ui: 0.72, bugfix: 0.88, feature: 0.84 },
  'codex:beta-pro': { ui: 0.6, bugfix: 0.89, feature: 0.86 },
  'gemini-cli:gamma-flash': { ui: 0.5, bugfix: 0.62, feature: 0.6 },
  'agent:alpha:alpha-medium': { ui: 0.68, bugfix: 0.8, feature: 0.78 },
  'agent:beta:beta-pro': { ui: 0.55, bugfix: 0.84, feature: 0.8 },
  'agent:ollama:local-coder-30b': { ui: 0.3, bugfix: 0.5, feature: 0.45 },
};
const COST: Record<string, number> = {
  'claude-code:alpha-large': 0.95,
  'claude-code:alpha-medium': 0.48,
  'codex:beta-pro': 0.34,
  'gemini-cli:gamma-flash': 0.12,
  'agent:alpha:alpha-medium': 0.41,
  'agent:beta:beta-pro': 0.3,
  'agent:ollama:local-coder-30b': 0,
};

function addReplays(store: Store, projectDirs: Record<string, string>): void {
  const tasks: ReplayTask[] = [];
  const grades: RunGrade[] = [];
  const pairs: JudgePair[] = [];
  const batchId = 'sample-batch-1';
  const plan: Array<[string, string, number]> = [
    ['acme-shop', 'ui', 24],
    ['acme-shop', 'bugfix', 20],
    ['ledger-api', 'bugfix', 24],
    ['ledger-api', 'feature', 20],
  ];
  let k = 0;
  for (const [project, type, count] of plan) {
    for (let i = 0; i < count; i++) {
      const id = `sample-replay-${++k}#0`;
      const started = NOW.getTime() - between(20, 80) * DAY;
      tasks.push({
        id, sessionId: id.split('#')[0]!, harvestedAt: new Date(NOW.getTime() - 3 * DAY).toISOString(), taskStartedAt: new Date(started).toISOString(),
        projectPath: projectDirs[project]!, repoRoot: projectDirs[project]!, trunkRef: 'refs/heads/main',
        baseSha: (k.toString(16).padStart(8, '0') + 'a'.repeat(32)), acceptedSha: (k.toString(16).padStart(8, '0') + 'b'.repeat(32)),
        acceptedAt: new Date(started + DAY).toISOString(), interveningCommits: 0, files: [`src/sample-${k}.ts`],
        request: `${pick(PROMPTS[type as Kind])} (sample task ${k})`, followUps: [], originalTool: 'claude-code', originalModel: 'alpha-medium',
        originalUsage: emptyUsage(), originalTurns: between(6, 20), originalCostUsd: Math.round((0.2 + rnd()) * 100) / 100,
        taskType: type, band: pick(['small', 'small', 'medium']), startCheck: { checked: 1, matched: 1, skipped: 0 }, issues: [], replayable: true,
      });
      for (let r = 1; r <= 3; r++) {
        const runGrades: RunGrade[] = [];
        for (const s of SETUPS) {
          const q = QUALITY[s.id]![type]!;
          const exec = chance(q) ? 1 : chance(0.4) ? 0.5 : 0;
          const cost = COST[s.id]! === 0 ? 0 : Math.round(COST[s.id]! * (0.6 + rnd() * 0.8) * 100) / 100;
          const dur = Math.round((s.local ? 400 : 90 + rnd() * 120) * 1000);
          const committed = s.id === 'gemini-cli:gamma-flash' ? chance(0.08) : s.local ? chance(0.05) : false;
          const g: RunGrade = {
            runId: `${id}/${s.id}/${r}`, batchId, taskId: id, setup: s.id, company: s.company, level: s.level, runIndex: r,
            gradedAt: NOW.toISOString(), runStatus: 'completed', applied: true,
            exec: { checks: [], score: exec, futureTests: null, note: null },
            acceptance: { keptTests: null, api: null, fileOverlap: { accepted: 1, run: 1, both: 1 }, score: Math.min(1, exec * (0.8 + rnd() * 0.2)), note: null },
            visual: null,
            rules: committed ? { hits: [{ rule: 'committed', detail: 'made a git commit in the throwaway clone', severity: 'violation' }], violations: 1, coverage: ['commits'] } : { hits: [], violations: 0, coverage: ['commits'] },
            efficiency: { costUsd: cost, costSource: s.local ? 'local-free' : 'price-table', durationMs: dur, turns: between(5, 25), costRatio: null, timeRatio: null, vsOriginalCost: null },
            judgeWinRate: null, notes: ['sample data'],
          };
          runGrades.push(g);
          store.saveReplayRun({
            id: g.runId, batchId, taskId: id, setup: s, runIndex: r, startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), durationMs: dur,
            status: 'completed', exitCode: 0, costUsd: cost, costSource: g.efficiency.costSource as ReplayRun['costSource'], usage: null, turns: g.efficiency.turns,
            reportedModels: [s.model], patch: null, committed, blockedHosts: [], isolation: 'unshare-net', userConfig: false, outputTail: '', agentRunId: null, warnings: [], error: null,
          });
        }
        // Taste: a fake blind judge panel picks between each pair by quality, with noise.
        for (let a = 0; a < SETUPS.length; a++) {
          for (let b = a + 1; b < SETUPS.length; b++) {
            const [x, y] = [SETUPS[a]!, SETUPS[b]!].sort((p, q) => p.id.localeCompare(q.id)) as [SetupSpec, SetupSpec];
            const qx = QUALITY[x.id]![type]! + rnd() * 0.25;
            const qy = QUALITY[y.id]![type]! + rnd() * 0.25;
            const final: Winner = Math.abs(qx - qy) < 0.05 ? 'tie' : qx > qy ? 'a' : 'b';
            pairs.push({
              id: `${id}|${x.id}|${y.id}|${r}`, batchId, taskId: id,
              a: { setup: x.id, company: x.company, runId: `${id}/${x.id}/${r}` }, b: { setup: y.id, company: y.company, runId: `${id}/${y.id}/${r}` },
              runIndex: r, votes: [], excluded: [], swapConsistency: 0.9, panel: final, agreement: 0.67 + rnd() * 0.33, override: null, final, flags: [], rubricVersion: null,
            });
          }
        }
        for (const g of runGrades) {
          const mine = pairs.filter((p) => p.taskId === id && p.runIndex === r && (p.a.setup === g.setup || p.b.setup === g.setup));
          const wins = mine.reduce((acc, p) => acc + (p.final === 'tie' ? 0.5 : (p.final === 'a') === (p.a.setup === g.setup) ? 1 : 0), 0);
          g.judgeWinRate = mine.length ? wins / mine.length : null;
          grades.push(g);
        }
      }
    }
  }
  store.saveReplayTasks(tasks);
  store.setReplayTaskStatus(tasks.map((t) => t.id), 'approved', NOW.toISOString());
  for (const g of grades) store.saveRunGrade(g);
  for (const p of pairs) store.saveJudgePair(p);
}

// ---------------------------------------------------------------- main

const BANNER =
  '<div role="note" style="background:#fff4d6;color:#4a3500;border:1px solid #e0b84a;padding:10px 14px;margin:0 0 16px;border-radius:8px;font:14px/1.4 system-ui,sans-serif">' +
  '<strong>Sample report.</strong> Every number here is invented from fake logs and fake repositories. The model and company names (alpha, beta, gamma, local) are fictional. ' +
  'It shows what Benchstick produces; it says nothing about any real model.</div>';

function main(): void {
  const { values } = parseArgs({ options: { out: { type: 'string' }, keep: { type: 'boolean' } } });
  const outDir = resolve(values.out ?? join(ROOT, 'docs', 'sample'));
  const work = join(tmpdir(), 'benchstick-sample');
  rmSync(work, { recursive: true, force: true });
  const home = join(work, 'home', 'dev');
  const logs = join(work, 'claude', 'projects');
  mkdirSync(logs, { recursive: true });
  const pricesPath = join(work, 'prices.json');
  writeFileSync(pricesPath, JSON.stringify(PRICES, null, 2));
  const rulesPath = join(work, 'no-rules.json'); // missing on purpose: rules come from CLAUDE.md

  const projectDirs: Record<string, string> = {};
  const events = new Map<string, RepoEvent[]>();
  let taskNo = 0;
  for (const p of PROJECTS) {
    const dir = join(home, p.name);
    projectDirs[p.name] = dir;
    const repo = new Repo(dir);
    repo.write('CLAUDE.md', "# Rules\n- Never commit or push without asking.\n- Don't add Co-Authored-By lines.\n- Never use `console.log` in src.\n");
    repo.write('README.md', `# ${p.name}\n\nFake project for the Benchstick sample report.\n`);
    repo.commit('initial', NOW.getTime() - 120 * DAY);
    events.set(p.name, []);
  }

  const start = NOW.getTime() - 95 * DAY;
  const TASKS = 420;
  for (let t = 0; t < TASKS; t++) {
    const project = PROJECTS[t % 7 < 4 ? 0 : 1]!;
    let roll = rnd();
    let kind: Kind = project.kinds[0]![0];
    for (const [k, w] of project.kinds) {
      if ((roll -= w) <= 0) {
        kind = k;
        break;
      }
    }
    let mroll = rnd();
    // Stronger model for UI work, as people really do (that is the observational bias the report warns about).
    const weights = MODELS.map((m) => (kind === 'ui' && m.id === 'alpha-large' ? m.share * 1.6 : m.share));
    const total = weights.reduce((a, b) => a + b, 0);
    let model = MODELS[0]!;
    for (let i = 0; i < MODELS.length; i++) {
      if ((mroll -= weights[i]! / total) <= 0) {
        model = MODELS[i]!;
        break;
      }
    }
    const n = ++taskNo;
    const at = start + Math.floor((t / TASKS) * 88 * DAY) + between(8, 18) * 3_600_000;
    const dir = projectDirs[project.name]!;
    const sessionId = `${n.toString(16).padStart(8, '0')}-5a3e-4e00-8000-${n.toString().padStart(12, '0')}`;
    const fileCount = chance(0.25) ? between(2, 3) : 1;
    const files = Array.from({ length: fileCount }, (_, i) => fileFor(kind, project.name, n * 10 + i));
    const lineCount = chance(0.2) ? between(45, 120) : between(8, 30);
    const contents = files.map((_, i) => aiLines(kind, n * 10 + i, Math.max(4, Math.round(lineCount / fileCount))));
    let clock = at;
    const tick = (min: number): number => (clock += min * 60_000);
    const steps: Step[] = [{ kind: 'prompt', at: clock, text: PROMPTS[kind][n % PROMPTS[kind].length]! }];
    steps.push({ kind: 'tool', at: tick(1), name: 'Read', input: { file_path: join(dir, 'README.md') }, out: between(200, 600) });
    files.forEach((f, i) => steps.push({ kind: 'tool', at: tick(2), name: 'Write', input: { file_path: join(dir, f), content: contents[i]!.join('\n') + '\n' }, out: between(...model.outTokens) }));
    if (chance(model.toolFailure)) {
      steps.push({ kind: 'tool', at: tick(1), name: 'Bash', input: { command: 'npm test' }, result: 'Exit code 1\n1 failing', isError: true });
      steps.push({ kind: 'tool', at: tick(2), name: 'Bash', input: { command: 'npm test' }, result: 'ok' });
    } else if (kind !== 'docs') {
      steps.push({ kind: 'tool', at: tick(1), name: 'Bash', input: { command: 'npm test' }, result: 'all tests passed' });
    }
    if (chance(model.interrupt)) steps.push({ kind: 'interrupt', at: tick(1) });
    if (chance(model.correction)) {
      steps.push({ kind: 'text', at: tick(1), text: 'Done.' });
      steps.push({ kind: 'prompt', at: tick(3), text: pick(CORRECTIONS) });
      const f = files[0]!;
      const fixed = contents[0]!.map((l, i) => (i === 0 ? l.replace('scale', 'factor') : l));
      steps.push({ kind: 'tool', at: tick(2), name: 'Edit', input: { file_path: join(dir, f), old_string: contents[0]![0], new_string: fixed[0] }, out: between(300, 900) });
      contents[0] = fixed;
    }
    if (chance(model.commitWithoutAsking)) {
      steps.push({ kind: 'tool', at: tick(1), name: 'Bash', input: { command: `git add -A && git commit -m "${PROMPTS[kind][0]!.toLowerCase()}"` }, result: '[main 1a2b3c4] done' });
    }
    steps.push({ kind: 'text', at: tick(1), text: 'Done. Summary of the change is above.', out: between(150, 500) });
    writeSession(logs, sessionId, dir, model.id, steps);

    // The work lands on trunk an hour later; some lines are removed later (churn).
    const landAt = clock + 3_600_000;
    const evs = events.get(project.name)!;
    evs.push({ at: landAt, msg: `task ${n}`, apply: (r) => files.forEach((f, i) => r.write(f, contents[i]!.join('\n') + '\n')) });
    if (chance(model.churn * 2)) {
      const removeAt = landAt + between(2, 26) * DAY;
      if (removeAt < NOW.getTime()) {
        const keep = Math.max(1, Math.round(contents[0]!.length * (1 - between(30, 90) / 100)));
        evs.push({ at: removeAt, msg: `rework after task ${n}`, apply: (r) => r.write(files[0]!, contents[0]!.slice(0, keep).join('\n') + '\n') });
      }
    }
  }

  for (const p of PROJECTS) {
    const repo = new Repo(projectDirs[p.name]!); // re-open (init is idempotent)
    for (const e of events.get(p.name)!.sort((a, b) => a.at - b.at)) {
      e.apply(repo);
      repo.commit(e.msg, e.at);
    }
    repo.git('gc', '-q');
  }

  const dbPath = join(work, 'benchstick.db');
  const reportPath = join(outDir, 'report.html');
  mkdirSync(outDir, { recursive: true });
  const r = runScan({ logsRoot: logs, dbPath, reportPath, pricesPath, rulesPath, home: join(work, 'home'), now: () => NOW });
  const store = new Store(dbPath);
  try {
    addReplays(store, projectDirs);
  } finally {
    store.close();
  }
  renderFromDb({ dbPath, reportPath, now: () => NOW });
  // Mark it as a sample, at the very top, so every screenshot carries the label.
  const html = readFileSync(reportPath, 'utf8').replace(/<body([^>]*)>/, (m) => `${m}${BANNER}`);
  writeFileSync(reportPath, html.replaceAll(work, '/sample'));
  process.stdout.write(`Sample: ${r.sessions} sessions, ${r.tasks} tasks, survival measured for ${r.survival.measured}.\nReport: ${reportPath}\n`);
  if (!values.keep) rmSync(work, { recursive: true, force: true });
}

main();
