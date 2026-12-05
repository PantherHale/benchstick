#!/usr/bin/env node
/**
 * benchstick CLI (P0 scan + P1 truth signals + P2 multi-company + P3 replay).
 *
 *   benchstick scan   [--logs DIR] [--db FILE] [--out FILE] [--prices FILE] [--rules FILE] [--skip-survival]
 *   benchstick report [--db FILE] [--out FILE]
 *   benchstick providers | models list|add | prices        (offline, local files only)
 *   benchstick agent run --model provider:model ...         (talks to the model provider)
 *   benchstick harvest ...                                  (offline: database + .git)
 *   benchstick run|replay --setups ... --budget ...         (Mode B replay; --dry-run is offline)
 *   benchstick runners                                      (runs each tool's --help / --version)
 *   benchstick grade [show|override] ...                    (P4 grading; judges use the network)
 *   benchstick rubric [learn|show]                          (offline: your taste rubric)
 *   benchstick rank|recommend|pareto|scoreboard|apply       (P5 answers; offline)
 *   benchstick compare | hook ... | mcp | version            (P6 ways in)
 *   benchstick card validate|export|schema                  (P7 Task Card spec v1; offline)
 *   benchstick tools | team | impact | badge | leaderboard | watch   (P8 growth)
 *
 * scan/report/providers/models/prices are offline: the runtime offline guard
 * is switched on before any work starts, so any attempt to reach the network
 * crashes loudly. `--offline` is accepted for the plan's documented spelling;
 * it is always on for them. Code survival reads .git folders directly (no git
 * subprocess), so it runs under the same guard.
 *
 * `agent run` is the only command that uses the network (to the one provider
 * you name). With `--offline` the guard is switched on first, so it fails
 * before any request. Its code is loaded with a dynamic import() so that
 * nothing network-capable is even loaded for scan/report (checked by
 * test/no-network.test.ts).
 */
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from './privacy/offline.ts';
import { renderFromDb, runScan } from './scan.ts';
import { scanDigest } from './report/digest.ts';
import { Store } from './store/db.ts';
import { packageVersion } from './version.ts';
import { formatDuration } from './report/html.ts';
import { discoverLogs, LOG_ADAPTERS, parseToolList } from './adapters/logs/index.ts';
import type { ToolSource } from './types.ts';

/** --codex-logs DIR etc. -> ScanOptions.logRoots (only when at least one is given). */
function logRootsFrom(values: Record<string, unknown>): { logRoots?: Partial<Record<ToolSource, string>> } {
  const roots: Partial<Record<ToolSource, string>> = {};
  for (const a of LOG_ADAPTERS) {
    const v = values[`${a.id}-logs`];
    if (typeof v === 'string') roots[a.id] = v;
  }
  return Object.keys(roots).length > 0 ? { logRoots: roots } : {};
}

