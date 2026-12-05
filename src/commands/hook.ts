/**
 * `benchstick hook enable|disable|status|record` — the optional end-of-task
 * hook (see src/hooks/record.ts). Offline: switches the guard on first.
 *
 * `record` is what Claude Code runs; it reads the hook payload on stdin, is a
 * no-op until you run `benchstick hook enable`, prints nothing, and always
 * exits 0 so it cannot block Claude Code.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { hookConfigPath, readHookConfig, recentHookEvents, recordHook, writeHookConfig } from '../hooks/record.ts';
import { benchstickHome } from '../scan.ts';

export interface HookIo {
  out: (s: string) => void;
  err: (s: string) => void;
  readStdin: () => string;
  home?: string;
  now?: () => Date;
  skipOfflineGuard?: boolean;
}

const MAX_STDIN = 1024 * 1024;

const USAGE = `benchstick hook enable     record each Claude Code task into Benchstick's database when it ends
benchstick hook disable    stop recording (the plugin's hook then does nothing)
benchstick hook status     on/off and the last recorded events
benchstick hook record     what the plugin hook runs (reads Claude Code's payload on stdin)
`;

const defaultIo = (): HookIo => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  readStdin: () => {
    if (process.stdin.isTTY) return '';
    const buf = readFileSync(0);
    return buf.subarray(0, MAX_STDIN).toString('utf8');
  },
});

export async function runHookCommand(argv: string[], io: HookIo = defaultIo()): Promise<number> {
  if (!io.skipOfflineGuard) enableOfflineGuard();
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { db: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  const sub = positionals[1];
  const home = io.home ?? benchstickHome();
  if (values.help || !sub) {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  if (sub === 'record') {
    try {
      recordHook(io.readStdin(), { home, ...(values.db !== undefined && { dbPath: values.db }), ...(io.now && { now: io.now }) });
    } catch {
      // recordHook never throws; belt and braces so the hook can't block Claude Code.
    }
    return 0;
  }
  if (sub === 'enable' || sub === 'disable') {
    writeHookConfig(home, { recordOutcomes: sub === 'enable' });
    io.out(
      sub === 'enable'
        ? `Recording on (${hookConfigPath(home)}). With the Benchstick plugin installed, each Claude Code session is saved to the local database when a turn or session ends. Nothing leaves this machine.\n`
        : 'Recording off. The plugin hook now does nothing.\n',
    );
    return 0;
  }
  if (sub === 'status') {
    const on = readHookConfig(home).recordOutcomes;
    io.out(`Recording: ${on ? 'on' : 'off'} (${hookConfigPath(home)})\n`);
    const ev = recentHookEvents(home);
    if (ev.length === 0) io.out('No hook events recorded yet.\n');
    for (const e of ev) io.out(`  ${e.at}  ${e.event.padEnd(10)} ${e.status}${e.tasks !== undefined ? ` (${e.tasks} task(s))` : ''}${e.detail ? `: ${e.detail}` : ''}\n`);
    return 0;
  }
  io.err(`Unknown hook command "${sub}".\n\n${USAGE}`);
  return 1;
}
