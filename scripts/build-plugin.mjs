#!/usr/bin/env node
/**
 * Bundle the built engine (dist/) into plugin/engine/ so the Claude Code
 * plugin is self-contained: no npm install, no download, works air-gapped.
 * Benchstick has zero runtime dependencies, so dist/ plus a package.json is
 * the whole engine.
 *
 * Run `npm run build:plugin` (it builds dist/ first).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const engine = join(root, 'plugin', 'engine');
if (!existsSync(join(dist, 'cli.js'))) {
  process.stderr.write('dist/cli.js not found: run `npm run build` first.\n');
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(root, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'));
if (manifest.version !== pkg.version) {
  process.stderr.write(`plugin.json version ${manifest.version} != package.json version ${pkg.version}; bump both together.\n`);
  process.exit(1);
}
rmSync(engine, { recursive: true, force: true });
mkdirSync(engine, { recursive: true });
cpSync(dist, join(engine, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.d.ts') && !src.endsWith('.map') });
// The Task Card schema is read at run time from ../../spec relative to dist/spec/card.js.
cpSync(join(root, 'spec'), join(engine, 'spec'), { recursive: true });
writeFileSync(
  join(engine, 'package.json'),
  JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', engines: pkg.engines, license: pkg.license }, null, 2) + '\n',
);
process.stdout.write(`Bundled engine ${pkg.version} into plugin/engine/.\n`);