const USAGE = `benchstick — personal benchmark for AI coding (offline scan)

Usage:
  benchstick scan   [--logs DIR] [--db FILE] [--out FILE] [--prices FILE] [--rules FILE] [--skip-survival]
  benchstick report [--db FILE] [--out FILE]
  benchstick providers                         list model providers and whether their key is set
  benchstick models list [--provider ID]       list known + your added models
  benchstick models add <provider> <model-id> [--company NAME] [--note TEXT]
  benchstick prices [--json]                   price table with "last updated" per company
  benchstick agent run --model <provider:model> --workspace DIR (--task TEXT | --task-file FILE) [...]
                                              run the neutral agent (benchstick agent --help)
  benchstick harvest [--approve ID,...|--approve-all]  find replayable tasks, approve them (offline)
  benchstick run --setups SPEC,... --budget USD [--dry-run] [...]
                                              replay approved tasks (benchstick run --help)
  benchstick runners                           installed coding tools + flag check
  benchstick grade [--batch ID] [--judges P:M,...]  grade a replay batch (benchstick grade --help)
  benchstick grade show | override PAIR --winner a|b|tie   results, and your decision on a judged pair
  benchstick rubric [learn|show] [--project PATH]   your taste rubric (offline)
  benchstick rank [--project P] [--type T] [--level setup|model] [--layer L]   Bradley-Terry ranking (offline)
  benchstick recommend [--project P]           recommendation card per project (offline)
  benchstick pareto | scoreboard               cost vs quality front, company scoreboard (offline)
  benchstick apply [--yes] [--undo ID]         write per-project model settings after you confirm (offline)
  benchstick compare [--project P] [--type T] [--setups A,B]   your setups side by side (offline)
  benchstick hook enable|disable|status        optional Claude Code end-of-task recording (offline)
  benchstick mcp [--max-budget USD]            MCP server on stdio (benchstick mcp --help)
  benchstick card validate FILE... | export [--shareable] | schema   Task Card spec v1 (offline)
  benchstick tools                             coding tools whose logs scan can read, and how sure the format is
  benchstick team export | check | merge       share results in a team without code or prompts (offline)
  benchstick impact | badge <variant>          what skills/plugins/MCP/agents do for you; author badges (offline)
  benchstick suite import DIR --repo PATH      load a team's shared suite (private Task Cards) for replay / CI
  benchstick leaderboard preview | submit      opt-in community leaderboard client (submit needs --endpoint)
  benchstick watch models [--rerun]            new-model alerts (network, only when you run it)
  benchstick version

Options:
  --logs DIR     Claude Code projects folder (default ~/.claude/projects); alone, scans Claude Code only
  --tools LIST   tools whose logs to read, comma-separated (default: all; see benchstick tools)
  --<tool>-logs DIR  log folder for one tool, e.g. --codex-logs ~/.codex/sessions
  --db FILE      SQLite database (default ~/.benchstick/benchstick.db)
  --out FILE     HTML report (default ~/.benchstick/report.html)
  --prices FILE  price overrides JSON (default ~/.benchstick/prices.json)
  --rules FILE   your rules JSON (default ~/.benchstick/rules.json)
  --skip-survival  do not read git history this time (stored results are kept)
  --json         scan: print the result and a per-setup digest as JSON
  --offline      no-op: scan and report are always offline
  -h, --help     show this help
`;

