/**
 * P5 answers: `benchstick rank | recommend | pareto | scoreboard | apply`.
 *
 * All offline: they read the local database (and, for apply, your project's
 * settings files) and switch the offline guard on before any work. Nothing
 * here imports the network transport, providers, the agent or the replay
 * subprocess runner (checked by test/no-network.test.ts).
 *
 * Every answer says which level it comes from: neutral arena (every model in
 * Benchstick's own agent) or real tool (each model in its own coding tool).
 */
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { companyScoreboard, money, paretoFront, projectCards, type ProjectCard } from '../recommend/answers.ts';
import { executeApply, planApply, planHash, undoApply } from '../recommend/apply.ts';
import { observationalFindings, toolsUsed } from '../recommend/observational.ts';
import { LAYER_LABELS, LAYERS, type Layer } from '../recommend/outcomes.ts';
import { ALL, buildCells, LEVEL_LABELS, type Level, type RankCell } from '../recommend/rank.ts';
import { benchstickHome } from '../scan.ts';
import { Store } from '../store/db.ts';

export interface AnswerIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Ask yes/no; resolves false when there is no terminal. */
  confirm?: (question: string) => Promise<boolean>;
  now?: () => Date;
  /** ~/.benchstick override (tests). */
  home?: string;
}

const USAGE = `benchstick rank [--project P] [--type T] [--level setup|model] [--layer L] [--json]
    Bradley-Terry ranking with 95% task-level bootstrap intervals (Elo shown for reference).
    --layer: ${LAYERS.join(', ')} (default quality)
benchstick recommend [--project P] [--json]       recommendation card per project
benchstick pareto [--project P] [--type T] [--level setup|model] [--json]   cost vs quality front
benchstick scoreboard [--level setup|model] [--json]   which company wins which task type for you
benchstick apply [--project P] [--type T] [--prefer value|quality] [--allow-model-level] [--yes]
    write per-project model settings for your tools; shows a diff, backs up, asks first
benchstick apply --undo BACKUP_ID                 restore the files a previous apply changed
benchstick apply --json                           the plan as JSON (with its planHash); never writes
benchstick apply --yes --expect-plan HASH         write only if the plan is still exactly HASH

All offline. Common: --db FILE, --resamples N (bootstrap, default 1000).
`;

const defaultConfirm = async (q: string): Promise<boolean> => {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(q)).trim());
  } finally {
    rl.close();
  }
};

const defaultIo = (): AnswerIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), confirm: defaultConfirm });

const pct = (x: number): string => `${Math.round(x * 100)}%`;

function levelTag(level: Level): string {
  return level === 'model' ? '[neutral arena]' : '[real tool]';
}

function cellTitle(c: RankCell): string {
  return `${c.projectLabel} · ${c.taskType === ALL ? 'all task types' : c.taskType} ${levelTag(c.level)}`;
}

