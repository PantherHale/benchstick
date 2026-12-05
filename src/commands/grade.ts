/**
 * `benchstick grade`: grade a replay batch (P4) on six layers and run the
 * multi-company judge panel.
 * `benchstick grade show`: per-setup summary and judge agreement (offline).
 * `benchstick grade override PAIR --winner a|b|tie [--note TEXT]`: your
 *   decision on a judged pair; wins over the panel, and the note becomes a
 *   rubric item (offline).
 * `benchstick rubric [learn|show] [--project PATH]`: the taste rubric (offline).
 *
 * Network: only the judge calls, through the P2 provider adapters and the one
 * HTTP transport. `--offline` skips the judge panel entirely (the rest of
 * grading runs your project's commands, which the process-wide offline guard
 * would block, so the guard is NOT switched on; those commands run in the OS
 * sandbox with no network instead). `--local-judges` allows only judges on
 * this machine (Ollama, LM Studio, vLLM) and refuses non-loopback hosts.
 * `--dry-run`, `show`, `override` and `rubric` switch the offline guard on.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createAdapter } from '../adapters/providers/index.ts';
import { findProvider, loadModels, loadProviders, parseModelRef, benchstickDir } from '../adapters/providers/registry.ts';
import type { ProviderAdapter } from '../adapters/providers/types.ts';
import { createFetchTransport, type HttpTransport } from '../net/http.ts';
import { costForCall } from '../pricing/cost.ts';
import { loadPriceOverrides, mergePriceTables } from '../pricing/overrides.ts';
import { BUILTIN_PRICES, type PriceEntry } from '../pricing/prices.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { execFile, type Exec } from '../replay/exec.ts';
import { detectIsolation, planIsolation, type IsolationTools } from '../replay/isolation.ts';
import type { ReplayTask } from '../replay/types.ts';
import { learnRubric, type Rubric } from '../rubric/learn.ts';
import { correctionTexts, instructionTexts, loadRubric, rubricPath, saveRubric } from '../rubric/store.ts';
import { loadRulesFile, rulesForProject } from '../signals/instructions.ts';
import { Store } from '../store/db.ts';
import { GitRepo } from '../survival/git.ts';
import { applySettings, loadChecksFile } from '../grade/config.ts';
import { detectChecks } from '../grade/detect.ts';
import { GRADABLE, gradeBatch } from '../grade/grade.ts';
import { commitReader, futureTests, keptTests } from '../grade/history.ts';
import { judgeSpec } from '../grade/judge/company.ts';
import { estimatePanel, pairsForTask, type JudgeCall } from '../grade/judge/panel.ts';
import { JUDGE_MAX_OUTPUT_TOKENS } from '../grade/judge/panel.ts';
import { judgeStats, summarizeGrades, type LayerMean } from '../grade/summary.ts';
import type { JudgeSpec, Winner } from '../grade/types.ts';
import { findBrowser } from '../grade/visual/capture.ts';

export interface GradeIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  exec?: Exec;
  transport?: (opts: { localOnly: boolean }) => HttpTransport;
  isolation?: IsolationTools;
  home?: string;
  ydir?: string;
  now?: () => Date;
  sandboxBaseDir?: string;
  browser?: string | null;
  /** Tests: do not switch the process-wide offline guard on. */
  skipOfflineGuard?: boolean;
}

