/**
 * CI guard: scan code must not be able to reach the network.
 *
 * Fails the build if any .ts file under src/ (other than the allowlisted
 * files below) imports a network module or child_process, or uses fetch/
 * WebSocket/XMLHttpRequest/EventSource/sendBeacon or a non-literal dynamic
 * import. Also fails if package.json grows runtime dependencies.
 *
 * P2 added code that MUST talk to the network (provider adapters, through the
 * single transport in src/net/http.ts) and run commands (the neutral agent's
 * bash tool). Those two files are allowlisted for the text scan, and a second
 * test checks the IMPORT GRAPH: nothing reachable from the scan/report code
 * (src/scan.ts), and nothing statically imported by the CLI, may reach them.
 * The CLI loads provider/agent commands only through literal dynamic import().
 */
import { closure, importsOf } from './helpers/import-graph.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatViolation, isBannedSpecifier, scanSource, scanTree } from './helpers/network-scan.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The ONLY files allowed to import network modules / child_process:
 * - the runtime guard that patches them,
 * - the one HTTP transport provider adapters use (blocked by --offline),
 * - the neutral agent's bash tool (subprocess; never reachable from scan).
 */
const ALLOWLIST = new Set(['src/privacy/offline.ts', 'src/net/http.ts', 'src/agent/bash.ts', 'src/replay/exec.ts', 'src/replay/proxy.ts', 'src/mcp/spawn.ts']);

/** Files that can reach the network or spawn processes, plus whole folders that are network-side. */
const NETWORK_SIDE_FILES = ['src/net/http.ts', 'src/agent/bash.ts', 'src/replay/exec.ts', 'src/replay/proxy.ts', 'src/mcp/spawn.ts'];
const NETWORK_SIDE_DIRS = ['src/net/', 'src/adapters/providers/', 'src/agent/', 'src/commands/', 'src/replay/', 'src/mcp/'];

/** Files that actually open sockets or spawn processes (P3 harvest / dry-run must not reach them). */
const ACTIVE_FILES = ['src/net/http.ts', 'src/agent/bash.ts', 'src/replay/exec.ts', 'src/replay/proxy.ts', 'src/mcp/spawn.ts'];

function networkSide(files: Iterable<string>): string[] {
  return [...files].filter((f) => NETWORK_SIDE_FILES.includes(f) || NETWORK_SIDE_DIRS.some((d) => f.startsWith(d))).sort();
}

test('scan/report code cannot reach provider adapters, the HTTP transport or the agent (import graph)', () => {
  const scan = closure(ROOT, ['src/scan.ts'], true);
  assert.ok(scan.has('src/report/html.ts') && scan.has('src/survival/git.ts'), 'scan closure looks wrong');
  assert.deepEqual(networkSide(scan), [], 'scan.ts reaches network-side code');
  const cliStatic = closure(ROOT, ['src/cli.ts'], false);
  assert.ok(cliStatic.has('src/scan.ts'), 'cli closure looks wrong');
  assert.deepEqual(networkSide(cliStatic), [], 'cli.ts statically imports network-side code; use a literal dynamic import()');
});

test('P3: harvest and the dry-run estimate cannot reach sockets or subprocesses (import graph)', () => {
  for (const entry of ['src/commands/harvest.ts', 'src/replay/harvest.ts', 'src/replay/estimate.ts', 'src/replay/setups.ts']) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach].filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/replay/runners/') || f.startsWith('src/agent/')).sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
  // Only replay runners, the sandbox and the orchestrator use the subprocess runner / proxy.
  const all = scanTree(ROOT, 'src', new Set()).scanned;
  for (const f of all) {
    const e = importsOf(ROOT, f).static;
    if (e.includes('src/replay/exec.ts') || e.includes('src/replay/proxy.ts')) {
      assert.ok(f.startsWith('src/replay/') || f.startsWith('src/commands/'), `${f} imports the replay subprocess runner or proxy`);
    }
  }
});

test('P4: grading logic, judge panel and rubric cannot reach sockets, subprocesses or the transport (import graph)', () => {
  const pure = [
    'src/grade/detect.ts', 'src/grade/config.ts', 'src/grade/history.ts', 'src/grade/api-shape.ts', 'src/grade/patch.ts', 'src/grade/rules.ts',
    'src/grade/efficiency.ts', 'src/grade/summary.ts', 'src/grade/test-output.ts', 'src/grade/judge/panel.ts', 'src/grade/judge/prompt.ts',
    'src/grade/judge/anonymize.ts', 'src/grade/judge/agreement.ts', 'src/grade/judge/company.ts', 'src/grade/visual/png.ts', 'src/grade/visual/diff.ts',
    'src/grade/visual/capture.ts', 'src/rubric/learn.ts', 'src/rubric/store.ts',
  ];
  for (const entry of pure) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach].filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/commands/')).sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
  // The grading orchestrator runs commands only through an injected Exec (type import), never by importing exec.ts.
  const grade = closure(ROOT, ['src/grade/grade.ts'], true);
  assert.ok(!grade.has('src/replay/exec.ts') && !grade.has('src/net/http.ts') && !grade.has('src/replay/proxy.ts'), 'grade.ts must get Exec and judge calls injected');
});

