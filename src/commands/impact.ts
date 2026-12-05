/**
 * `benchstick impact` and `benchstick badge` (P8): what your skills, plugins,
 * MCP servers and agents do for you, and a badge for add-on authors.
 *
 *   benchstick impact [--json] [--db FILE]
 *   benchstick badge <variant> [--out DIR] [--db FILE]
 *
 * Offline: the guard is switched on first; reads the local database only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BRAND } from '../brand.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { controlledImpact, observationalImpact, renderImpact } from '../recommend/impact.ts';
import { benchstickHome } from '../scan.ts';
import { BadgeRefused, buildBadge } from '../share/badge.ts';
import { Store } from '../store/db.ts';
import { packageVersion } from '../version.ts';

export interface ImpactIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  skipOfflineGuard?: boolean;
  now?: Date;
  resamples?: number;
}

const C = BRAND.cliName;
const USAGE = `${C} impact [--json]        what your skills, plugins, MCP servers and agents do for you
    Controlled results come from replays of <setup> vs <setup>+<variant> (variants in
    ~/${BRAND.homeDirName}/variants.json); scan results are observational only.
${C} badge <variant> [--out DIR]   SVG badge + evidence file for an add-on author
    Needs 10+ tasks replayed with and without the add-on. Offline.
`;

const defaultIo = (): ImpactIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

export async function runImpactCommand(argv: string[], io: ImpactIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const cmd = positionals[0];
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const home = io.home ?? benchstickHome();
  const store = new Store(values.db ?? join(home, `${BRAND.slug}.db`));
  try {
    const replayTasks = new Map(store.loadReplayTasks().map((s) => [s.task.id, s.task]));
    const controlled = controlledImpact(store.loadRunGrades(), store.loadReplayRuns(), store.loadJudgePairs(), {
      taskType: (id) => replayTasks.get(id)?.taskType ?? null,
      ...(io.resamples !== undefined && { resamples: io.resamples }),
    });
    if (cmd === 'badge') {
      const variant = positionals[1];
      if (!variant) {
        io.err(`Usage: ${C} badge <variant> [--out DIR]\n`);
        return 1;
      }
      const c = controlled.find((x) => x.variant === variant);
      if (!c) {
        io.err(`No graded replay compares a setup with "+${variant}". Replay e.g. --setups claude-code:<model>,claude-code:<model>+${variant}, then grade.\n`);
        return 1;
      }
      let badge;
      try {
        badge = buildBadge(c, { version: packageVersion(), ...(io.now && { now: io.now }), svgFile: `${variant}.svg`, evidenceFile: `${variant}.evidence.json` });
      } catch (e) {
        if (e instanceof BadgeRefused) {
          io.err(`No badge: ${e.message}.\n`);
          return 1;
        }
        throw e;
      }
      const dir = resolve(values.out ?? join(home, 'badges'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${variant}.svg`), badge.svg + '\n');
      writeFileSync(join(dir, `${variant}.evidence.json`), JSON.stringify(badge.evidence, null, 2) + '\n');
      io.out(`Wrote ${join(dir, `${variant}.svg`)} and ${variant}.evidence.json (verdict: ${c.verdict}).\nMarkdown: ${badge.markdown}\n`);
      return 0;
    }
    const observational = observationalImpact(store.loadTasks());
    if (values.json) io.out(JSON.stringify({ controlled, observational }, null, 2) + '\n');
    else io.out(renderImpact(controlled, observational));
    return 0;
  } finally {
    store.close();
  }
}