const USAGE = `benchstick grade [--batch ID] [options]            grade a replay batch (default: the latest)
benchstick grade show [--batch ID] [--json]           per-setup summary + judge agreement (offline)
benchstick grade override PAIR-ID --winner a|b|tie [--note TEXT] | --clear   your decision wins (offline)
benchstick rubric [learn|show] [--project PATH]       your taste rubric (offline)

Grading options:
  --judges P:M,P:M,...   judge models (or ~/.benchstick/judges.json {"judges": [...]}); pick several companies
  --judge-budget USD     hard cap for judge calls (default 2)
  --no-judges            skip the judge panel
  --local-judges         only judges running on this machine; non-loopback hosts refused
  --offline              no network at all: the judge panel is skipped
  --setup-command CMD    install dependencies in each grading clone (e.g. "npm ci"); has network
  --check-minutes N      time limit per check command (default 10)
  --no-visual            skip screenshots for UI tasks
  --future-days N        how far after the accepted commit to look for future tests (default 60)
  --allow-weak-sandbox   run checks even without bubblewrap / sandbox-exec (files NOT confined)
  --keep-sandboxes       keep the grading clones (debugging)
  --dry-run              show what would be graded and the judge cost estimate; runs nothing (offline)
  --db FILE  --checks-file FILE  --rules FILE  --prices FILE  --providers-file FILE  --json
`;

const defaultIo = (): GradeIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), env: process.env });

const pct = (m: LayerMean): string => (m.mean === null ? '—' : `${Math.round(m.mean * 100)}% (${m.n})`);

function latestBatch(store: Store): string | null {
  const runs = store.loadReplayRuns();
  return runs.length ? (runs[runs.length - 1]?.batchId ?? null) : null;
}

function loadJudgeRefs(flag: string | undefined, file: string): string[] {
  if (flag) return flag.split(',').map((s) => s.trim()).filter(Boolean);
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const list = Array.isArray(raw) ? raw : (raw as { judges?: unknown })?.judges;
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) throw new Error(`${file}: expected {"judges": ["provider:model", ...]}`);
  return list as string[];
}

function estimateFor(priceTable: readonly PriceEntry[]): (j: JudgeSpec, chars: number) => number | null {
  return (j, chars) => {
    if (j.local) return 0;
    return costForCall(j.model, { inputTokens: Math.ceil(chars / 3.5), outputTokens: JUDGE_MAX_OUTPUT_TOKENS, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0 }, priceTable);
  };
}

function rubricFor(store: Store, ydir: string, home: string, project: string | null, save: boolean, now: () => Date): Rubric | null {
  if (!project) return null;
  const path = rubricPath(join(ydir, 'rubrics'), project);
  const existing = loadRubric(path);
  const notes = [...store.loadJudgeOverrides().values()].map((o) => o.note).filter((n): n is string => !!n);
  const r = learnRubric({ project, instructions: instructionTexts(project, { home }), corrections: correctionTexts(store.loadTasks(), project), overrideNotes: notes, existing, now: now() });
  if (save) saveRubric(path, r);
  return r;
}

