/**
 * "Same API shape": the public symbols your accepted change added or changed
 * (exported functions, classes, types, constants; their parameter counts),
 * looked up in the run's result. Regex-based and deliberately simple: it
 * reads declarations, it does not type-check. Supported: TypeScript /
 * JavaScript, Python, Go, Rust. Other files are ignored (reported as such).
 *
 * Why not text similarity: two correct solutions can share no lines; two
 * solutions with identical public API are interchangeable for the rest of
 * your code, which is what "matches what you kept" means.
 */
import type { ApiMatch, ApiSymbol } from './types.ts';

/** Count top-level comma-separated parameters in `params` (between the outer parentheses). */
export function countParams(params: string): number {
  let depth = 0;
  let count = 0;
  let any = false;
  let inStr: string | null = null;
  for (let i = 0; i < params.length; i++) {
    const c = params[i] as string;
    if (inStr) {
      if (c === '\\') i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = c;
      any = true;
      continue;
    }
    if ('([{<'.includes(c)) depth++;
    else if (')]}>'.includes(c)) {
      // "=>" inside a default value is not a closing bracket.
      if (c === '>' && params[i - 1] === '=') continue;
      depth--;
    } else if (c === ',' && depth === 0) {
      count++;
      continue;
    }
    if (!/\s/.test(c)) any = true;
  }
  if (!any) return 0;
  // trailing comma: "a, b," has two params
  const trimmed = params.trim();
  return trimmed.endsWith(',') ? count : count + 1;
}

/** Text from `open` (index of "(") to its matching ")" (exclusive), or null. */
function balanced(src: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < src.length && i < open + 4000; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

function arityAt(src: string, from: number): number | null {
  const open = src.indexOf('(', from);
  if (open === -1 || open - from > 300) return null;
  const inner = balanced(src, open);
  return inner === null ? null : countParams(inner);
}

function stripComments(src: string, lang: 'js' | 'py' | 'go' | 'rs'): string {
  if (lang === 'py') return src.replace(/^\s*#.*$/gm, '');
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/^\s*\/\/.*$/gm, '');
}

function langOf(path: string): 'js' | 'py' | 'go' | 'rs' | null {
  if (/\.[cm]?[jt]sx?$/.test(path)) return 'js';
  if (path.endsWith('.py')) return 'py';
  if (path.endsWith('.go')) return 'go';
  if (path.endsWith('.rs')) return 'rs';
  return null;
}

export function supportedForApi(path: string): boolean {
  return langOf(path) !== null;
}

export function extractApi(file: string, source: string): ApiSymbol[] {
  const lang = langOf(file);
  if (!lang) return [];
  const src = stripComments(source, lang);
  const out: ApiSymbol[] = [];
  const push = (name: string, kind: ApiSymbol['kind'], arity: number | null): void => {
    if (!out.some((s) => s.name === name && s.kind === kind)) out.push({ file, name, kind, arity });
  };
  if (lang === 'js') {
    for (const m of src.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^(]*>)?/gm)) {
      push(m[1] ?? 'default', 'function', arityAt(src, (m.index ?? 0) + m[0].length));
    }
    for (const m of src.matchAll(/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm)) push(m[1] as string, 'class', null);
    for (const m of src.matchAll(/^\s*export\s+(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm)) push(m[1] as string, 'type', null);
    for (const m of src.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(async\s+)?(\((?:[^()]|\([^()]*\))*\)\s*(?::[^=;]+)?=>|function\b|[A-Za-z_$][\w$]*\s*=>)?/gm)) {
      const name = m[1] as string;
      if (m[3]) {
        const at = (m.index ?? 0) + m[0].length - m[3].length;
        const arrowSingle = /^[A-Za-z_$][\w$]*\s*=>/.test(m[3]);
        push(name, 'function', arrowSingle ? 1 : arityAt(src, at));
      } else push(name, 'const', null);
    }
    for (const m of src.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
      for (const part of (m[1] as string).split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name) && !out.some((s) => s.name === name)) push(name, 'const', null);
      }
    }
  } else if (lang === 'py') {
    for (const m of src.matchAll(/^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm)) {
      const a = arityAt(src, (m.index ?? 0) + m[0].length - 1);
      push(m[1] as string, 'function', a);
    }
    for (const m of src.matchAll(/^class\s+([A-Za-z]\w*)/gm)) push(m[1] as string, 'class', null);
    for (const m of src.matchAll(/^ {4}(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm)) {
      const a = arityAt(src, (m.index ?? 0) + m[0].length - 1);
      push(m[1] as string, 'method', a === null ? null : Math.max(0, a - 1));
    }
  } else if (lang === 'go') {
    for (const m of src.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm)) {
      push(m[1] as string, /^func\s+\(/.test(m[0]) ? 'method' : 'function', arityAt(src, (m.index ?? 0) + m[0].length - 1));
    }
    for (const m of src.matchAll(/^type\s+([A-Z]\w*)\s+(struct|interface)?/gm)) push(m[1] as string, m[2] === 'struct' ? 'class' : 'type', null);
  } else {
    for (const m of src.matchAll(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^(]*>)?\s*\(/gm)) {
      const a = arityAt(src, (m.index ?? 0) + m[0].length - 1);
      const inner = balanced(src, (m.index ?? 0) + m[0].length - 1) ?? '';
      const self = /^\s*&?\s*(?:'\w+\s+)?(?:mut\s+)?self\b/.test(inner);
      push(m[1] as string, self ? 'method' : 'function', a === null ? null : self ? a - 1 : a);
    }
    for (const m of src.matchAll(/^\s*pub(?:\([^)]*\))?\s+(struct|enum|trait|type)\s+([A-Za-z_]\w*)/gm)) push(m[2] as string, m[1] === 'struct' ? 'class' : 'type', null);
  }
  return out;
}

