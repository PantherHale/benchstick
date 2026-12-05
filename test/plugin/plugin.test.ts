/**
 * The Claude Code plugin in plugin/: file shapes, versions, and the launcher.
 *
 * Shapes are checked against what Claude Code 2.1.334 accepted on
 * 2026-12-02 (`claude plugin validate --strict` passed, and a `claude -p
 * "/benchstick scan" --plugin-dir plugin` run loaded the MCP server, the skill
 * and the command, and fired both hooks). The last test re-runs the real
 * validator when a `claude` binary is on PATH and is skipped otherwise.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error: plain ESM launcher without type declarations
import { engineCandidates, findEngine, launch, MIN_NODE_MAJOR, nodeMajor } from '../../plugin/scripts/benchstick.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const PLUGIN = join(ROOT, 'plugin');
const json = (p: string): Record<string, unknown> => JSON.parse(readFileSync(join(PLUGIN, p), 'utf8')) as Record<string, unknown>;

function frontmatter(md: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  assert.ok(m, 'missing frontmatter');
  return Object.fromEntries(
    m[1]!
      .split('\n')
      .map((l) => /^([a-z-]+):\s*(.*)$/.exec(l))
      .filter((x): x is RegExpExecArray => x !== null)
      .map((x) => [x[1]!, x[2]!]),
  );
}

test('plugin.json: name, version in step with package.json, declared network hosts', () => {
  const m = json('.claude-plugin/plugin.json');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  assert.equal(m['name'], 'benchstick');
  assert.equal(m['version'], pkg.version, 'bump plugin.json and package.json together');
  assert.ok(typeof m['description'] === 'string' && (m['description'] as string).length > 40);
  const hosts = (m['network'] as { hosts: string[] }).hosts;
  assert.ok(hosts.includes('api.anthropic.com') && hosts.includes('api.openai.com'));
});

test('.mcp.json starts the server through the launcher; hooks run `hook record` on Stop and SessionEnd only, with a timeout', () => {
  const mcp = json('.mcp.json') as { mcpServers: Record<string, { command: string; args: string[] }> };
  assert.deepEqual(Object.keys(mcp.mcpServers), ['benchstick']);
  assert.equal(mcp.mcpServers['benchstick']!.command, 'node');
  assert.deepEqual(mcp.mcpServers['benchstick']!.args, ['${CLAUDE_PLUGIN_ROOT}/scripts/benchstick.mjs', 'mcp']);
  const hooks = json('hooks/hooks.json') as { hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>> };
  assert.deepEqual(Object.keys(hooks.hooks).sort(), ['SessionEnd', 'Stop']);
  for (const groups of Object.values(hooks.hooks)) {
    for (const h of groups.flatMap((g) => g.hooks)) {
      assert.equal(h.type, 'command');
      assert.equal(h.command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/benchstick.mjs" hook record');
      assert.ok(h.timeout > 0 && h.timeout <= 60);
    }
  }
  assert.match(JSON.stringify(hooks), /Does nothing until you run `benchstick hook enable`/);
});

test('skill and command: frontmatter, the five tools, the confirm rule, the three subcommands', () => {
  const skill = readFileSync(join(PLUGIN, 'skills', 'benchstick', 'SKILL.md'), 'utf8');
  const fm = frontmatter(skill);
  assert.equal(fm['name'], 'benchstick');
  assert.ok((fm['description'] ?? '').length > 80 && (fm['description'] ?? '').length < 1024);
  for (const t of ['benchstick_scan', 'benchstick_compare', 'benchstick_recommend', 'benchstick_replay', 'benchstick_apply']) assert.ok(skill.includes(t), t);
  assert.match(skill, /Never pass a `confirm_token` the user has not approved/);
  assert.match(skill, /observational/);
  const cmd = readFileSync(join(PLUGIN, 'commands', 'benchstick.md'), 'utf8');
  const cfm = frontmatter(cmd);
  assert.ok(cfm['description']);
  assert.match(cfm['argument-hint'] ?? '', /scan \| report \| compare/);
  for (const s of ['**scan**', '**report**', '**compare**']) assert.ok(cmd.includes(s), s);
  assert.match(cmd, /Do not start a replay or apply from this\s+command/);
  assert.ok(readFileSync(join(PLUGIN, 'README.md'), 'utf8').split(/\s+/).length > 40);
});

test('launcher: BENCHSTICK_BIN (file or folder) wins over the bundled engine; never PATH or npx', () => {
  const root = mkdtempSync(join(tmpdir(), 'ys-launch-'));
  try {
    const plugin = join(root, 'plugin');
    assert.deepEqual(engineCandidates({}, plugin), [join(plugin, 'engine', 'dist', 'cli.js')]);
    assert.equal(findEngine({}, plugin), null);
    mkdirSync(join(plugin, 'engine', 'dist'), { recursive: true });
    writeFileSync(join(plugin, 'engine', 'dist', 'cli.js'), '');
    assert.equal(findEngine({}, plugin), join(plugin, 'engine', 'dist', 'cli.js'));
    const checkout = join(root, 'checkout');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    writeFileSync(join(checkout, 'src', 'cli.ts'), '');
    assert.equal(findEngine({ BENCHSTICK_BIN: checkout }, plugin), join(checkout, 'src', 'cli.ts'));
    assert.equal(findEngine({ BENCHSTICK_BIN: join(checkout, 'src', 'cli.ts') }, plugin), join(checkout, 'src', 'cli.ts'));
    assert.equal(findEngine({ BENCHSTICK_BIN: join(root, 'missing.js') }, plugin), join(plugin, 'engine', 'dist', 'cli.js'));
    const src = readFileSync(join(PLUGIN, 'scripts', 'benchstick.mjs'), 'utf8');
    assert.doesNotMatch(src.replace(/\/\*\*[\s\S]*?\*\//, ''), /npx|child_process|PATH/, 'no download or PATH fallback');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('launcher: old Node or a missing engine is a clear error, except for hooks, which exit 0 silently', async () => {
  const errs: string[] = [];
  const err = (s: string) => errs.push(s);
  assert.equal(nodeMajor('22.12.0'), 22);
  assert.equal(await launch(['scan'], { env: {}, pluginRoot: '/nowhere', version: '22.1.0', err }), 1);
  assert.match(errs.pop()!, new RegExp(`needs Node ${MIN_NODE_MAJOR}`));
  assert.equal(await launch(['hook', 'record'], { env: {}, pluginRoot: '/nowhere', version: '22.1.0', err }), 0);
  assert.equal(await launch(['mcp'], { env: {}, pluginRoot: '/nowhere', version: '24.0.0', err }), 1);
  assert.match(errs.pop()!, /engine not found.*build:plugin.*BENCHSTICK_BIN/s);
  assert.equal(await launch(['hook', 'record'], { env: {}, pluginRoot: '/nowhere', version: '24.0.0', err }), 0);
  assert.equal(errs.length, 0, 'hooks print nothing');
});

test('launcher: imports the engine and calls main(argv); engine crashes fail commands but not hooks', async () => {
  const env = { BENCHSTICK_BIN: join(ROOT, 'src', 'cli.ts') };
  let got: string[] | null = null;
  const fake = async () => ({ main: async (argv: string[]) => ((got = argv), 7) });
  assert.equal(await launch(['compare', '--json'], { env, pluginRoot: '/x', version: '24.1.0', importer: fake, err: () => {} }), 7);
  assert.deepEqual(got, ['compare', '--json']);
  const boom = async () => ({ main: async () => { throw new Error('boom'); } });
  const errs: string[] = [];
  assert.equal(await launch(['scan'], { env, pluginRoot: '/x', version: '24.1.0', importer: boom, err: (s: string) => errs.push(s) }), 2);
  assert.match(errs[0]!, /benchstick: boom/);
  assert.equal(await launch(['hook', 'record'], { env, pluginRoot: '/x', version: '24.1.0', importer: boom, err: () => {} }), 0);
  assert.equal(await launch(['x'], { env, pluginRoot: '/x', version: '24.1.0', importer: async () => ({}), err: () => {} }), 2);
});

test('launcher end to end: `node plugin/scripts/benchstick.mjs version` runs the engine from BENCHSTICK_BIN', () => {
  const r = spawnSync(process.execPath, [join(PLUGIN, 'scripts', 'benchstick.mjs'), 'version'], { env: { ...process.env, BENCHSTICK_BIN: ROOT }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  assert.equal(r.stdout.trim(), `benchstick ${pkg.version}`);
});

const claude = spawnSync('claude', ['--version'], { encoding: 'utf8' });
test('the real `claude plugin validate --strict` accepts the plugin', { skip: claude.status !== 0 ? 'claude CLI not installed' : false }, () => {
  const r = spawnSync('claude', ['plugin', 'validate', '--strict', PLUGIN], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Validation passed/);
});
