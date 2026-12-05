/**
 * `benchstick suite import`: load a team's shared suite (PRIVATE Task Cards kept
 * in the team's own repository) as approved replay tasks. Used by the GitHub
 * Action (action/), also handy on a new laptop.
 *
 *   benchstick suite import DIR|FILE... --repo PATH [--trunk REF] [--db FILE]
 *
 * Offline: the guard is switched on first. Reads the card files and writes the
 * local database only. Make the suite with `benchstick card export` (private).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BRAND } from '../brand.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import type { ReplayTask } from '../replay/types.ts';
import { benchstickHome } from '../scan.ts';
import { cardToReplayTask } from '../share/suite.ts';
import { Store } from '../store/db.ts';

export interface SuiteIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  skipOfflineGuard?: boolean;
  now?: Date;
}

const C = BRAND.cliName;
const USAGE = `${C} suite import DIR|FILE... --repo PATH [--trunk REF] [--db FILE]
    Load private Task Cards (made with \`${C} card export\`) as approved replay tasks for
    the repository at PATH. Offline.
`;

const defaultIo = (): SuiteIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

function cardFiles(p: string): string[] {
  if (statSync(p).isDirectory()) return readdirSync(p).filter((f) => f.endsWith('.json')).sort().map((f) => join(p, f));
  return [p];
}

export async function runSuiteCommand(argv: string[], io: SuiteIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { repo: { type: 'string' }, trunk: { type: 'string' }, db: { type: 'string' }, offline: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help || positionals[1] !== 'import') {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  if (!values.repo) {
    io.err('suite import needs --repo PATH (the checked-out repository the tasks belong to).\n');
    return 1;
  }
  const repoRoot = resolve(values.repo);
  const tasks: ReplayTask[] = [];
  let bad = 0;
  for (const p of positionals.slice(2)) {
    let files: string[];
    try {
      files = cardFiles(p);
    } catch (e) {
      io.err(`${p}: ${(e as Error).message}\n`);
      bad++;
      continue;
    }
    for (const f of files) {
      try {
        tasks.push(cardToReplayTask(JSON.parse(readFileSync(f, 'utf8')), { repoRoot, ...(values.trunk && { trunkRef: values.trunk }), ...(io.now && { now: io.now }) }));
      } catch (e) {
        bad++;
        io.err(`${f}: skipped, ${(e as Error).message}\n`);
      }
    }
  }
  if (tasks.length === 0) {
    io.err('No importable cards.\n');
    return 1;
  }
  const store = new Store(values.db ?? join(io.home ?? benchstickHome(), `${BRAND.slug}.db`));
  try {
    store.saveReplayTasks(tasks);
    const r = store.setReplayTaskStatus(tasks.map((t) => t.id), 'approved', (io.now ?? new Date()).toISOString());
    io.out(`Imported ${tasks.length} task(s); ${r.changed.length} approved for replay${bad ? `, ${bad} file(s) skipped` : ''}.\n`);
  } finally {
    store.close();
  }
  return bad === 0 ? 0 : 2;
}
