import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdirSync, symlinkSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  IsolationError,
  bwrapArgs,
  detectIsolation,
  exposeForBinaries,
  planIsolation,
  seatbeltProfile,
  type IsolationRequest,
  type IsolationTools,
} from '../../src/replay/isolation.ts';
import { execFile } from '../../src/replay/exec.ts';
import { hostAllowed, parseAuthority, proxyEnv, startAllowlistProxy } from '../../src/replay/proxy.ts';
import { tempDir } from '../helpers/replay-fixtures.ts';

const req: IsolationRequest = {
  writable: ['/tmp/ys/work', '/tmp/ys/home', '/tmp/ys/tmp'],
  hide: ['/home/dev'],
  expose: ['/home/dev/.local'],
  network: 'none',
  cwd: '/tmp/ys/work',
};
const none: IsolationTools = { platform: 'linux', bwrap: null, sandboxExec: null, unshare: null };

test('bubblewrap argv: read-only root, private /tmp, home hidden, tool dirs re-exposed, writable clone, no network', () => {
  const a = bwrapArgs(req, 'bash', ['-c', 'npm test']);
  const s = a.join(' ');
  assert.ok(a.includes('--unshare-net'));
  assert.ok(a.includes('--die-with-parent'));
  assert.match(s, /--ro-bind \/ \/ .*--tmpfs \/tmp .*--tmpfs \/home\/dev --ro-bind \/home\/dev\/\.local \/home\/dev\/\.local --bind \/tmp\/ys\/work \/tmp\/ys\/work/);
  assert.deepEqual(a.slice(-4), ['--', 'bash', '-c', 'npm test']);
  assert.ok(s.indexOf('--tmpfs /home/dev') < s.indexOf('--bind /tmp/ys/work'), 'writable binds come after hides');
  const withNet = bwrapArgs({ ...req, network: 'model-api', proxyPort: 1234 }, 'claude', []);
  assert.ok(!withNet.includes('--unshare-net'), 'CLI tools keep the host network (proxy is cooperative on Linux)');
});

