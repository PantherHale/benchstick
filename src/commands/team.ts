/**
 * `benchstick team`: share results inside a team without code or prompts.
 *
 *   benchstick team export [--member NAME] [--project PATH [--as LABEL]] [--include-custom-models] [--out FILE] [--json]
 *   benchstick team check FILE...
 *   benchstick team merge FILE... [--json] [--out FILE]
 *
 * Offline: the guard is switched on first. Export writes ONE local file; how
 * the team passes files around is up to them. Nothing is uploaded.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BRAND } from '../brand.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { benchstickHome } from '../scan.ts';
import { anonymousRows } from '../share/anonymous.ts';
import { samePlace, shareableCards } from '../share/from-store.ts';
import { checkBundle, isSafeLabel, makeBundle, mergeBundles, renderTeamSummary, type TeamBundle } from '../share/team.ts';
import { Store } from '../store/db.ts';
import { packageVersion } from '../version.ts';

export interface TeamIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  skipOfflineGuard?: boolean;
  now?: Date;
  resamples?: number;
}

const C = BRAND.cliName;
const USAGE = `${C} team export [--member NAME] [--project PATH [--as LABEL]] [--include-custom-models] [--out FILE] [--json]
    Write a team bundle: anonymous scan numbers + shareable Task Cards. No code, prompts,
    file or project names. Default file: ~/${BRAND.homeDirName}/team/<member>.team.json
${C} team check FILE...          check bundles (yours or a teammate's) before using them
${C} team merge FILE... [--json] [--out FILE]
    Combine teammates' bundles into one team view (replay ranking + pooled scan numbers).
Offline. ${BRAND.productName} never uploads bundles; share the files however your team likes.
`;

const defaultIo = (): TeamIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

export async function runTeamCommand(argv: string[], io: TeamIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      member: { type: 'string' },
      project: { type: 'string' },
      as: { type: 'string' },
      'include-custom-models': { type: 'boolean' },
      out: { type: 'string' },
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
  const home = io.home ?? benchstickHome();

  if (sub === 'export') {
    const member = values.member ?? `member-${randomBytes(3).toString('hex')}`;
    if (!isSafeLabel(member)) {
      io.err('--member must be a short alias: letters, digits, space, _ . - (max 40).\n');
      return 1;
    }
    const label = values.as ?? null;
    if (label !== null && !isSafeLabel(label)) {
      io.err('--as must be a short label: letters, digits, space, _ . - (max 40).\n');
      return 1;
    }
    if (label !== null && values.project === undefined) {
      io.err('--as needs --project PATH (the label replaces the project name in the bundle).\n');
      return 1;
    }
    const store = new Store(values.db ?? join(home, `${BRAND.slug}.db`));
    let bundle: TeamBundle;
    try {
      const project = values.project;
      const tasks = store.loadTasks().filter((t) => project === undefined || samePlace(t.projectPath, project));
      const scan = anonymousRows(tasks, { includeCustomModels: values['include-custom-models'] === true });
      const cards = shareableCards(store, { version: packageVersion(), ...(project !== undefined && { project }), ...(io.now && { now: io.now }) });
      bundle = makeBundle({ member, project: label, scan, cards, version: packageVersion(), ...(io.now && { now: io.now }) });
    } finally {
      store.close();
    }
    if (values.json) {
      io.out(JSON.stringify(bundle, null, 2) + '\n');
      return 0;
    }
    const file = resolve(values.out ?? join(home, 'team', `${member.replace(/[^A-Za-z0-9_.-]+/g, '_')}.team.json`));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 });
    io.out(
      `Wrote ${file}\n  ${bundle.scan.length} anonymous scan group(s) (groups under 3 tasks left out), ${bundle.cards.length} shareable Task Card(s).\n` +
        '  It holds no code, prompts, file names or project names. Open it and check before you share it.\n',
    );
    return 0;
  }

  const files = positionals.slice(2);
  if (sub === 'check' || sub === 'merge') {
    if (files.length === 0) {
      io.err(`team ${sub}: give at least one bundle file.\n`);
      return 1;
    }
    const good: TeamBundle[] = [];
    let bad = 0;
    for (const f of files) {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(f, 'utf8'));
      } catch (e) {
        bad++;
        io.err(`${f}: not readable JSON (${e instanceof Error ? e.message : String(e)})\n`);
        continue;
      }
      const problems = checkBundle(data);
      if (problems.length) {
        bad++;
        io.err(`${f}: rejected, ${problems.length} problem(s)\n`);
        for (const p of problems.slice(0, 20)) io.err(`  ${p}\n`);
        continue;
      }
      good.push(data as TeamBundle);
      if (sub === 'check') io.out(`${f}: ok (${(data as TeamBundle).scan.length} scan group(s), ${(data as TeamBundle).cards.length} card(s))\n`);
    }
    if (sub === 'check') return bad === 0 ? 0 : 1;
    if (good.length === 0) return 1;
    const summary = mergeBundles(good, io.resamples !== undefined ? { resamples: io.resamples } : {});
    const text = values.json ? JSON.stringify(summary, null, 2) + '\n' : renderTeamSummary(summary);
    if (values.out) {
      writeFileSync(resolve(values.out), text);
      io.out(`Wrote ${resolve(values.out)}\n`);
    } else io.out(text);
    return bad === 0 ? 0 : 1;
  }
  io.err(`Unknown team command "${sub}".\n\n${USAGE}`);
  return 1;
}
