/**
 * OS sandbox for replay runs. Builds the argv that runs a program confined:
 *
 *   Linux, bubblewrap (`bwrap`) found:  whole file system read-only, the
 *     user's home folder hidden (empty tmpfs; only the folders holding the
 *     tool's own install are re-exposed read-only), /tmp private, writable
 *     ONLY: the throwaway clone, the run's private HOME and TMPDIR. Own PID
 *     namespace, dies with Benchstick. Network: none (`--unshare-net`) for the
 *     neutral agent's commands; host network for CLI tools (they must reach
 *     their model API), limited COOPERATIVELY via the allowlist proxy
 *     (HTTPS_PROXY), see proxy.ts.
 *   macOS, `sandbox-exec` found: same file rules as a Seatbelt profile;
 *     network: none, or ONLY the local allowlist proxy's port (enforced by
 *     the kernel, so on macOS the "model API only" rule is real).
 *     Written from Apple's profile language; NOT run here (no macOS in CI).
 *   Linux without bwrap, `unshare` found: network namespace only (no
 *     network). Files are NOT confined. Allowed only with --allow-weak-sandbox.
 *   Nothing found: no confinement. Allowed only with --allow-weak-sandbox.
 *
 * Whatever the sandbox, the clone is a separate copy (sandbox.ts) and the
 * real repository is fingerprinted before and after every run.
 *
 * Pure: builds argument lists; detection only checks PATH entries with fs.
 */
import { accessSync, constants, realpathSync } from 'node:fs';
import { delimiter, join, relative, sep } from 'node:path';
import type { IsolationKind } from './types.ts';

export interface IsolationTools {
  platform: NodeJS.Platform;
  bwrap: string | null;
  sandboxExec: string | null;
  unshare: string | null;
}

export interface IsolationRequest {
  /** Read-write: the clone, the run HOME, the run TMPDIR. */
  writable: string[];
  /** Hidden entirely (the user's real home folder). */
  hide: string[];
  /** Re-exposed read-only inside hidden folders (tool installs: ~/.local, ~/.nvm, ~/.npm-global ...). */
  expose: string[];
  /**
   * 'none': no network. 'model-api': the tool must reach its API through the
   * proxy. 'open': host network (only for the user's own --setup-command).
   */
  network: 'none' | 'model-api' | 'open';
  /** Local allowlist proxy port (network 'model-api'). */
  proxyPort?: number;
  cwd: string;
}

export interface IsolationPlan {
  kind: IsolationKind;
  /** Writes outside `writable` are impossible. */
  filesConfined: boolean;
  /** How the network rule is enforced. */
  network: 'none' | 'proxy-enforced' | 'proxy-cooperative' | 'open' | 'unrestricted';
  wrap(file: string, args: readonly string[]): { file: string; args: string[] };
  /** One line for the run record / console. */
  describe: string;
}

export class IsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IsolationError';
  }
}

function findOnPath(name: string, pathVar: string | undefined): string | null {
  for (const dir of (pathVar ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return null;
}

export function detectIsolation(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): IsolationTools {
  const path = env['PATH'];
  return {
    platform,
    bwrap: platform === 'linux' ? findOnPath('bwrap', path) : null,
    sandboxExec: platform === 'darwin' ? (findOnPath('sandbox-exec', path) ?? '/usr/bin/sandbox-exec') : null,
    unshare: platform === 'linux' ? findOnPath('unshare', path) : null,
  };
}

function isInside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !r.startsWith(sep) && r !== '..');
}

/**
 * Folders to re-expose under a hidden home so the tool binary (and the Node
 * it runs on) still work: for each binary, the first folder below home on its
 * real path (e.g. ~/.local, ~/.nvm, ~/.npm-global, ~/.bun).
 */
export function exposeForBinaries(binaries: readonly string[], home: string): string[] {
  const out = new Set<string>();
  for (const b of binaries) {
    let real: string;
    try {
      real = realpathSync(b);
    } catch {
      continue;
    }
    if (!isInside(real, home) || real === home) continue;
    const first = relative(home, real).split(sep)[0];
    if (first) out.add(join(home, first));
  }
  return [...out].sort();
}

export function bwrapArgs(req: IsolationRequest, file: string, args: readonly string[]): string[] {
  const a = ['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-uts'];
  if (req.network === 'none') a.push('--unshare-net');
  a.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  for (const h of req.hide) a.push('--tmpfs', h);
  for (const e of req.expose) a.push('--ro-bind', e, e);
  for (const w of req.writable) a.push('--bind', w, w);
  a.push('--chdir', req.cwd, '--', file, ...args);
  return a;
}