test('seatbelt profile: writes only to the clone; network none, or only the proxy port', () => {
  const p = seatbeltProfile(req);
  assert.match(p, /\(deny file-write\*\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/tmp\/ys\/work"\)/);
  assert.match(p, /\(deny file-read\* \(subpath "\/home\/dev"\)\)/);
  assert.match(p, /\(deny network\*\)/);
  assert.doesNotMatch(p, /network-outbound/);
  const api = seatbeltProfile({ ...req, network: 'model-api', proxyPort: 4567 });
  assert.match(api, /\(allow network-outbound \(remote ip "localhost:4567"\)\)/);
  assert.throws(() => seatbeltProfile({ ...req, network: 'model-api' }), IsolationError);
  assert.match(seatbeltProfile({ writable: ['/a"b'], hide: [], expose: [], network: 'open', cwd: '/' }), /\(subpath "\/a\\"b"\)/);
});

test('planIsolation: strong sandboxes preferred; weak only when allowed', () => {
  const bw = planIsolation({ ...none, bwrap: '/usr/bin/bwrap' }, req, { allowWeak: false });
  assert.equal(bw.kind, 'bwrap');
  assert.equal(bw.filesConfined, true);
  assert.equal(bw.wrap('bash', ['-c', 'x']).file, '/usr/bin/bwrap');
  assert.equal(planIsolation({ ...none, bwrap: '/b' }, { ...req, network: 'model-api', proxyPort: 1 }, { allowWeak: false }).network, 'proxy-cooperative');
  const mac = planIsolation({ ...none, platform: 'darwin', sandboxExec: '/usr/bin/sandbox-exec' }, { ...req, network: 'model-api', proxyPort: 9 }, { allowWeak: false });
  assert.equal(mac.network, 'proxy-enforced');
  assert.deepEqual(mac.wrap('claude', ['-p', 'x']).args.slice(0, 1), ['-p']);
  assert.throws(() => planIsolation(none, req, { allowWeak: false }), /install bubblewrap.*--allow-weak-sandbox/s);
  const un = planIsolation({ ...none, unshare: '/usr/bin/unshare' }, req, { allowWeak: true });
  assert.equal(un.kind, 'unshare-net');
  assert.equal(un.filesConfined, false);
  assert.deepEqual(un.wrap('bash', ['-c', 'x']), { file: '/usr/bin/unshare', args: ['--user', '--map-root-user', '--net', '--', 'bash', '-c', 'x'] });
  const nothing = planIsolation(none, { ...req, network: 'model-api', proxyPort: 1 }, { allowWeak: true });
  assert.equal(nothing.kind, 'none');
  assert.equal(nothing.network, 'proxy-cooperative');
});

test('detectIsolation looks on PATH; exposeForBinaries finds tool install folders under home', () => {
  const d = tempDir('ys-iso-');
  try {
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\n');
    chmodSync(join(bin, 'bwrap'), 0o755);
    assert.equal(detectIsolation({ PATH: bin }, 'linux').bwrap, join(bin, 'bwrap'));
    assert.equal(detectIsolation({ PATH: bin }, 'darwin').bwrap, null);
    assert.equal(detectIsolation({ PATH: '' }, 'linux').unshare, null);

    const home = join(d, 'home');
    mkdirSync(join(home, '.npm-global', 'lib'), { recursive: true });
    writeFileSync(join(home, '.npm-global', 'lib', 'cli.js'), '');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    symlinkSync(join(home, '.npm-global', 'lib', 'cli.js'), join(home, '.local', 'bin', 'claude'));
    assert.deepEqual(exposeForBinaries([join(home, '.local', 'bin', 'claude'), '/usr/bin/env', join(d, 'missing')], home), [join(home, '.npm-global')]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('unshare sandbox really has no network (skipped where unshare is unavailable)', async (t) => {
  const tools = detectIsolation();
  if (!tools.unshare) return t.skip('unshare not available');
  const probe = await execFile(tools.unshare, ['--user', '--map-root-user', '--net', '--', 'true'], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 10_000 });
  if (probe.exitCode !== 0) return t.skip('user namespaces not permitted here');
  // The client may close first (it only checks it can connect): ignore the resulting ECONNRESET on the server side.
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.end('hello');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const plan = planIsolation({ ...tools, bwrap: null, sandboxExec: null }, { writable: [], hide: [], expose: [], network: 'none', cwd: '/' }, { allowWeak: true });
    const cmd = `exec 3<>/dev/tcp/127.0.0.1/${port} && echo CONNECTED`;
    const outside = await execFile('bash', ['-c', cmd], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 10_000 });
    assert.match(outside.stdout, /CONNECTED/, 'control: reachable without the sandbox');
    const w = plan.wrap('bash', ['-c', cmd]);
    const inside = await execFile(w.file, w.args, { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 10_000 });
    assert.doesNotMatch(inside.stdout, /CONNECTED/);
    assert.notEqual(inside.exitCode, 0);
  } finally {
    server.close();
  }
});

test('proxy helpers: host allowlist and authority parsing', () => {
  assert.equal(hostAllowed('api.anthropic.com', ['api.anthropic.com']), true);
  assert.equal(hostAllowed('API.Anthropic.com.', ['api.anthropic.com']), true);
  assert.equal(hostAllowed('evil-api.anthropic.com', ['api.anthropic.com']), false);
  assert.equal(hostAllowed('a.googleapis.com', ['*.googleapis.com']), true);
  assert.equal(hostAllowed('googleapis.com', ['*.googleapis.com']), false);
  assert.equal(hostAllowed('googleapis.com.evil.io', ['*.googleapis.com']), false);
  assert.deepEqual(parseAuthority('api.openai.com:443'), { host: 'api.openai.com', port: 443 });
  assert.deepEqual(parseAuthority('[::1]:8443'), { host: '::1', port: 8443 });
  assert.equal(parseAuthority('nohost'), null);
  assert.equal(parseAuthority('x:99999'), null);
  const e = proxyEnv(5555);
  assert.equal(e['HTTPS_PROXY'], 'http://127.0.0.1:5555');
  assert.equal(e['https_proxy'], 'http://127.0.0.1:5555');
  assert.equal(e['NODE_USE_ENV_PROXY'], '1');
});

function rawRequest(port: number, head: string): Promise<{ status: string; socket: net.Socket; rest: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(head));
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end >= 0) {
        s.removeAllListeners('data');
        resolve({ status: buf.split('\r\n')[0] ?? '', socket: s, rest: buf.slice(end + 4) });
      }
    });
    s.on('error', reject);
  });
}