test('P5: rank / recommend / pareto / scoreboard / apply cannot reach sockets, subprocesses, providers or replay code (import graph)', () => {
  const entries = [
    'src/commands/recommend.ts', 'src/recommend/rank.ts', 'src/recommend/outcomes.ts', 'src/recommend/answers.ts', 'src/recommend/apply.ts',
    'src/recommend/observational.ts', 'src/report/answers-html.ts', 'src/stats/bradley-terry.ts',
  ];
  for (const entry of entries) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach]
      .filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/adapters/providers/') || f.startsWith('src/replay/') || (f.startsWith('src/commands/') && f !== entry))
      .sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
  // The report (scan closure) now includes the answers section; it must stay offline too.
  assert.ok(closure(ROOT, ['src/scan.ts'], true).has('src/recommend/rank.ts'));
});

test('P6: compare, hook, digest and dashboard cannot reach sockets, subprocesses, providers, the agent or replay code (import graph)', () => {
  for (const entry of ['src/commands/compare.ts', 'src/commands/hook.ts', 'src/hooks/record.ts', 'src/report/digest.ts', 'src/report/dashboard.ts']) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach]
      .filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/adapters/providers/') || f.startsWith('src/replay/') || f.startsWith('src/mcp/'))
      .sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
});

test('P6: the MCP server process never imports network code; it only starts child benchstick processes', () => {
  for (const entry of ['src/mcp/main.ts', 'src/mcp/protocol.ts', 'src/mcp/tools.ts', 'src/mcp/confirm.ts', 'src/mcp/jobs.ts']) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach]
      .filter((f) => f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/adapters/providers/') || f.startsWith('src/replay/') || f.startsWith('src/commands/') || f === 'src/privacy/offline.ts')
      .sort();
    assert.deepEqual(bad, [], `${entry} reaches network code (or the one-way offline guard, which would block its child processes)`);
  }
  // Only the server entry point wires in the real subprocess runner; tools get it injected.
  assert.ok(!closure(ROOT, ['src/mcp/tools.ts'], true).has('src/mcp/spawn.ts'), 'tools.ts must get the child runner injected (type import only)');
  const all = scanTree(ROOT, 'src', new Set()).scanned;
  for (const f of all) {
    if (importsOf(ROOT, f).static.includes('src/mcp/spawn.ts')) assert.ok(f.startsWith('src/mcp/'), `${f} imports the MCP subprocess runner`);
  }
  // The CLI loads the server only through a literal dynamic import.
  assert.ok(importsOf(ROOT, 'src/cli.ts').dynamic.includes('src/mcp/main.ts'));
});

test('the HTTP transport is only used by provider adapters and provider commands', () => {
  const all = scanTree(ROOT, 'src', new Set()).scanned;
  const importers = all.filter((f) => importsOf(ROOT, f).static.includes('src/net/http.ts')).sort();
  for (const f of importers) {
    assert.ok(f.startsWith('src/adapters/providers/') || f.startsWith('src/commands/'), `${f} imports the HTTP transport`);
  }
  const bashUsers = all.filter((f) => importsOf(ROOT, f).static.includes('src/agent/bash.ts'));
  for (const f of bashUsers) assert.ok(f.startsWith('src/agent/'), `${f} imports the agent bash tool`);
});

test('import-graph helper sees static, dynamic and multi-line imports, and ignores type-only ones', () => {
  const edges = importsOf(ROOT, 'src/cli.ts');
  assert.ok(edges.static.includes('src/scan.ts'));
  assert.ok(edges.static.includes('src/privacy/offline.ts'));
  assert.ok(edges.dynamic.length > 0, 'cli.ts should load provider commands with import()');
});

test('no file under src/ imports or uses network APIs (except the offline guard)', () => {
  for (const f of ALLOWLIST) assert.ok(existsSync(join(ROOT, f)), `allowlisted file ${f} must exist (stale allowlist?)`);
  const { scanned, violations } = scanTree(ROOT, 'src', ALLOWLIST);
  assert.ok(scanned.length > 0, 'scanner found no .ts files under src/ — is the path right?');
  assert.ok(scanned.includes('src/privacy/redact.ts'), 'expected src/privacy/redact.ts to be scanned');
  if (violations.length > 0) {
    assert.fail(
      `Network/subprocess usage found in scan code (${violations.length}). Benchstick promises scan never touches the network.\n` +
        violations.map(formatViolation).join('\n'),
    );
  }
});

