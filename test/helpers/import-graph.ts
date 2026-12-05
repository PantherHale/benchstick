/**
 * Tiny static import-graph builder for the no-network CI test: follows
 * RELATIVE imports only (`from './x.ts'`, `import './x.ts'`, `export ... from`,
 * and literal `import('./x.ts')`), distinguishing static from dynamic edges.
 * Type-only imports (`import type`) are erased at runtime and are ignored.
 * Whole-line comments are stripped first (same rule as network-scan.ts).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { stripLineComments } from './network-scan.ts';

export interface Edges {
  static: string[];
  dynamic: string[];
}

const STATIC_RE = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s*)?(['"])(\.{1,2}\/[^'"\n]+)\1/gm;
const DYNAMIC_RE = /(?<![\w$.])import\s*\(\s*(['"`])(\.{1,2}\/[^'"`\n]+)\1\s*\)/g;

function rel(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/');
}

export function importsOf(root: string, file: string): Edges {
  const abs = join(root, file);
  const code = stripLineComments(readFileSync(abs, 'utf8'));
  const out: Edges = { static: [], dynamic: [] };
  const add = (list: string[], spec: string): void => {
    const target = resolve(dirname(abs), spec);
    if (!existsSync(target)) throw new Error(`${file}: import ${spec} does not resolve`);
    list.push(rel(root, target));
  };
  // Multi-line `import { a,\n b } from '...'`: collapse newlines inside braces first.
  const flat = code.replace(/\{[^{}]*\}/g, (m) => m.replace(/\n/g, ' '));
  for (const m of flat.matchAll(STATIC_RE)) add(out.static, m[2] as string);
  for (const m of code.matchAll(DYNAMIC_RE)) add(out.dynamic, m[2] as string);
  return out;
}

/** All files reachable from `entries`. `followDynamic` decides whether import() edges count. */
export function closure(root: string, entries: string[], followDynamic: boolean): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length > 0) {
    const f = stack.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const e = importsOf(root, f);
    stack.push(...e.static);
    if (followDynamic) stack.push(...e.dynamic);
  }
  return seen;
}