const key = (s: ApiSymbol): string => `${s.kind}:${s.name}`;

/**
 * Symbols that are new or whose arity changed in `after` compared with
 * `before` (same file). Both maps: repo-relative path -> source (missing =
 * file absent).
 */
export function changedApi(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): ApiSymbol[] {
  const out: ApiSymbol[] = [];
  for (const [file, src] of after) {
    const old = new Map(extractApi(file, before.get(file) ?? '').map((s) => [key(s), s]));
    for (const s of extractApi(file, src)) {
      const o = old.get(key(s));
      if (!o || o.arity !== s.arity) out.push(s);
    }
  }
  return out;
}

/** Look each target symbol up in the run's files (same file first, then anywhere). */
export function matchApi(targets: readonly ApiSymbol[], runFiles: ReadonlyMap<string, string>): { score: number | null; matches: ApiMatch[] } {
  const index: ApiSymbol[] = [];
  for (const [file, src] of runFiles) index.push(...extractApi(file, src));
  const matches: ApiMatch[] = targets.map((t) => {
    const byName = index.filter((s) => s.name === t.name).sort((x, y) => Number(y.file === t.file) - Number(x.file === t.file));
    const same = byName.find((s) => s.kind === t.kind && s.arity === t.arity);
    if (same) return { symbol: t, match: 'same', foundIn: same.file };
    const kind = byName.find((s) => s.kind === t.kind);
    if (kind) return { symbol: t, match: 'arity', foundIn: kind.file };
    const any = byName[0];
    if (any) return { symbol: t, match: 'kind', foundIn: any.file };
    return { symbol: t, match: 'missing', foundIn: null };
  });
  if (matches.length === 0) return { score: null, matches };
  const pts = { same: 1, arity: 0.5, kind: 0.25, missing: 0 } as const;
  return { score: matches.reduce((a, m) => a + pts[m.match], 0) / matches.length, matches };
}