test('allowlist proxy tunnels the model API and refuses (and records) everything else', async () => {
  const upstream = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d.toString()}`)));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upPort = (upstream.address() as net.AddressInfo).port;
  const proxy = await startAllowlistProxy({ hosts: ['api.anthropic.com'], resolveUpstream: () => ({ host: '127.0.0.1', port: upPort }) });
  try {
    const ok = await rawRequest(proxy.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
    assert.match(ok.status, /200/);
    const echoed = await new Promise<string>((r) => {
      ok.socket.once('data', (d) => r(d.toString()));
      ok.socket.write('ping');
    });
    assert.equal(echoed, 'echo:ping');
    ok.socket.destroy();

    const bad = await rawRequest(proxy.port, 'CONNECT evil.example.com:443 HTTP/1.1\r\n\r\n');
    assert.match(bad.status, /403/);
    bad.socket.destroy();
    const port80 = await rawRequest(proxy.port, 'CONNECT api.anthropic.com:80 HTTP/1.1\r\n\r\n');
    assert.match(port80.status, /403/);
    port80.socket.destroy();
    const plain = await rawRequest(proxy.port, 'GET http://registry.npmjs.org/left-pad HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n');
    assert.match(plain.status, /403/);
    plain.socket.destroy();

    assert.deepEqual(proxy.allowed(), ['api.anthropic.com:443']);
    assert.deepEqual(proxy.blocked(), ['evil.example.com:443', 'api.anthropic.com:80', 'GET registry.npmjs.org']);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test('curl honouring HTTPS_PROXY is refused for a non-allowlisted host (skipped without curl)', async (t) => {
  const proxy = await startAllowlistProxy({ hosts: ['api.anthropic.com'] });
  try {
    const r = await execFile('curl', ['-sS', '--max-time', '5', 'https://example.invalid/'], {
      cwd: '/',
      env: { PATH: process.env['PATH'] ?? '', ...proxyEnv(proxy.port) },
      timeoutMs: 15_000,
    });
    if (r.spawnError) return t.skip('curl not installed');
    assert.notEqual(r.exitCode, 0);
    assert.deepEqual(proxy.blocked(), ['example.invalid:443']);
  } finally {
    await proxy.close();
  }
});

test('execFile: argv without a shell, timeout kills the process group, spawn errors reported', async () => {
  const r = await execFile('printf', ['%s|', 'a b', '$HOME'], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 5000 });
  assert.equal(r.stdout, 'a b|$HOME|');
  const slow = await execFile('bash', ['-c', 'sleep 30 & sleep 30'], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 200, killGraceMs: 100 });
  assert.equal(slow.timedOut, true);
  assert.ok(slow.durationMs < 5000);
  const missing = await execFile('/nonexistent/tool', [], { cwd: '/', env: {}, timeoutMs: 1000 });
  assert.ok(missing.spawnError);
  const input = await execFile('cat', [], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 5000, stdin: 'from stdin' });
  assert.equal(input.stdout, 'from stdin');
  const big = await execFile('bash', ['-c', 'head -c 5000 /dev/zero | tr "\\0" x'], { cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: 5000, maxOutputChars: 100 });
  assert.match(big.stdout, /\[truncated 4900 chars\]/);
});