const sbString = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Seatbelt profile (macOS sandbox-exec). */
export function seatbeltProfile(req: IsolationRequest): string {
  const lines = ['(version 1)', '(allow default)', '(deny file-write*)'];
  const writable = req.writable.map((w) => `(subpath ${sbString(w)})`);
  lines.push(
    `(allow file-write* ${[
      ...writable,
      '(literal "/dev/null")',
      '(literal "/dev/zero")',
      '(literal "/dev/stdout")',
      '(literal "/dev/stderr")',
      '(regex #"^/dev/tty")',
      '(regex #"^/dev/fd/")',
    ].join(' ')})`,
  );
  for (const h of req.hide) lines.push(`(deny file-read* (subpath ${sbString(h)}))`);
  const readBack = [...req.expose, ...req.writable];
  if (req.hide.length > 0 && readBack.length > 0) lines.push(`(allow file-read* ${readBack.map((p) => `(subpath ${sbString(p)})`).join(' ')})`);
  if (req.network === 'open') return lines.join('\n') + '\n';
  lines.push('(deny network*)');
  lines.push('(allow network* (local unix))');
  if (req.network === 'model-api') {
    if (!req.proxyPort) throw new IsolationError('network "model-api" needs the allowlist proxy port');
    lines.push(`(allow network-outbound (remote ip "localhost:${req.proxyPort}"))`);
  }
  return lines.join('\n') + '\n';
}

export interface PlanOptions {
  /** Accept an unshare-only or no sandbox (files NOT confined). */
  allowWeak: boolean;
}

export function planIsolation(tools: IsolationTools, req: IsolationRequest, o: PlanOptions): IsolationPlan {
  if (tools.bwrap) {
    const bwrap = tools.bwrap;
    return {
      kind: 'bwrap',
      filesConfined: true,
      network: req.network === 'none' ? 'none' : req.network === 'open' ? 'open' : 'proxy-cooperative',
      wrap: (file, args) => ({ file: bwrap, args: bwrapArgs(req, file, args) }),
      describe: `bubblewrap: read-only system, home hidden, writes only to the clone; network ${req.network === 'none' ? 'none' : req.network === 'open' ? 'open (setup command)' : 'via allowlist proxy (cooperative: programs that ignore HTTPS_PROXY are not stopped)'}`,
    };
  }
  if (tools.sandboxExec) {
    const sb = tools.sandboxExec;
    const profile = seatbeltProfile(req);
    return {
      kind: 'sandbox-exec',
      filesConfined: true,
      network: req.network === 'none' ? 'none' : req.network === 'open' ? 'open' : 'proxy-enforced',
      wrap: (file, args) => ({ file: sb, args: ['-p', profile, file, ...args] }),
      describe: `sandbox-exec: writes only to the clone, home hidden; network ${req.network === 'none' ? 'none' : 'only the local allowlist proxy'} (untested profile)`,
    };
  }
  const how = tools.platform === 'linux' ? 'install bubblewrap (e.g. `apt install bubblewrap`, `dnf install bubblewrap`)' : 'run on Linux with bubblewrap or macOS';
  if (!o.allowWeak) {
    throw new IsolationError(
      `No OS sandbox that confines file writes was found, so a replayed agent could write outside the throwaway clone. To fix: ${how}. ` +
        'To run anyway with only a separate clone, a no-network namespace where possible, and a before/after check of your repository, pass --allow-weak-sandbox.',
    );
  }
  if (tools.unshare && req.network === 'none') {
    const un = tools.unshare;
    return {
      kind: 'unshare-net',
      filesConfined: false,
      network: 'none',
      wrap: (file, args) => ({ file: un, args: ['--user', '--map-root-user', '--net', '--', file, ...args] }),
      describe: 'unshare: no network; files NOT confined (weak sandbox, allowed by --allow-weak-sandbox)',
    };
  }
  return {
    kind: 'none',
    filesConfined: false,
    network: req.network === 'model-api' ? 'proxy-cooperative' : 'unrestricted',
    wrap: (file, args) => ({ file, args: [...args] }),
    describe: 'NO OS sandbox: files not confined, network only cooperatively limited (allowed by --allow-weak-sandbox)',
  };
}
