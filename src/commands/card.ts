/**
 * `benchstick card`: Task Card v1 (spec/task-card-v1.schema.json).
 *
 *   benchstick card validate FILE...                 check cards against the spec (any producer)
 *   benchstick card export [--task ID] [--shareable] [--out DIR | --json]
 *                                                   write cards for your graded replay tasks
 *   benchstick card schema                           print the JSON Schema
 *
 * Offline: switches the guard on before any work; reads local files and the
 * local database only. Export writes nothing outside --out (default
 * ~/.benchstick/cards) and never uploads anything.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { benchstickHome } from '../scan.ts';
import { buildTaskCard, taskCardSchema, validateTaskCard, type Visibility } from '../spec/card.ts';
import { Store } from '../store/db.ts';
import type { TaskTruth } from '../truth.ts';
import { packageVersion } from '../version.ts';

export interface CardIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  /** Tests: leave the process-wide guard alone. */
  skipOfflineGuard?: boolean;
  now?: Date;
}

const USAGE = `benchstick card validate FILE...        check Task Card files against spec v1
benchstick card export [--task ID] [--shareable] [--out DIR | --json] [--db FILE]
    Write one Task Card per graded replay task (default folder ~/.benchstick/cards).
    --shareable  leave out the request, follow-ups, file names, commits, commands and
                 rule details; hash the id. Check the files before you share them.
benchstick card schema                   print the Task Card v1 JSON Schema
Offline.
`;

const defaultIo = (): CardIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

export async function runCardCommand(argv: string[], io: CardIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      task: { type: 'string' },
      out: { type: 'string' },
      shareable: { type: 'boolean' },
      json: { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const sub = positionals[1];
  if (values.help || !sub) {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }

  if (sub === 'schema') {
    io.out(JSON.stringify(taskCardSchema(), null, 2) + '\n');
    return 0;
  }

  if (sub === 'validate') {
    const files = positionals.slice(2);
    if (files.length === 0) {
      io.err('card validate: give at least one file.\n');
      return 1;
    }
    let bad = 0;
    for (const f of files) {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(f, 'utf8'));
      } catch (e) {
        bad++;
        io.out(`${f}: not readable JSON (${e instanceof Error ? e.message : String(e)})\n`);
        continue;
      }
      const errors = validateTaskCard(data);
      if (errors.length === 0) {
        io.out(`${f}: valid Task Card v1\n`);
      } else {
        bad++;
        io.out(`${f}: ${errors.length} problem(s)\n`);
        for (const e of errors.slice(0, 50)) io.out(`  ${e.path || '(root)'} ${e.message}\n`);
      }
    }
    return bad === 0 ? 0 : 1;
  }

  if (sub === 'export') {
    const home = io.home ?? benchstickHome();
    const store = new Store(values.db ?? join(home, 'benchstick.db'));
    try {
      const visibility: Visibility = values.shareable ? 'shareable' : 'private';
      const grades = store.loadRunGrades();
      const runs = store.loadReplayRuns();
      const truths = new Map<string, TaskTruth>();
      for (const t of store.loadTasks()) if (t.truth) truths.set(t.task.id, t.truth);
      const graded = new Set(grades.map((g) => g.taskId));
      const tasks = store
        .loadReplayTasks()
        .map((s) => s.task)
        .filter((t) => graded.has(t.id) && (values.task === undefined || t.id === values.task));
      if (tasks.length === 0) {
        io.err(values.task ? `No graded replay task "${values.task}".\n` : 'No graded replay tasks yet: run `benchstick run` and `benchstick grade` first.\n');
        return 1;
      }
      const cards = tasks.map((task) =>
        buildTaskCard({
          task,
          runs: runs.filter((r) => r.taskId === task.id),
          grades: grades.filter((g) => g.taskId === task.id),
          truth: truths.get(task.id) ?? null,
          visibility,
          producerVersion: packageVersion(),
          ...(io.now && { now: io.now }),
        }),
      );
      for (const c of cards) {
        const errors = validateTaskCard(c);
        if (errors.length) throw new Error(`Built an invalid Task Card (${String(c.id)}): ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
      }
      if (values.json) {
        io.out(JSON.stringify(cards, null, 2) + '\n');
        return 0;
      }
      const dir = resolve(values.out ?? join(home, 'cards'));
      mkdirSync(dir, { recursive: true });
      for (const c of cards) {
        const name = `${String(c.id).replace(/[^A-Za-z0-9_-]+/g, '_')}${visibility === 'shareable' ? '.shareable' : ''}.json`;
        writeFileSync(join(dir, name), JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
      }
      io.out(`Wrote ${cards.length} ${visibility} Task Card(s) to ${dir}\n`);
      if (visibility === 'private') io.out('Private cards contain your request text and file names. Use --shareable for cards meant for others.\n');
      return 0;
    } finally {
      store.close();
    }
  }

  io.err(`Unknown card command "${sub}".\n\n${USAGE}`);
  return 1;
}