test('package.json has zero runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
  for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
    const v = pkg[field];
    if (v === undefined) continue;
    const n = Array.isArray(v) ? v.length : Object.keys(v as object).length;
    assert.equal(n, 0, `package.json "${field}" must be empty, found: ${JSON.stringify(v)}`);
  }
});

// --- self-test: prove the scanner detects every pattern -------------------

const BAD_SAMPLES: Array<[string, string, RegExp]> = [
  ["import http from 'node:http';", 'node:http', /import of 'node:http'/],
  ["import https from 'node:https';", 'node:https', /import of 'node:https'/],
  ["import * as h2 from 'node:http2';", 'node:http2', /import of 'node:http2'/],
  ["import { connect } from 'node:net';", 'node:net', /import of 'node:net'/],
  ["import tls from 'node:tls';", 'node:tls', /import of 'node:tls'/],
  ["import dgram from 'node:dgram';", 'node:dgram', /import of 'node:dgram'/],
  ["import { lookup } from 'node:dns/promises';", 'node:dns/promises', /import of 'node:dns\/promises'/],
  ["import { lookup } from 'node:dns';", 'node:dns', /import of 'node:dns'/],
  ["import http from 'http';", 'http', /import of 'http'/],
  ['import https from "https";', 'https', /import of 'https'/],
  ["import net from 'net';", 'net', /import of 'net'/],
  ["import tls from 'tls';", 'tls', /import of 'tls'/],
  ["import dgram from 'dgram';", 'dgram', /import of 'dgram'/],
  ["import dns from 'dns';", 'dns', /import of 'dns'/],
  ["import h2 from 'http2';", 'http2', /import of 'http2'/],
  ["import { fetch } from 'undici';", 'undici', /import of 'undici'/],
  ["import axios from 'axios';", 'axios', /import of 'axios'/],
  ["import fetch from 'node-fetch';", 'node-fetch', /import of 'node-fetch'/],
  ["import got from 'got';", 'got', /import of 'got'/],
  ["import WS from 'ws';", 'ws', /import of 'ws'/],
  ["import 'node:net';", 'side-effect import', /import of 'node:net'/],
  ["export { request } from 'node:http';", 're-export', /import of 'node:http'/],
  ["const net = require('net');", 'require', /import of 'net'/],
  ["const cp = require('node:child_process');", 'require child_process', /import of 'node:child_process'/],
  ["import { spawn } from 'node:child_process';", 'child_process', /import of 'node:child_process'/],
  ["import { exec } from 'child_process';", 'bare child_process', /import of 'child_process'/],
  ["const m = await import('node:https');", 'literal dynamic import', /import of 'node:https'/],
  ["const r = createRequire(import.meta.url); r('node:net');", 'aliased require', /import of 'node:net'/],
  ["const n = process.getBuiltinModule('node:net');", 'getBuiltinModule', /import of 'node:net'/],
  ["const n = process.getBuiltinModule('net');", 'getBuiltinModule bare', /import of 'net'/],
  ['const res = await fetch(url);', 'fetch', /^fetch\($/],
  ['const res = await fetch (url);', 'fetch with space', /^fetch\($/],
  ['const f = globalThis.fetch;', 'globalThis.fetch', /globalThis\.fetch/],
  ["const f = globalThis['fetch'];", "globalThis['fetch']", /globalThis\.fetch/],
  ["const s = new WebSocket('wss://example.com');", 'WebSocket', /new WebSocket\(/],
  ['const x = new XMLHttpRequest();', 'XMLHttpRequest', /XMLHttpRequest/],
  ["const es = new EventSource('/events');", 'EventSource', /EventSource/],
  ["navigator.sendBeacon('/x', body);", 'sendBeacon', /navigator\.sendBeacon/],
  ['const mod = await import(name);', 'non-literal import', /dynamic import\( of a non-literal/],
  ['const mod = await import(`node:${n}`);', 'template import', /dynamic import\( of a non-literal/],
  ["const mod = await import('node:' + n);", 'concat import', /dynamic import\( of a non-literal/],
  ['const mod = require(name);', 'non-literal require', /require\( of a non-literal/],
  ['const mod = process.getBuiltinModule(name);', 'non-literal getBuiltinModule', /getBuiltinModule\( of a non-literal/],
  ["const b = process.binding('tcp_wrap');", 'process.binding', /process\.binding/],
];

test('self-test: the scanner flags every forbidden pattern', () => {
  for (const [src, label, expected] of BAD_SAMPLES) {
    const source = `// header comment\nconst ok = 1;\n${src}\n`;
    const v = scanSource('sample.ts', source);
    assert.ok(v.length > 0, `scanner missed ${label}: ${src}`);
    const hit = v.find((x) => expected.test(x.pattern));
    assert.ok(hit, `scanner flagged ${label} but not with the expected pattern; got ${v.map((x) => x.pattern).join(', ')}`);
    assert.equal(hit.line, 3, `wrong line reported for ${label}`);
    const msg = formatViolation(hit);
    assert.match(msg, /^sample\.ts:3:\d+: /, 'message must name file and line');
    assert.ok(msg.includes(hit.pattern), 'message must name the pattern');
  }
});

test('self-test: the scanner does not flag ordinary code', () => {
  const good = [
    "import { readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import type { Session } from '../types.ts';",
    "import { redactText } from './privacy/redact.ts';",
    "const mod = await import('./adapters/logs/claude-code.ts');",
    'const url = new URL(import.meta.url);',
    "const u = 'https://example.com/docs';",
    "if (u.protocol === 'http:') {}",
    'prefetch(cache); refetchAll(); const fetcher = makeFetcher();',
    'const fetchedAt = Date.now();',
    '// we never call fetch( here or use XMLHttpRequest',
    '/* block comment mentioning new WebSocket( and require(name) */',
    '/**',
    ' * JSDoc mentioning fetch(url) and node:http',
    ' */',
    "const nets = ['network', 'netstat'];",
    "const websocketCount = 0; const socketPath = '/tmp/x';",
  ].join('\n');
  assert.deepEqual(scanSource('good.ts', good), []);
});

test('isBannedSpecifier handles prefixes and subpaths', () => {
  assert.equal(isBannedSpecifier('node:dns/promises'), true);
  assert.equal(isBannedSpecifier('undici/types'), true);
  assert.equal(isBannedSpecifier('node:fs'), false);
  assert.equal(isBannedSpecifier('network'), false);
  assert.equal(isBannedSpecifier('gotcha'), false);
  assert.equal(isBannedSpecifier('wsx'), false);
});

test('P7: Task Card code (spec, card command) cannot reach sockets, subprocesses, providers, the agent, replay or MCP code (import graph)', () => {
  for (const entry of ['src/commands/card.ts', 'src/spec/card.ts', 'src/spec/validate.ts']) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach]
      .filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/adapters/providers/') || f.startsWith('src/replay/') || f.startsWith('src/mcp/') || (f.startsWith('src/commands/') && f !== entry))
      .sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
  assert.ok(importsOf(ROOT, 'src/cli.ts').dynamic.includes('src/commands/card.ts'));
});

test('P8: log adapters, team mode, impact, badges, leaderboard payload and watch logic cannot reach sockets or subprocesses (import graph)', () => {
  const pure = [
    'src/adapters/logs/index.ts', 'src/adapters/logs/codex.ts', 'src/adapters/logs/gemini-cli.ts', 'src/adapters/logs/aider.ts', 'src/adapters/logs/common.ts',
    'src/share/anonymous.ts', 'src/share/team.ts', 'src/share/badge.ts', 'src/share/leaderboard.ts', 'src/share/from-store.ts',
    'src/recommend/impact.ts', 'src/alerts/watch.ts', 'src/replay/variants.ts', 'src/commands/team.ts', 'src/commands/impact.ts', 'src/brand.ts',
    'src/share/suite.ts', 'src/commands/suite.ts',
  ];
  for (const entry of pure) {
    const reach = closure(ROOT, [entry], true);
    const bad = [...reach]
      .filter((f) => ACTIVE_FILES.includes(f) || f.startsWith('src/net/') || f.startsWith('src/agent/') || f.startsWith('src/adapters/providers/') || f.startsWith('src/mcp/') || f.startsWith('src/alerts/list-models') || (f.startsWith('src/commands/') && f !== entry))
      .sort();
    assert.deepEqual(bad, [], `${entry} reaches network/subprocess code`);
  }
  // The scan path now reads every tool's logs: still nothing network-side.
  const scan = closure(ROOT, ['src/scan.ts'], true);
  for (const f of ['src/adapters/logs/codex.ts', 'src/adapters/logs/gemini-cli.ts', 'src/adapters/logs/aider.ts']) assert.ok(scan.has(f), `${f} not in the scan closure`);
  // Network-capable P8 commands are only loaded on demand.
  const dyn = importsOf(ROOT, 'src/cli.ts').dynamic;
  for (const f of ['src/commands/team.ts', 'src/commands/impact.ts', 'src/commands/leaderboard.ts', 'src/commands/watch.ts']) assert.ok(dyn.includes(f), `${f} should be a dynamic import`);
  // The model-list client is only used by the watch command.
  for (const f of scanTree(ROOT, 'src', new Set()).scanned) {
    if (importsOf(ROOT, f).static.includes('src/alerts/list-models.ts')) assert.equal(f, 'src/commands/watch.ts', `${f} imports the model-list client`);
  }
});