export function formatRankCell(c: RankCell, showElo = true): string {
  const lines = [`${cellTitle(c)} — ${c.tasks} task(s), ${c.comparisons} comparison(s), layer: ${c.layer}${c.early ? ' — EARLY' : ''}`];
  if (c.status === 'ranked') {
    lines.push('  #  setup                                   win rate vs field (95%)     median cost   ' + (showElo ? 'Elo*' : ''));
    for (const r of c.rows) {
      lines.push(
        `  ${String(r.rank).padEnd(2)} ${r.id.padEnd(40)} ${pct(r.winRate).padStart(4)} (${pct(r.winRateLow)}–${pct(r.winRateHigh)})`.padEnd(78) +
          `${money(r.medianCostUsd).padEnd(13)} ${showElo ? Math.round(r.elo) : ''}`,
      );
    }
    if (showElo) lines.push('  * Elo is shown for familiarity only (averaged over random game orders); decisions use Bradley-Terry.');
    const d = Object.entries(c.decidedBy);
    if (c.layer === 'quality' && d.length) lines.push(`  verdicts decided by: ${d.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
  for (const u of c.unranked) lines.push(`  unranked: ${u.id} (${u.runs} run(s))`);
  for (const n of c.notes) lines.push(`  note: ${n}`);
  return lines.join('\n');
}

export function formatCard(card: ProjectCard): string {
  const lines = [`== ${card.projectLabel} ==  (${card.project})`, card.headline];
  for (const l of card.levels) {
    lines.push(`  ${LEVEL_LABELS[l.level]}:`);
    for (const a of l.answers) {
      lines.push(`    ${a.sentence}`);
      if (a.valueNote && a.status !== 'not-enough-data') lines.push(`      (${a.valueNote})`);
    }
  }
  if (card.observational.length) {
    lines.push('  From your logs (observational, not controlled; biased by which tasks each setup got):');
    for (const f of card.observational) lines.push(`    ${f.stratum}: ${f.finding}`);
  }
  return lines.join('\n');
}

/** JSON-safe view of a cell (the bootstrap fit holds Maps). */
export function cellJson(c: RankCell): unknown {
  const pairwise: Record<string, Record<string, { p: number; low: number; high: number }>> = {};
  if (c.fit) {
    for (const [k, v] of c.fit.pairwise) {
      const [a, b] = k.split('\u0000') as [string, string];
      (pairwise[a] ??= {})[b] = v;
    }
  }
  const { fit: _fit, ...rest } = c;
  return { ...rest, pairwise };
}

function cardJson(card: ProjectCard): unknown {
  return {
    ...card,
    levels: card.levels.map((l) => ({ level: l.level, answers: l.answers.map(({ cell, ...a }) => ({ ...a, cell: cellJson(cell) })) })),
  };
}

export async function runAnswerCommand(argv: string[], io: AnswerIo = defaultIo()): Promise<number> {
  enableOfflineGuard();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      project: { type: 'string' },
      type: { type: 'string' },
      level: { type: 'string' },
      layer: { type: 'string' },
      json: { type: 'boolean' },
      resamples: { type: 'string' },
      prefer: { type: 'string' },
      'allow-model-level': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      undo: { type: 'string' },
      'expect-plan': { type: 'string' },
      'no-elo': { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const cmd = positionals[0];
  if (values.help || !cmd) {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  const home = io.home ?? benchstickHome();
  if (cmd === 'apply' && values.undo) {
    for (const line of undoApply(join(home, 'backups'), values.undo)) io.out(`${line}\n`);
    return 0;
  }
  const level = values.level;
  if (level !== undefined && level !== 'model' && level !== 'setup') {
    io.err(`--level must be "setup" (real tool) or "model" (neutral arena).\n`);
    return 1;
  }
  const layer = (values.layer ?? 'quality') as Layer;
  if (!LAYERS.includes(layer)) {
    io.err(`--layer must be one of ${LAYERS.join(', ')}.\n`);
    return 1;
  }
  if (cmd === 'apply' && layer !== 'quality') {
    io.err('apply always decides on the quality verdict; --layer is for `rank` only.\n');
    return 1;
  }
  const prefer = values.prefer ?? 'value';
  if (prefer !== 'value' && prefer !== 'quality') {
    io.err('--prefer must be "value" or "quality".\n');
    return 1;
  }
  const resamples = values.resamples !== undefined ? Number(values.resamples) : undefined;
  if (resamples !== undefined && (!Number.isInteger(resamples) || resamples < 100)) {
    io.err('--resamples must be a whole number >= 100.\n');
    return 1;
  }

  const store = new Store(values.db ?? join(home, 'benchstick.db'));
  try {
    const grades = store.loadRunGrades();
    if (grades.length === 0) {
      io.out('No graded replay runs yet. Run `benchstick harvest`, `benchstick run`, then `benchstick grade` first.\n');
      return 0;
    }
    const input = { grades, pairs: store.loadJudgePairs(), replayTasks: store.loadReplayTasks().map((t) => t.task), replayRuns: store.loadReplayRuns() };
    const cellOpts = {
      layer,
      ...(level !== undefined && { level: level as Level }),
      ...(resamples !== undefined && { resamples }),
    };

    if (cmd === 'rank') {
      const cells = buildCells(input, { ...cellOpts, ...(values.project !== undefined && { project: values.project }), ...(values.type !== undefined && { taskType: values.type }) });
      if (values.json) io.out(JSON.stringify(cells.map(cellJson), null, 2) + '\n');
      else {
        io.out(`Ranking on ${LAYER_LABELS[layer]}.\n\n`);
        io.out(cells.map((c) => formatRankCell(c, !values['no-elo'])).join('\n\n') + '\n');
      }
      return 0;
    }

    if (cmd === 'pareto') {
      const cells = buildCells(input, { ...cellOpts, ...(values.project !== undefined && { project: values.project }), ...(values.type !== undefined && { taskType: values.type }) }).filter((c) => c.status === 'ranked');
      const fronts = cells.map(paretoFront);
      if (values.json) io.out(JSON.stringify(fronts.map((f) => ({ ...f, cell: cellJson(f.cell) })), null, 2) + '\n');
      else {
        if (fronts.length === 0) io.out('No ranked cells yet (not enough data); nothing to plot.\n');
        for (const f of fronts) {
          io.out(`${cellTitle(f.cell)} — ${f.cell.tasks} task(s)\n`);
          for (const p of f.points)
            io.out(`  ${p.onFront ? '*' : ' '} ${p.setup.id.padEnd(40)} ${money(p.setup.medianCostUsd).padEnd(12)} quality ${pct(p.setup.winRate)} (${pct(p.setup.winRateLow)}–${pct(p.setup.winRateHigh)})${p.dominatedBy ? `  beaten on both by ${p.dominatedBy}` : ''}\n`);
          if (f.unknownCost.length) io.out(`    cost unknown (not plotted): ${f.unknownCost.join(', ')}\n`);
          io.out(`  * = on the cost-quality front. ${f.note}\n\n`);
        }
      }
      return 0;
    }

    if (cmd === 'scoreboard') {
      const cells = buildCells(input, { ...cellOpts, project: ALL });
      const sb = companyScoreboard(cells.filter((c) => c.taskType !== ALL));
      if (values.json) io.out(JSON.stringify(sb, null, 2) + '\n');
      else {
        for (const lv of ['setup', 'model'] as const) {
          const rows = sb.rows.filter((r) => r.level === lv);
          if (rows.length === 0) continue;
          io.out(`${LEVEL_LABELS[lv]}:\n`);
          for (const r of rows) io.out(`  ${r.sentence}\n`);
          const w = sb.wins.filter((x) => x.level === lv);
          if (w.length) io.out(`  Wins: ${w.map((x) => `${x.company} ${x.types.length} (${x.types.join(', ')})`).join('; ')}\n`);
          io.out('\n');
        }
        for (const n of sb.notes) io.out(`note: ${n}\n`);
      }
      return 0;
    }

    if (cmd === 'recommend' || cmd === 'apply') {
      const cells = buildCells(input, { ...cellOpts, ...(values.project !== undefined && { project: values.project }) }).filter((c) => c.project !== ALL);
      const projects = [...new Set(cells.map((c) => c.project))];
      const scanTasks = store.loadTasks();
      const cards = projectCards(cells, observationalFindings(scanTasks, projects));
      if (cards.length === 0) {
        io.out(values.project ? `No graded runs for project "${values.project}".\n` : 'No graded runs with a known project.\n');
        return 0;
      }
      if (cmd === 'recommend') {
        if (values.json) io.out(JSON.stringify(cards.map(cardJson), null, 2) + '\n');
        else io.out(cards.map(formatCard).join('\n\n') + '\n');
        return 0;
      }
      const plan = planApply(cards, {
        prefer,
        allowModelLevel: values['allow-model-level'] === true,
        toolsUsed: toolsUsed(scanTasks, projects),
        ...(values.type !== undefined && { taskType: values.type }),
      });
      const hash = planHash(plan);
      const expected = values['expect-plan'];
      if (values.json && values.yes !== true) {
        io.out(JSON.stringify({ planHash: hash, basis: plan.basis, skipped: plan.skipped, changes: plan.changes }, null, 2) + '\n');
        return 0;
      }
      if (expected !== undefined && expected !== hash) {
        io.err(`The plan changed since it was shown (expected ${expected}, now ${hash}); nothing was written. Look at the new plan first.\n`);
        return 3;
      }
      const log = values.json ? (s: string) => io.err(s) : io.out;
      for (const b of plan.basis) log(`${b}\n`);
      for (const s of plan.skipped) log(`skip: ${s}\n`);
      if (plan.changes.length === 0) {
        if (values.json) io.out(JSON.stringify({ planHash: hash, written: 0, backupId: null }) + '\n');
        else io.out('Nothing to write.\n');
        return 0;
      }
      log('\n');
      for (const c of plan.changes) {
        log(`${c.diff}\n`);
        if (c.unverified) log(`  (the ${c.tool} settings file location/key is unverified against the tool's current docs; check before relying on it)\n`);
        log('\n');
      }
      let ok = values.yes === true;
      if (!ok) ok = io.confirm ? await io.confirm(`Write ${plan.changes.length} file(s)? Originals are backed up first. [y/N] `) : false;
      if (!ok) {
        io.out('Nothing written. Re-run with --yes, or answer "y" in a terminal.\n');
        return 0;
      }
      const m = executeApply(plan, join(home, 'backups'), (io.now ?? (() => new Date()))());
      if (values.json) io.out(JSON.stringify({ planHash: hash, written: plan.changes.length, backupId: m.id, files: plan.changes.map((c) => c.path) }) + '\n');
      else io.out(`Wrote ${plan.changes.length} file(s). Backup ${m.id} — undo with: benchstick apply --undo ${m.id}\n`);
      return 0;
    }
    io.err(`Unknown command "${cmd}".\n\n${USAGE}`);
    return 1;
  } finally {
    store.close();
  }
}
