/**
 * The offline guard patches process-wide globals, so it is exercised in a
 * CHILD node process (test/helpers/offline-child.ts). node:child_process is
 * fine here: tests are not scan code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOfflineGuardEnabled, OfflineViolationError } from '../../src/privacy/offline.ts';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), '..', 'helpers', 'offline-child.ts');

interface ChildResult {
  before: Record<string, string>;
  after: Record<string, string>;
  enabledBefore: boolean;
  enabledAfter: boolean;
  assertBefore: string;
  assertAfter: string;
}

function runChild(): { result: ChildResult; stderr: string } {
  const r = spawnSync(process.execPath, [CHILD], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `child failed (status ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  return { result: JSON.parse(lines[lines.length - 1] as string) as ChildResult, stderr: r.stderr };
}

const { result, stderr } = runChild();

test('importing the guard does not enable it, and does not leak into this process', () => {
  assert.equal(isOfflineGuardEnabled(), false);
  assert.equal(result.enabledBefore, false);
  assert.match(result.assertBefore, /not enabled/);
});

test('before enabling, network and subprocess APIs are untouched', () => {
  // A connect to a closed local port fails with ECONNREFUSED — i.e. it really tried.
  assert.equal(result.before['net.connect'], 'ECONNREFUSED');
  assert.equal(result.before['http.get'], 'ECONNREFUSED');
  assert.equal(result.before['fetch'], 'ECONNREFUSED');
  assert.equal(result.before['dns.lookup(localhost)'], 'ok');
  assert.equal(result.before['spawnSync'], '0');
});

test('after enabling, every entry point throws OfflineViolationError', () => {
  assert.equal(result.enabledAfter, true);
  assert.equal(result.assertAfter, 'allowed', 'assertNoNetwork() should pass once enabled');
  const expected = [
    'fetch',
    'globalThis.fetch',
    'net.connect',
    'net.createConnection',
    'named import net.connect',
    'new net.Socket().connect',
    'tls.connect',
    'dgram.createSocket',
    'dns.lookup',
    'named import dns.lookup',
    'dns.resolve4',
    'dns.promises.lookup',
    'dns/promises.resolveTxt',
    'new dns.Resolver().resolve',
    'http.get',
    'http.request',
    'named import http.request',
    'https.get',
    'https.request',
    'http2.connect',
    'child_process.spawn',
    'named import spawn',
    'child_process.spawnSync',
    'child_process.exec',
    'child_process.execSync',
    'child_process.execFile',
    'child_process.execFileSync',
    'child_process.fork',
    'captured http.get (pre-guard reference)',
  ];
  if (typeof (globalThis as Record<string, unknown>)['WebSocket'] === 'function') expected.push('new WebSocket');
  for (const k of expected) {
    assert.equal(result.after[k], 'blocked', `${k} was not blocked: ${result.after[k]}`);
  }
});

test('violations are loud on stderr', () => {
  assert.match(stderr, /OFFLINE VIOLATION: something tried to use the network via node:net\.connect/);
});

test('OfflineViolationError carries the attempted API', () => {
  const e = new OfflineViolationError('node:http.get');
  assert.equal(e.name, 'OfflineViolationError');
  assert.equal(e.attempted, 'node:http.get');
  assert.equal(e.code, 'ERR_BENCHSTICK_OFFLINE');
  assert.ok(e instanceof Error);
});
