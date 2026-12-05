#!/usr/bin/env node
/**
 * Benchstick plugin launcher: finds the Benchstick engine and runs it in this
 * Node process (MCP server, hook, or any CLI command).
 *
 * Where the engine is looked for, in order:
 *   1. $BENCHSTICK_BIN: a cli.js / cli.ts file, or a Benchstick checkout or
 *      package folder (dist/cli.js, then src/cli.ts inside it);
 *   2. <plugin>/engine/dist/cli.js, bundled by `npm run build:plugin`.
 *
 * It deliberately does NOT fall back to `npx benchstick` or a `benchstick` on
 * PATH: a plugin must never download code at run time, and whatever is
 * called "benchstick" on PATH may not be this engine.
 *
 * `hook ...` never fails: if the engine is missing it exits 0 silently, so a
 * broken install can't block Claude Code.
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIN_NODE_MAJOR = 24;

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Candidate engine entry files, in priority order. */
export function engineCandidates(env, pluginRoot) {
  const out = [];
  const bin = env.BENCHSTICK_BIN;
  if (bin && bin.trim()) {
    const p = resolve(bin.trim());
    if (existsSync(p) && !isFile(p)) out.push(join(p, 'dist', 'cli.js'), join(p, 'src', 'cli.ts'));
    else out.push(p);
  }
  out.push(join(pluginRoot, 'engine', 'dist', 'cli.js'));
  return out;
}

export function findEngine(env, pluginRoot) {
  return engineCandidates(env, pluginRoot).find(isFile) ?? null;
}

export function nodeMajor(version = process.versions.node) {
  return Number(String(version).split('.')[0]);
}

/**
 * Run the engine with argv. Returns the exit code.
 * io: { err(s), importer(url) } — injectable for tests.
 */
export async function launch(argv, { env = process.env, pluginRoot, version = process.versions.node, err = (s) => process.stderr.write(s), importer = (u) => import(u) } = {}) {
  const quiet = argv[0] === 'hook';
  if (nodeMajor(version) < MIN_NODE_MAJOR) {
    if (!quiet) err(`Benchstick needs Node ${MIN_NODE_MAJOR} or newer (found ${version}). Install it from nodejs.org, then restart Claude Code.\n`);
    return quiet ? 0 : 1;
  }
  const engine = findEngine(env, pluginRoot);
  if (!engine) {
    if (!quiet) {
      err(
        'Benchstick engine not found. Either build the bundled engine (in the Benchstick repo: npm run build:plugin), ' +
          'or set BENCHSTICK_BIN to a Benchstick checkout or its cli.js.\n' +
          `Looked in: ${engineCandidates(env, pluginRoot).join(', ')}\n`,
      );
    }
    return quiet ? 0 : 1;
  }
  try {
    const mod = await importer(pathToFileURL(engine).href);
    if (typeof mod.main !== 'function') throw new Error(`${engine} does not export main()`);
    return await mod.main(argv);
  } catch (e) {
    if (quiet) return 0;
    err(`benchstick: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

const here = dirname(fileURLToPath(import.meta.url));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await launch(process.argv.slice(2), { pluginRoot: resolve(here, '..') });
}
