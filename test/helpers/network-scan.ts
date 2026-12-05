/**
 * Static "no network in scan code" scanner, used by test/no-network.test.ts.
 *
 * It is deliberately a dumb, strict text scan (no TypeScript parser): it
 * reports imports/requires of network modules and child_process, and uses of
 * fetch(, WebSocket, XMLHttpRequest, EventSource, sendBeacon, non-literal
 * dynamic import()/require(), process.getBuiltinModule(<non-literal>) and
 * process.binding/dlopen. Whole-line comments (// ... and block comments that
 * start a line) are ignored so documentation can mention the words; trailing
 * comments and string literals are NOT ignored (stricter is safer).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface NetworkViolation {
  /** Path as given (relative to the project root when scanning a tree). */
  file: string;
  line: number;
  column: number;
  /** Which rule fired, e.g. "import of 'node:http'" or "fetch(". */
  pattern: string;
  /** The offending source line, trimmed. */
  snippet: string;
}

/** Modules whose import means "this code can talk to the network" (or spawn something that can). */
export const BANNED_MODULES = [
  'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'child_process', 'cluster', 'worker_threads',
  'undici', 'axios', 'node-fetch', 'got', 'ws', 'cross-fetch', 'isomorphic-fetch',
  'superagent', 'request', 'needle', 'ky', 'socket.io-client',
];

/** Core modules that also may appear with the node: prefix. */
const CORE = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'child_process', 'cluster', 'worker_threads']);

export function isBannedSpecifier(spec: string): boolean {
  let s = spec;
  if (s.startsWith('node:')) {
    s = s.slice(5);
    const base = s.split('/')[0] ?? s;
    return CORE.has(base);
  }
  for (const m of BANNED_MODULES) {
    if (s === m || s.startsWith(m + '/')) return true;
  }
  return false;
}

interface CodePattern {
  name: string;
  re: RegExp;
}

/** Usage patterns (not imports). Each regex is global. */
const CODE_PATTERNS: CodePattern[] = [
  { name: 'fetch(', re: /(?<![\w$.])fetch\s*\(/g },
  { name: 'globalThis.fetch', re: /\b(?:globalThis|window|self|global)\s*(?:\.\s*fetch\b|\[\s*['"`]fetch['"`]\s*\])/g },
  { name: 'new WebSocket(', re: /\bnew\s+WebSocket\b/g },
  { name: 'WebSocket', re: /\bWebSocket\s*\(/g },
  { name: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/g },
  { name: 'EventSource', re: /\bEventSource\b/g },
  { name: 'navigator.sendBeacon', re: /\bsendBeacon\b/g },
  {
    name: 'dynamic import( of a non-literal',
    re: /(?<![\w$.])import\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*[,)])/g,
  },
  {
    name: 'require( of a non-literal',
    re: /(?<![\w$.])require\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*\))/g,
  },
  {
    name: 'process.getBuiltinModule( of a non-literal',
    re: /\bgetBuiltinModule\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*\))/g,
  },
  { name: 'process.binding', re: /\bprocess\s*\.\s*(?:binding|_linkedBinding|dlopen)\b/g },
];

/** Any quoted literal naming a banned module in a module-loading position. */
const LOAD_PATTERNS: RegExp[] = [
  /\bfrom\s*(['"])([^'"\n]+)\1/g, // import x from 'm' / export * from 'm'
  /\bimport\s*(['"])([^'"\n]+)\1/g, // import 'm'
  /(?<![\w$.])import\s*\(\s*(['"`])([^'"`\n]+)\1/g, // import('m')
  /(?<![\w$])require\s*\(\s*(['"`])([^'"`\n]+)\1/g, // require('m') (also createRequire(...)('m') aliases named require)
  /\bgetBuiltinModule\s*\(\s*(['"`])([^'"`\n]+)\1/g, // process.getBuiltinModule('m')
  // Any string literal that is a node:-prefixed banned core module, wherever it appears
  // (catches `const r = createRequire(...); r('node:net')`).
  /(['"`])(node:(?:http2?|https|net|tls|dgram|dns|child_process|cluster|worker_threads)(?:\/[^'"`\n]*)?)\1/g,
];

/**
 * Blank out whole-line comments, keeping line numbers and columns stable.
 * Only comments that START a line (after whitespace) are removed.
 */
export function stripLineComments(source: string): string {
  const lines = source.split('\n');
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const trimmed = line.trimStart();
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) {
        lines[i] = '';
      } else {
        lines[i] = ' '.repeat(end + 2) + line.slice(end + 2);
        inBlock = false;
      }
      continue;
    }
    if (trimmed.startsWith('//')) {
      lines[i] = '';
    } else if (trimmed.startsWith('/*')) {
      const startCol = line.length - trimmed.length;
      const end = line.indexOf('*/', startCol + 2);
      if (end === -1) {
        lines[i] = '';
        inBlock = true;
      } else {
        lines[i] = ' '.repeat(end + 2) + line.slice(end + 2);
      }
    }
  }
  return lines.join('\n');
}

function lineCol(lineStarts: number[], index: number): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] as number) <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - (lineStarts[lo] as number) + 1 };
}

/** Scan one source text. `file` is only used for reporting. */
export function scanSource(file: string, source: string): NetworkViolation[] {
  const code = stripLineComments(source);
  const originalLines = source.split('\n');
  const lineStarts = [0];
  for (let i = 0; i < code.length; i++) if (code[i] === '\n') lineStarts.push(i + 1);

  const found = new Map<string, NetworkViolation>();
  const add = (index: number, pattern: string): void => {
    const { line, column } = lineCol(lineStarts, index);
    const key = `${line}:${pattern}`;
    if (found.has(key)) return;
    found.set(key, { file, line, column, pattern, snippet: (originalLines[line - 1] ?? '').trim() });
  };

  for (const re of LOAD_PATTERNS) {
    for (const m of code.matchAll(re)) {
      const spec = m[2] as string;
      if (isBannedSpecifier(spec)) add(m.index ?? 0, `import of '${spec}'`);
    }
  }
  for (const p of CODE_PATTERNS) {
    for (const m of code.matchAll(p.re)) add(m.index ?? 0, p.name);
  }
  return [...found.values()].sort((a, b) => a.line - b.line || a.column - b.column);
}

/** All .ts files under `dir`, recursively, sorted. */
export function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) visit(p);
      else if (st.isFile() && /\.(?:ts|mts|cts|tsx)$/.test(name)) out.push(p);
    }
  };
  visit(dir);
  return out;
}

/**
 * Scan every .ts file under `<root>/<srcDir>`, skipping the allowlisted paths
 * (relative to root, forward slashes).
 */
export function scanTree(root: string, srcDir: string, allowlist: ReadonlySet<string>): { scanned: string[]; violations: NetworkViolation[] } {
  const scanned: string[] = [];
  const violations: NetworkViolation[] = [];
  for (const abs of listTsFiles(join(root, srcDir))) {
    const rel = relative(root, abs).split(sep).join('/');
    if (allowlist.has(rel)) continue;
    scanned.push(rel);
    violations.push(...scanSource(rel, readFileSync(abs, 'utf8')));
  }
  return { scanned, violations };
}

export function formatViolation(v: NetworkViolation): string {
  return `${v.file}:${v.line}:${v.column}: forbidden network/subprocess usage: ${v.pattern}\n    ${v.snippet}`;
}
