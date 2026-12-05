/**
 * `benchstick harvest`: find replayable past tasks and let the user approve
 * the list. Offline (the CLI switches the offline guard on first): reads the
 * Benchstick database and .git folders with the pure-TS reader; no network,
 * no subprocess.
 *
 *   benchstick harvest                    harvest + show candidates
 *   benchstick harvest --all              also show unreplayable tasks and why
 *   benchstick harvest list               show stored tasks and their status
 *   benchstick harvest --approve ID[,ID]  approve (only replayable tasks)
 *   benchstick harvest --approve-all      approve every replayable candidate
 *   benchstick harvest --reject ID[,ID] | --reset ID[,ID]
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchstickDir } from '../adapters/providers/registry.ts';
import { harvestTasks } from '../replay/harvest.ts';
import type { ReplayTask, StoredReplayTask } from '../replay/types.ts';
import { Store } from '../store/db.ts';

export interface HarvestIo {
  out: (s: string) => void;
  err: (s: string) => void;
  now?: () => Date;
}

const USAGE = `benchstick harvest [--all] [--json] [--db FILE]     find replayable tasks (offline)
benchstick harvest list [--json] [--db FILE]          stored tasks and their approval
benchstick harvest --approve ID[,ID...] | --approve-all | --reject ID[,ID...] | --reset ID[,ID...]

A task is replayable when it has a clean starting commit, the original
request, and a known accepted result (the commit that landed the AI's code).
Run \`benchstick scan\` first (with code survival). Nothing is replayed until
you approve tasks and start \`benchstick run\`.
`;

const defaultIo = (): HarvestIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

const ids = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function describe(t: ReplayTask, status: string | null): string {
  const lines = [
    `${t.id}${status ? `  [${status}]` : ''}  ${t.taskType ?? '?'} / ${t.band ?? '?'}  ${t.taskStartedAt.slice(0, 10)}  ${t.originalModel ?? ''}`,
    `    request: ${oneLine(t.request, 110)}`,
  ];
  if (t.repoRoot) {
    lines.push(
      `    repo: ${t.repoRoot}  start ${t.baseSha?.slice(0, 10) ?? '-'}  accepted ${t.acceptedSha?.slice(0, 10) ?? '-'}  files ${t.files.length}` +
        (t.originalCostUsd !== null ? `  original cost $${t.originalCostUsd.toFixed(2)}` : ''),
    );
  }
  for (const i of t.issues) lines.push(`    ${i.severity === 'blocker' ? 'BLOCKED' : 'warning'}: ${i.message}`);
  return lines.join('\n');
}

export function runHarvestCommand(argv: string[], io: HarvestIo = defaultIo()): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      approve: { type: 'string' },
      'approve-all': { type: 'boolean' },
      reject: { type: 'string' },
      reset: { type: 'string' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const sub = positionals[1];
  if (sub !== undefined && sub !== 'list') {
    io.err(`Unknown harvest subcommand "${sub}".\n\n${USAGE}`);
    return 1;
  }
  const store = new Store(values.db ?? join(benchstickDir(), 'benchstick.db'));
  try {
    const deciding = values.approve !== undefined || values.reject !== undefined || values.reset !== undefined || values['approve-all'] === true;
    if (deciding && store.loadReplayTasks().length === 0) {
      // First use: harvest (silently) so there is something to decide on.
      store.saveReplayTasks(harvestTasks(store.loadTasks(), io.now ? { now: io.now() } : {}).tasks);
    }
    const decide = (list: string[], status: 'approved' | 'rejected' | 'candidate', verb: string): number => {
      const r = store.setReplayTaskStatus(list, status, (io.now?.() ?? new Date()).toISOString());
      if (r.changed.length) io.out(`${verb} ${r.changed.length} task(s): ${r.changed.join(', ')}\n`);
      if (r.refused.length) io.err(`Not ${verb.toLowerCase()} (unknown, or not replayable): ${r.refused.join(', ')}\n`);
      return r.refused.length > 0 ? 1 : 0;
    };
    if (values.approve !== undefined) return decide(ids(values.approve), 'approved', 'Approved');
    if (values.reject !== undefined) return decide(ids(values.reject), 'rejected', 'Rejected');
    if (values.reset !== undefined) return decide(ids(values.reset), 'candidate', 'Reset');
    if (values['approve-all']) {
      const cands = store.loadReplayTasks('candidate').filter((s) => s.task.replayable).map((s) => s.task.id);
      if (cands.length === 0) {
        io.out('No replayable candidates to approve.\n');
        return 0;
      }
      return decide(cands, 'approved', 'Approved');
    }

    if (sub === 'list') {
      const stored = store.loadReplayTasks();
      if (values.json) io.out(`${JSON.stringify(stored, null, 2)}\n`);
      else if (stored.length === 0) io.out('No harvested tasks yet. Run `benchstick harvest`.\n');
      else io.out(stored.filter((s) => values.all || s.task.replayable).map((s: StoredReplayTask) => describe(s.task, s.status)).join('\n\n') + '\n');
      return 0;
    }

    const result = harvestTasks(store.loadTasks(), io.now ? { now: io.now() } : {});
    store.saveReplayTasks(result.tasks);
    const status = new Map(store.loadReplayTasks().map((s) => [s.task.id, s.status]));
    if (values.json) {
      io.out(`${JSON.stringify({ ...result, status: Object.fromEntries(status) }, null, 2)}\n`);
      return 0;
    }
    const ok = result.tasks.filter((t) => t.replayable);
    const blocked = result.tasks.filter((t) => !t.replayable);
    const byCode = new Map<string, number>();
    for (const t of blocked) for (const i of t.issues) if (i.severity === 'blocker') byCode.set(i.code, (byCode.get(i.code) ?? 0) + 1);
    io.out(
      `Harvest: ${ok.length} replayable task(s), ${blocked.length} not replayable, ${result.skippedNoCode} without code (skipped).\n` +
        (byCode.size ? `Not replayable because: ${[...byCode].map(([k, n]) => `${k} ${n}`).join(', ')}\n` : '') +
        '\n',
    );
    const shown = values.all ? result.tasks : ok;
    if (shown.length > 0) io.out(shown.map((t) => describe(t, status.get(t.id) ?? null)).join('\n\n') + '\n\n');
    if (ok.length > 0) {
      io.out(
        'Approve the ones to replay (start with 10-20):\n' +
          `  benchstick harvest --approve ${ok.slice(0, 3).map((t) => t.id).join(',')}\n` +
          '  benchstick harvest --approve-all\n' +
          'Then estimate the cost: benchstick run --setups claude-code:<model>,codex:<model> --budget 10 --dry-run\n',
      );
    }
    return 0;
  } finally {
    store.close();
  }
}