export async function main(argv: string[]): Promise<number> {
  const first = argv.find((a) => !a.startsWith('-'));
  if (first === 'providers' || first === 'models' || first === 'prices') {
    enableOfflineGuard();
    const mod = await import('./commands/catalog.ts');
    return mod.runCatalogCommand(argv);
  }
  if (first === 'agent') {
    const mod = await import('./commands/agent.ts');
    return mod.runAgentCommand(argv);
  }
  if (first === 'harvest') {
    // Offline: reads the database and .git folders only.
    enableOfflineGuard();
    const mod = await import('./commands/harvest.ts');
    return mod.runHarvestCommand(argv);
  }
  if (first === 'run' || first === 'replay') {
    // --dry-run switches the offline guard on inside the command, before any work.
    const mod = await import('./commands/replay.ts');
    return mod.runReplayCommand(argv);
  }
  if (first === 'grade') {
    // show / override / --dry-run switch the offline guard on inside the command.
    const mod = await import('./commands/grade.ts');
    return mod.runGradeCommand(argv);
  }
  if (first === 'rubric') {
    const mod = await import('./commands/grade.ts');
    return mod.runRubricCommand(argv);
  }
  if (first === 'rank' || first === 'recommend' || first === 'pareto' || first === 'scoreboard' || first === 'apply') {
    // P5 answers: offline (the command switches the guard on before any work).
    const mod = await import('./commands/recommend.ts');
    return mod.runAnswerCommand(argv);
  }
  if (first === 'compare') {
    const mod = await import('./commands/compare.ts');
    return mod.runCompareCommand(argv);
  }
  if (first === 'tools') {
    enableOfflineGuard();
    for (const d of discoverLogs(LOG_ADAPTERS.map((x) => x.id))) {
      const a = d.adapter;
      process.stdout.write(
        `${a.label} (${a.id}): ${d.root === null ? 'no default folder, use --' + a.id + '-logs DIR' : `${d.files.length} log file(s) in ${d.root}`}\n` +
          `  format: ${a.formatConfidence} - ${a.formatNote}\n`,
      );
    }
    process.stdout.write('Not supported yet: OpenCode, Cursor, Cline/Roo, Windsurf, Copilot agent (their on-disk formats could not be checked).\n');
    return 0;
  }
  if (first === 'team') {
    const mod = await import('./commands/team.ts');
    return mod.runTeamCommand(argv);
  }
  if (first === 'impact' || first === 'badge') {
    const mod = await import('./commands/impact.ts');
    return mod.runImpactCommand(argv);
  }
  if (first === 'suite') {
    const mod = await import('./commands/suite.ts');
    return mod.runSuiteCommand(argv);
  }
  if (first === 'leaderboard') {
    const mod = await import('./commands/leaderboard.ts');
    return mod.runLeaderboardCommand(argv);
  }
  if (first === 'watch') {
    const mod = await import('./commands/watch.ts');
    return mod.runWatchCommand(argv);
  }
  if (first === 'card') {
    // Task Card v1: validate / export / schema. Offline (the command switches the guard on).
    const mod = await import('./commands/card.ts');
    return mod.runCardCommand(argv);
  }
  if (first === 'hook') {
    const mod = await import('./commands/hook.ts');
    return mod.runHookCommand(argv);
  }
  if (first === 'mcp') {
    // Runs every tool call in a child benchstick process (see src/mcp/server.ts).
    const mod = await import('./mcp/main.ts');
    return mod.runMcpCommand(argv);
  }
  if (first === 'version') {
    process.stdout.write(`benchstick ${packageVersion()}\n`);
    return 0;
  }
  if (first === 'runners') {
    const mod = await import('./commands/replay.ts');
    return mod.runRunnersCommand(argv);
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      logs: { type: 'string' },
      db: { type: 'string' },
      out: { type: 'string' },
      prices: { type: 'string' },
      rules: { type: 'string' },
      'skip-survival': { type: 'boolean' },
      offline: { type: 'boolean' },
      json: { type: 'boolean' },
      tools: { type: 'string' },
      ...Object.fromEntries(LOG_ADAPTERS.map((a) => [`${a.id}-logs`, { type: 'string' as const }])),
      help: { type: 'boolean', short: 'h' },
    },
  });
  const cmd = positionals[0];
  if (values.help || !cmd) {
    process.stdout.write(USAGE);
    return cmd || values.help ? 0 : 1;
  }

  enableOfflineGuard();

  if (cmd === 'scan') {
    const r = runScan({
      ...(values.logs !== undefined && { logsRoot: values.logs }),
      ...(values.db !== undefined && { dbPath: values.db }),
      ...(values.out !== undefined && { reportPath: values.out }),
      ...(values.prices !== undefined && { pricesPath: values.prices }),
      ...(values.rules !== undefined && { rulesPath: values.rules }),
      ...(values['skip-survival'] === true && { skipSurvival: true }),
      ...(typeof values.tools === 'string' && { tools: parseToolList(values.tools) }),
      ...logRootsFrom(values as Record<string, unknown>),
    });
    if (values.json) {
      const store = new Store(r.dbPath);
      try {
        process.stdout.write(JSON.stringify({ result: r, digest: scanDigest(store.loadTasks()) }, null, 2) + '\n');
      } finally {
        store.close();
      }
      return 0;
    }
    process.stdout.write(
      `Scanned ${r.scannedFiles} log file(s): ${r.sessions} session(s), ${r.tasks} task(s).\n` +
        (r.unpricedModels.length ? `Unpriced models: ${r.unpricedModels.join(', ')}\n` : '') +
        (r.automated.sessions > 0
          ? `Left out: ${r.automated.sessions} automated session(s) (hooks/scripts, no prompt typed by you), $${r.automated.usd.toFixed(2)} API-price equivalent.\n`
          : '') +
        (r.rebuilds && r.rebuilds.rebuilds > 0
          ? `Cache rebuilds: ${r.rebuilds.rebuilds}, $${r.rebuilds.extraUsd.toFixed(2)} more than reading the same tokens from cache.\n`
          : '') +
        (r.hooks && r.hooks.runs > 0
          ? `Hook overhead: waited ${formatDuration(r.hooks.waitMs)} on ${r.hooks.runs} hook run(s) in ${r.hooks.sessions} session(s).\n`
          : '') +
        (r.survival.skipped
          ? 'Code survival: skipped.\n'
          : `Code survival: ${r.survival.measured} task(s) measured, ${r.survival.kept} kept from earlier scans` +
            (r.survival.errors ? `, ${r.survival.errors} could not be read` : '') +
            '.\n') +
        (r.warnings.length ? `${r.warnings.length} warning(s), listed in the report.\n` : '') +
        `Database: ${r.dbPath}\nReport:   ${r.reportPath}\n`,
    );
    return 0;
  }
  if (cmd === 'report') {
    const out = renderFromDb({
      ...(values.db !== undefined && { dbPath: values.db }),
      ...(values.out !== undefined && { reportPath: values.out }),
    });
    process.stdout.write(`Report: ${out}\n`);
    return 0;
  }
  process.stderr.write(`Unknown command "${cmd}".\n\n${USAGE}`);
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`benchstick: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