export async function runRubricCommand(argv: string[], io: GradeIo = defaultIo()): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { project: { type: 'string' }, db: { type: 'string' }, json: { type: 'boolean' } } });
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const ydir = io.ydir ?? benchstickDir();
  const sub = positionals[1] ?? 'show';
  if (sub !== 'show' && sub !== 'learn') throw new Error(`unknown rubric command "${sub}" (show | learn)`);
  const store = new Store(values.db ?? join(ydir, 'benchstick.db'));
  try {
    const projects = values.project ? [values.project] : [...new Set(store.loadReplayTasks().map((t) => t.task.projectPath).filter((p): p is string => !!p))];
    if (projects.length === 0) throw new Error('no project: pass --project PATH (or harvest tasks first)');
    const now = io.now ?? (() => new Date());
    const out: Rubric[] = [];
    for (const p of projects) {
      const path = rubricPath(join(ydir, 'rubrics'), p);
      const r = sub === 'learn' || !existsSync(path) ? rubricFor(store, ydir, io.home ?? homedir(), p, true, now) : loadRubric(path);
      if (r) out.push(r);
      if (!values.json && r) {
        io.out(`${p}  (${r.items.filter((i) => i.enabled).length} item(s), version ${r.version})\n  file: ${path}\n`);
        for (const it of r.items) io.out(`  ${it.enabled ? ' ' : 'x'} [${it.source}, w${+it.weight.toFixed(2)}] ${it.text}\n`);
        for (const n of r.notes) io.out(`  note: ${n}\n`);
      }
    }
    if (values.json) io.out(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function runGradeCommand(argv: string[], io: GradeIo = defaultIo()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      batch: { type: 'string' },
      judges: { type: 'string' },
      'judge-budget': { type: 'string' },
      'no-judges': { type: 'boolean' },
      'local-judges': { type: 'boolean' },
      offline: { type: 'boolean' },
      'setup-command': { type: 'string' },
      'check-minutes': { type: 'string' },
      'no-visual': { type: 'boolean' },
      'future-days': { type: 'string' },
      'allow-weak-sandbox': { type: 'boolean' },
      'keep-sandboxes': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      winner: { type: 'string' },
      note: { type: 'string' },
      clear: { type: 'boolean' },
      db: { type: 'string' },
      'checks-file': { type: 'string' },
      rules: { type: 'string' },
      prices: { type: 'string' },
      'providers-file': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const sub = positionals[1];
  const ydir = io.ydir ?? benchstickDir();
  const now = io.now ?? (() => new Date());
  if (sub === 'show' || sub === 'override' || values['dry-run']) {
    if (!io.skipOfflineGuard) enableOfflineGuard();
  } else if (sub !== undefined) throw new Error(`unknown grade command "${sub}"\n\n${USAGE}`);

  const store = new Store(values.db ?? join(ydir, 'benchstick.db'));
  try {
    if (sub === 'override') {
      const id = positionals[2];
      if (!id) throw new Error('usage: benchstick grade override PAIR-ID --winner a|b|tie [--note TEXT]  (pair ids: benchstick grade show)');
      const known = store.loadJudgePairs().find((p) => p.id === id);
      if (!known) throw new Error(`no judged pair ${id} (see \`benchstick grade show\`)`);
      if (values.clear) {
        io.out(store.deleteJudgeOverride(id) ? `Override removed; the panel's decision stands for ${id}.\n` : `No override on ${id}.\n`);
        return 0;
      }
      const w = values.winner;
      if (w !== 'a' && w !== 'b' && w !== 'tie') throw new Error('--winner must be a, b or tie');
      store.saveJudgeOverride({ pairId: id, winner: w as Winner, note: values.note?.trim() || null, at: now().toISOString() });
      const label = w === 'tie' ? 'a tie' : w === 'a' ? known.a.setup : known.b.setup;
      io.out(`Saved: ${label} wins ${id} (panel said ${known.panel ?? 'nothing'}).` + (values.note ? ' Your note becomes a rubric item on the next `benchstick rubric learn` / grade.' : '') + '\n');
      return 0;
    }

    const batchId = values.batch ?? latestBatch(store);
    if (!batchId) throw new Error('no replay runs yet: run `benchstick run` first');

    if (sub === 'show') {
      const grades = store.loadRunGrades(batchId);
      const pairs = store.loadJudgePairs(batchId);
      if (grades.length === 0) throw new Error(`batch ${batchId} has not been graded: run \`benchstick grade --batch ${batchId}\``);
      const rows = summarizeGrades(grades);
      const js = judgeStats(pairs);
      if (values.json) {
        io.out(`${JSON.stringify({ batchId, setups: rows, judges: js, pairs, grades }, null, 2)}\n`);
        return 0;
      }
      io.out(`Batch ${batchId}: ${grades.length} graded run(s).  Layers: share passed / matched / won, (runs measured)\n\n`);
      io.out('setup                                     exec        future      accept      judge       visual      rules  cost     time\n');
      for (const r of rows) {
        io.out(
          `${r.setup.padEnd(41).slice(0, 41)} ${pct(r.exec).padEnd(11)} ${pct(r.future).padEnd(11)} ${pct(r.acceptance).padEnd(11)} ${pct(r.judge).padEnd(11)} ${pct(r.visual).padEnd(11)} ${String(r.violations).padEnd(6)} ${r.medianCostUsd === null ? '—' : '$' + r.medianCostUsd.toFixed(3)}`.padEnd(150).trimEnd() +
            `  ${r.medianDurationMs === null ? '—' : Math.round(r.medianDurationMs / 1000) + 's'}\n`,
        );
      }
      io.out(
        `\nJudges: ${js.pairs} pair(s), ${js.decided} decided, ${js.overridden} overridden by you. ` +
          `Agreement (Krippendorff's alpha): ${js.alpha === null ? 'n/a' : js.alpha.toFixed(2)}${js.lowAgreement ? ' LOW: do not trust judge results alone' : ''}; ` +
          `order-swap consistency: ${js.swapConsistency === null ? 'n/a' : Math.round(js.swapConsistency * 100) + '%'}; ${js.flagged} pair(s) flagged.\n`,
      );
      for (const p of pairs) {
        io.out(`  ${p.id}  a=${p.a.setup} b=${p.b.setup}  panel=${p.panel ?? '—'}${p.override ? ` YOU=${p.override.winner}` : ''}${p.agreement !== null ? ` agree=${Math.round(p.agreement * 100)}%` : ''}${p.flags.length ? ` [${p.flags.join(', ')}]` : ''}\n`);
      }
      return 0;
    }

    // --- grade (or dry-run) ----------------------------------------------------
    const runs = store.loadReplayRuns(batchId);
    if (runs.length === 0) throw new Error(`no runs in batch ${batchId}`);
    const tasks = new Map<string, ReplayTask>(store.loadReplayTasks().map((s) => [s.task.id, s.task]));
    const providers = loadProviders(values['providers-file'] ?? join(ydir, 'providers.json'));
    const models = loadModels(join(ydir, 'models.json'));
    const priceTable = mergePriceTables(BUILTIN_PRICES, loadPriceOverrides(values.prices ?? join(ydir, 'prices.json')));
    const checksFile = loadChecksFile(values['checks-file'] ?? join(ydir, 'checks.json'));
    const budget = values['judge-budget'] === undefined ? 2 : Number(values['judge-budget']);
    if (!Number.isFinite(budget) || budget < 0) throw new Error('--judge-budget must be a number >= 0');
    const checkMinutes = values['check-minutes'] === undefined ? 10 : Number(values['check-minutes']);
    if (!Number.isFinite(checkMinutes) || checkMinutes <= 0) throw new Error('--check-minutes must be a number > 0');
    const futureDays = values['future-days'] === undefined ? undefined : Number(values['future-days']);
    if (futureDays !== undefined && (!Number.isFinite(futureDays) || futureDays < 0)) throw new Error('--future-days must be a number >= 0');

    const judgeOff = values['no-judges'] === true || values.offline === true;
    let judges: JudgeSpec[] = [];
    const judgeNotes: string[] = [];
    if (!judgeOff) {
      judges = loadJudgeRefs(values.judges, join(ydir, 'judges.json')).map((ref) => {
        const m = parseModelRef(ref);
        return judgeSpec(findProvider(providers, m.provider), m.model, models);
      });
      if (values['local-judges']) {
        const remote = judges.filter((j) => !j.local);
        if (remote.length) throw new Error(`--local-judges: ${remote.map((j) => j.ref).join(', ')} not on this machine`);
      }
      if (judges.length === 0) judgeNotes.push('no judges chosen (--judges provider:model,... or ~/.benchstick/judges.json): judge panel skipped');
      const companies = new Set(judges.map((j) => j.company));
      if (judges.length > 0 && companies.size < 3) judgeNotes.push(`judges come from ${companies.size} compan${companies.size === 1 ? 'y' : 'ies'}; with fewer than 3, pairs involving those companies may have no eligible judge`);
      for (const j of judges) if (j.companyGuessed) judgeNotes.push(`${j.ref}: company "${j.company}" was guessed from the model name`);
    } else judgeNotes.push(values.offline ? 'offline: judge panel skipped (no network)' : 'judge panel skipped (--no-judges)');
    const estimateUsd = estimateFor(priceTable);

    if (values['dry-run']) {
      const lines: string[] = [];
      let pairCount = 0;
      let promptChars = 0;
      const byTask = new Map<string, typeof runs>();
      for (const r of runs) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
      for (const [tid, rs] of byTask) {
        const t = tasks.get(tid);
        const gradable = rs.filter((r) => GRADABLE.has(r.status));
        const pairs = pairsForTask(gradable.map((r) => ({ run: r, patch: '' })));
        pairCount += pairs.length;
        promptChars += pairs.reduce((a, p) => a + (p.a.run.patch?.bytes ?? 0) + (p.b.run.patch?.bytes ?? 0) + (t?.request.length ?? 0) + 4000, 0);
        lines.push(`${tid}: ${rs.length} run(s), ${gradable.length} gradable, ${pairs.length} judge pair(s)`);
        if (!t?.repoRoot || !t.baseSha) {
          lines.push('    task record missing; cannot grade');
          continue;
        }
        try {
          const repo = GitRepo.open(t.repoRoot);
          if (!repo) throw new Error('not a git repository');
          try {
            const checks = applySettings(detectChecks(commitReader(repo, t.baseSha)), checksFile, t.repoRoot, values['setup-command']);
            lines.push(`    checks: ${checks.checks.map((c) => `${c.kind}=\`${c.command}\``).join(', ') || 'none found'}`);
            lines.push(`    setup: ${checks.setupCommand ?? 'none (dependencies will be missing unless your project needs none)'}; one test file: ${checks.testFileCommand ?? 'unknown'}`);
            if (t.acceptedSha) {
              const kept = keptTests({ repo, baseSha: t.baseSha, acceptedSha: t.acceptedSha, taskFiles: t.files, interveningCommits: t.interveningCommits, testFilePattern: checks.testFilePattern });
              const trunk = repo.trunkRef();
              const fut = trunk ? futureTests({ repo, trunkSha: trunk.sha, acceptedSha: t.acceptedSha, taskFiles: t.files, testFilePattern: checks.testFilePattern, ...(futureDays !== undefined && { windowDays: futureDays }) }) : null;
              lines.push(`    kept test files: ${kept.length}; future test files: ${fut?.files.length ?? 0}${fut?.note ? ` (${fut.note})` : ''}`);
            }
            if (t.taskType === 'ui') lines.push(`    visual: ${checks.visual ? `\`${checks.visual.start}\`` : 'no start command (add "visual" in checks.json)'}`);
          } finally {
            repo.close();
          }
        } catch (err) {
          lines.push(`    could not read the repository: ${(err as Error).message}`);
        }
      }
      const est = estimatePanel(pairCount, judges, pairCount ? promptChars / pairCount : 0, estimateUsd);
      io.out(`Batch ${batchId}\n${lines.join('\n')}\n`);
      io.out(`Judges: ${judges.map((j) => `${j.ref} (${j.company})`).join(', ') || 'none'}; up to ${est.calls} call(s), estimated ${est.usd === null ? 'unknown (a judge has no price)' : '$' + est.usd.toFixed(2)} (budget $${budget.toFixed(2)}; judges never judge their own company, so fewer calls are made).\n`);
      for (const n of judgeNotes) io.out(`note: ${n}\n`);
      return 0;
    }

    const isolation = io.isolation ?? detectIsolation(io.env);
    const allowWeak = values['allow-weak-sandbox'] === true;
    planIsolation(isolation, { writable: ['/'], hide: [], expose: [], network: 'none', cwd: '/' }, { allowWeak });
    const home = io.home ?? homedir();
    const userRules = loadRulesFile(values.rules ?? join(ydir, 'rules.json'));
    const agentRecords = new Map(store.loadAgentRuns().map((r) => [r.id, r.record]));
    const adapters = new Map<string, ProviderAdapter>();
    const adapterFor = (providerId: string): ProviderAdapter => {
      let a = adapters.get(providerId);
      if (!a) {
        const cfg = findProvider(providers, providerId);
        const localOnly = values['local-judges'] === true || cfg.local;
        a = createAdapter(cfg, { transport: io.transport ? io.transport({ localOnly }) : createFetchTransport({ localOnly }), env: io.env });
        adapters.set(providerId, a);
      }
      return a;
    };
    const call: JudgeCall = async (j, req) => {
      const res = await adapterFor(j.provider).chat({
        model: j.model,
        system: req.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: req.user }] }],
        tools: [],
        maxOutputTokens: req.maxOutputTokens,
        effort: 'medium',
      });
      const text = res.message.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
      return { text, costUsd: j.local ? 0 : (costForCall(j.model, res.usage, priceTable) ?? res.providerCostUsd) };
    };
    for (const n of judgeNotes) io.err(`note: ${n}\n`);
    const browser = io.browser !== undefined ? io.browser : findBrowser(io.env);
    const summary = await gradeBatch({
      batchId,
      runs,
      tasks,
      checksFile,
      ...(values['setup-command'] !== undefined && { setupCommand: values['setup-command'] }),
      workspace: { exec: io.exec ?? execFile, isolation, allowWeak, env: io.env, realHome: home, ...(io.sandboxBaseDir && { sandboxBaseDir: io.sandboxBaseDir }), keepSandbox: values['keep-sandboxes'] === true },
      checkTimeoutMs: checkMinutes * 60_000,
      setupTimeoutMs: 30 * 60_000,
      ruleConfigFor: (p) => rulesForProject(p, userRules, { home }),
      agentRecordFor: (id) => agentRecords.get(id) ?? null,
      readPatch: (p) => {
        try {
          return readFileSync(p, 'utf8');
        } catch {
          return null;
        }
      },
      openRepo: (root) => {
        try {
          return GitRepo.open(root);
        } catch {
          return null;
        }
      },
      ...(futureDays !== undefined && { futureWindowDays: futureDays }),
      visual: { enabled: values['no-visual'] !== true, browser, outDir: join(ydir, 'grades') },
      judge:
        judges.length > 0
          ? {
              panel: { judges, call, estimateUsd, budgetUsd: budget, overrides: store.loadJudgeOverrides() },
              rubricFor: (p) => rubricFor(store, ydir, home, p, true, now),
            }
          : null,
      log: (l) => io.err(`${l}\n`),
      now,
      saveGrade: (g) => store.saveRunGrade(g),
      savePair: (p) => store.saveJudgePair(p),
    });
    if (values.json) io.out(`${JSON.stringify(summary, null, 2)}\n`);
    else {
      const rows = summarizeGrades(summary.graded);
      io.out(`Graded ${summary.graded.length} run(s) of ${summary.tasks} task(s) in batch ${batchId}.\n`);
      for (const r of rows) io.out(`  ${r.setup}: exec ${pct(r.exec)}, future ${pct(r.future)}, accept ${pct(r.acceptance)}, judge ${pct(r.judge)}, visual ${pct(r.visual)}, ${r.violations} rule violation(s)\n`);
      if (summary.pairs.length) {
        const js = judgeStats(summary.pairs);
        io.out(`Judges: ${summary.judgeCalls} call(s), $${summary.judgeSpentUsd.toFixed(2)} of $${budget.toFixed(2)}; agreement alpha ${js.alpha === null ? 'n/a' : js.alpha.toFixed(2)}${js.lowAgreement ? ' (LOW)' : ''}.\n`);
      }
      for (const n of summary.notes) io.out(`note: ${n}\n`);
      if (summary.stopped) io.out(`STOPPED: ${summary.stopped}\n`);
      io.out('Details: benchstick grade show\n');
    }
    return summary.stopped ? 4 : 0;
  } finally {
    store.close();
  }
}
