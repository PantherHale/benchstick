/**
 * `benchstick watch models` (P8 new-model alerts).
 *
 *   benchstick watch models [--providers a,b] [--rerun] [--json] [--config FILE] [--offline]
 *
 * Uses the NETWORK (each provider's model list) and only when you run it.
 * With --offline the guard is switched on first, so it fails before any
 * request. See src/alerts/watch.ts for the opt-in rules.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BRAND } from '../brand.ts';
import { benchstickDir, loadProviders } from '../adapters/providers/registry.ts';
import type { ProviderConfig } from '../adapters/providers/types.ts';
import { listModels } from '../alerts/list-models.ts';
import { diffModels, loadSnapshot, loadWatchConfig, planRerun, saveJson, type ProviderDiff } from '../alerts/watch.ts';
import { createFetchTransport, type HttpTransport } from '../net/http.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { runReplayCommand, type ReplayIo } from './replay.ts';

export interface WatchIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  ydir?: string;
  transport?: () => HttpTransport;
  now?: () => Date;
  /** Tests: replace the replay call. */
  replay?: (argv: string[]) => Promise<number>;
  skipOfflineGuard?: boolean;
}

const C = BRAND.cliName;
const USAGE = `${C} watch models [--providers a,b] [--rerun] [--json] [--config FILE] [--offline]
    Check each provider's model list for NEW models (network; only when you run it).
    The first check records what exists. Settings: ~/${BRAND.homeDirName}/watch.json
    (providers, include/exclude regex, rerun: {enabled, baseline, budgetUsd, runs}).
    --rerun  replay your approved tasks on the new models next to your baseline, under
             the hard budget; needs "rerun": {"enabled": true} in watch.json as well.
    ${BRAND.productName} never runs this on its own. To make it regular, add it to your own
    scheduler (cron, launchd, Task Scheduler) or a scheduled CI job.
`;

const defaultIo = (): WatchIo => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), env: process.env });

function readAlerts(file: string): unknown[] {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(j) ? j : [];
  } catch {
    return [];
  }
}

export async function runWatchCommand(argv: string[], io: WatchIo = defaultIo()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      providers: { type: 'string' },
      rerun: { type: 'boolean' },
      json: { type: 'boolean' },
      config: { type: 'string' },
      'providers-file': { type: 'string' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals[1] !== 'models') {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  if (values.offline && !io.skipOfflineGuard) enableOfflineGuard();
  const ydir = io.ydir ?? benchstickDir();
  const cfg = loadWatchConfig(values.config ?? join(ydir, 'watch.json'));
  const all = loadProviders(values['providers-file'] ?? join(ydir, 'providers.json'));
  const wanted = values.providers ? values.providers.split(',').map((s) => s.trim()).filter(Boolean) : cfg.providers;
  let chosen: ProviderConfig[];
  if (wanted) {
    chosen = [];
    for (const id of wanted) {
      const p = all.find((x) => x.id === id);
      if (!p) {
        io.err(`Unknown provider "${id}".\n`);
        return 1;
      }
      chosen.push(p);
    }
  } else {
    chosen = all.filter((p) => !p.local && p.apiKeyEnv !== null && !!io.env[p.apiKeyEnv]);
  }
  if (chosen.length === 0) {
    io.err(`No provider to check: set an API key (see \`${C} providers\`) or pass --providers.\n`);
    return 1;
  }

  const transport = io.transport ? io.transport() : createFetchTransport();
  const snapFile = join(ydir, 'known-models.json');
  const snap = loadSnapshot(snapFile);
  const now = (io.now ?? (() => new Date()))().toISOString();
  const diffs: ProviderDiff[] = [];
  const errors: Array<{ provider: string; error: string }> = [];
  for (const p of chosen) {
    try {
      const models = await listModels(p, transport, io.env);
      diffs.push(diffModels(snap, p.id, models, cfg));
      snap.providers[p.id] = { checkedAt: now, models };
    } catch (e) {
      errors.push({ provider: p.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (diffs.length > 0) saveJson(snapFile, snap);
  const added = diffs.filter((d) => d.added.length > 0);
  if (added.length > 0) {
    const alertsFile = join(ydir, 'alerts.json');
    saveJson(alertsFile, [...readAlerts(alertsFile), ...added.map((d) => ({ at: now, provider: d.provider, added: d.added }))].slice(-200));
  }
  const plan = planRerun(diffs, cfg, C);

  if (values.json) io.out(JSON.stringify({ checkedAt: now, diffs, errors, rerun: plan }, null, 2) + '\n');
  else {
    for (const d of diffs) {
      if (d.firstCheck) io.out(`${d.provider}: first check, recorded ${d.total} model(s). Later checks report what is new.\n`);
      else if (d.added.length === 0) io.out(`${d.provider}: nothing new (${d.total} model(s)).\n`);
      else io.out(`${d.provider}: NEW ${d.added.join(', ')}\n`);
      if (d.removed.length) io.out(`${d.provider}: no longer listed: ${d.removed.join(', ')}\n`);
    }
    for (const e of errors) io.err(`${e.provider}: not checked (${e.error})\n`);
    if (plan) {
      io.out(
        `To compare the new model(s) with your baseline on your own tasks:\n  ${plan.command}\n` +
          `  (add --dry-run first to see the estimate; a model with no price needs one in ~/${BRAND.homeDirName}/prices.json)\n`,
      );
    }
  }

  if (values.rerun && plan) {
    if (!cfg.rerun.enabled) {
      io.err('--rerun ignored: set "rerun": {"enabled": true, "baseline": [...], "budgetUsd": N} in watch.json to allow automatic re-runs.\n');
    } else if (cfg.rerun.baseline.length === 0) {
      io.err('--rerun ignored: watch.json rerun.baseline is empty (the setups to compare the new model with).\n');
    } else {
      const args = ['run', '--setups', plan.setups.join(','), '--budget', String(plan.budgetUsd), '--runs', String(plan.runs)];
      io.out(`Re-running your approved tasks (hard budget $${plan.budgetUsd})...\n`);
      const replayIo: ReplayIo = { out: io.out, err: io.err, env: io.env, ...(io.ydir && { ydir: io.ydir }) };
      const code = io.replay ? await io.replay(args) : await runReplayCommand(args, replayIo);
      if (code !== 0) return code;
    }
  }
  return errors.length > 0 && diffs.length === 0 ? 1 : 0;
}
