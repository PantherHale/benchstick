/**
 * Comparing paths the way the file system does.
 *
 * Logs spell one folder several ways. On Windows, VS Code records the project
 * as `c:\Users\me\app` while the agent's tools write `C:\Users\me\app\src\a.ts`,
 * Git Bash commands use `/c/Users/me/app` and WSL `/mnt/c/Users/me/app`.
 * Windows paths are case-insensitive, so all of these are one folder; compared
 * as plain strings they become two projects, and every write looks like it went
 * outside the project.
 *
 * POSIX paths keep their case: Linux file systems are case-sensitive.
 */
import { posix } from 'node:path';

const DRIVE = /^[A-Za-z]:(?:\/|$)/;
const MSYS_DRIVE = /^\/(?:mnt\/)?([A-Za-z])(?=\/|$)/;

/** True for a drive-letter (`C:\`) or UNC (`\\server\share`) path. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/**
 * The same key for every spelling of the same path: forward slashes, `.` and
 * `..` resolved, no trailing slash. Windows paths (with Git Bash `/c/...` and
 * WSL `/mnt/c/...` read as `c:/...`) are lower case. Relative paths stay
 * relative.
 */
export function pathKey(p: string): string {
  let s = p.trim().replace(/\\/g, '/');
  const unc = /^\/\/[^/]/.test(s);
  const msys = unc ? null : MSYS_DRIVE.exec(s);
  if (msys) s = `${msys[1]}:${s.slice(msys[0].length) || '/'}`;
  const windows = unc || DRIVE.test(s);
  s = unc ? '/' + posix.normalize(s.slice(1)) : posix.normalize(s);
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return windows ? s.toLowerCase() : s;
}

/** True when `path` is `root` or inside it. */
export function isUnder(path: string, root: string): boolean {
  const p = pathKey(path);
  const r = pathKey(root);
  return p === r || p.startsWith(r.endsWith('/') ? r : r + '/');
}

/** True when `p` is absolute on any system: `/x`, `C:\x`, `\\server\share`. */
export function isAbsoluteAnywhere(p: string): boolean {
  return p.startsWith('/') || isWindowsPath(p);
}

/** How a folder is shown: the drive letter in upper case (`c:\app` becomes `C:\app`). */
export function displayPath(p: string): string {
  return p.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
}

/**
 * One spelling per folder for a set of paths: the first spelling seen of each
 * key (drive letter upper-cased). Use it before grouping by project.
 */
export function pathSpeller(): (p: string | null) => string | null {
  const spelling = new Map<string, string>();
  return (p) => {
    if (p === null) return null;
    const key = pathKey(p);
    let s = spelling.get(key);
    if (s === undefined) {
      s = displayPath(p);
      spelling.set(key, s);
    }
    return s;
  };
}

/** The last folder or file name of a path, for matching a project given by name. */
export function lastName(p: string): string {
  return p.split(/[\\/]+/).filter(Boolean).pop() ?? p;
}

/**
 * True when `path` is the project the user named: the same path, or the same
 * last folder name (`--project myapp`). Windows paths compare without case.
 */
export function sameProject(path: string | null | undefined, project: string): boolean {
  if (!path) return false;
  if (pathKey(path) === pathKey(project)) return true;
  const a = lastName(path);
  return isWindowsPath(path) ? a.toLowerCase() === project.toLowerCase() : a === project;
}
