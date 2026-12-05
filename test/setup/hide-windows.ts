/**
 * Test preload (node --import). On Windows every child process the tests start
 * (git, bash, node, curl) opens a visible console window unless windowsHide is
 * set, so a test run pops up hundreds of windows. Default it on for all
 * child_process calls; an explicit windowsHide in a call still wins.
 */
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

type Fn = (...args: unknown[]) => unknown;
const NAMES = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'] as const;

const isOptions = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function withHidden(args: unknown[]): unknown[] {
  const out = [...args];
  const at = Array.isArray(out[1]) ? 2 : 1; // (cmd, args?, options?, cb?)
  if (isOptions(out[at])) out[at] = { windowsHide: true, ...out[at] };
  else if (out[at] === undefined || typeof out[at] === 'function') out.splice(at, out[at] === undefined ? 1 : 0, { windowsHide: true });
  return out;
}

if (process.platform === 'win32') {
  const mod = cp as unknown as Record<string, Fn>;
  for (const name of NAMES) {
    const original = mod[name]!;
    const wrapped: Fn & { [promisify.custom]?: Fn } = (...args) => original(...withHidden(args));
    const custom = (original as { [promisify.custom]?: Fn })[promisify.custom];
    if (custom) wrapped[promisify.custom] = (...args) => custom(...withHidden(args)); // exec/execFile promise form
    mod[name] = wrapped;
  }
  syncBuiltinESMExports();
}
