/**
 * `benchstick compare`: how do my setups compare, in one place?
 *
 *  - From your logs (Mode A, observational): the same per-setup numbers,
 *    95% intervals and findings as the report, filtered by project / task
 *    type / setup.
 *  - From graded replays (Mode B, controlled), when there are any: the
 *    Bradley-Terry ranking for the same scope.
 *
 * Offline: switches the guard on before any work and only reads the local
 * database. Used by `/benchstick compare` and the MCP tool benchstick_compare.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { buildCells, type Level, type RankCell } from '../recommend/rank.ts';
import { formatDigest, scanDigest, type DigestFilter } from '../report/digest.ts';
import { benchstickHome } from '../scan.ts';
import { Store } from '../store/db.ts';
import { cellJson, formatRankCell } from './recommend.ts';

export interface CompareIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  /** Tests: leave the process-wide guard alone. */
  skipOfflineGuard?: boolean;
}

const USAGE = `benchstick compare [--project P] [--type T] [--setups A,B] [--level setup|model] [--json]
    Compare your setups: observational numbers from your logs (with 95% intervals)
    and, when you have graded replays, the controlled Bradley-Terry ranking. Offline.
    --db FILE   --resamples N (bootstrap for the ranking, default 1000)
`;

const defaultIo = (): CompareIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

/** Keep only ranked rows whose setup id matches one of `setups` (case-insensitive substring). */
function onlySetups(cells: RankCell[], setups: readonly string[]): RankCell[] {
  if (setups.length === 0) return cells;
  const want = setups.map((s) => s.toLowerCase());
  return cells.filter((c) => [...c.rows, ...c.unranked].some((r) => want.some((w) => r.id.toLowerCase().includes(w))));
}

export async function runCompareCommand(argv: string[], io: CompareIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      project: { type: 'string' },
      type: { type: 'string' },
      setups: { type: 'string' },
      level: { type: 'string' },
      resamples: { type: 'string' },
      json: { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const level = values.level;
  if (level !== undefined && level !== 'setup' && level !== 'model') {
    io.err('--level must be "setup" (real tool) or "model" (neutral arena).\n');
    return 1;
  }
  const resamples = values.resamples !== undefined ? Number(values.resamples) : undefined;
  if (resamples !== undefined && (!Number.isInteger(resamples) || resamples < 100)) {
    io.err('--resamples must be a whole number >= 100.\n');
    return 1;
  }
  const setups = (values.setups ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const filter: DigestFilter = {
    ...(values.project !== undefined && { project: values.project }),
    ...(values.type !== undefined && { taskType: values.type }),
    ...(setups.length > 0 && { setups }),
  };

  const store = new Store(values.db ?? join(io.home ?? benchstickHome(), 'benchstick.db'));
  try {
    let digest;
    try {
      digest = scanDigest(store.loadTasks(), filter);
    } catch (e) {
      io.err(`${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
    const grades = store.loadRunGrades();
    const cells =
      grades.length === 0
        ? []
        : onlySetups(
            buildCells(
              { grades, pairs: store.loadJudgePairs(), replayTasks: store.loadReplayTasks().map((t) => t.task), replayRuns: store.loadReplayRuns() },
              {
                ...(values.project !== undefined && { project: values.project }),
                ...(values.type !== undefined && { taskType: values.type }),
                ...(level !== undefined && { level: level as Level }),
                ...(resamples !== undefined && { resamples }),
              },
            ),
            setups,
          );
    if (values.json) {
      io.out(JSON.stringify({ observational: digest, controlled: grades.length === 0 ? null : cells.map(cellJson) }, null, 2) + '\n');
      return 0;
    }
    io.out('From your logs (observational):\n');
    io.out(formatDigest(digest));
    io.out('\nFrom graded replays (controlled):\n');
    if (grades.length === 0) io.out('  none yet. `benchstick harvest`, `benchstick run --dry-run`, then `benchstick run` and `benchstick grade`.\n');
    else if (cells.length === 0) io.out('  no graded runs in this scope.\n');
    else io.out(cells.map((c) => formatRankCell(c)).join('\n\n') + '\n');
    return 0;
  } finally {
    store.close();
  }
}
