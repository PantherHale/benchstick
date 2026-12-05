/**
 * Offline guard: `benchstick scan --offline` (and report) promise to NEVER touch
 * the network. `enableOfflineGuard()` replaces, at runtime, every network entry
 * point of Node with a function that throws `OfflineViolationError` (and
 * prints a loud line on stderr, so a caller that swallows the error is still
 * visible).
 *
 * This file is the ONLY file under src/ allowed to import network modules and
 * child_process (it has to, to patch them). test/no-network.test.ts allowlists
 * exactly this path.
 *
 * What is patched once enabled (one-way; there is no disable):
 *  - globalThis.fetch, WebSocket, EventSource, XMLHttpRequest (when present)
 *  - node:net        Socket.prototype.connect, connect, createConnection
 *  - node:tls        connect
 *  - node:dgram      createSocket, Socket.prototype.connect/send/bind
 *  - node:dns        lookup, lookupService, resolve*, reverse (callback API,
 *                    dns.promises / node:dns/promises, and both Resolver classes)
 *  - node:http(s)    request, get (+ Agent.prototype.createConnection)
 *  - node:http2      connect
 *  - node:child_process  spawn, spawnSync, exec, execSync, execFile,
 *                    execFileSync, fork — scan never needs a subprocess, and a
 *                    subprocess (`curl`, `node -e "fetch(...)"`) would escape
 *                    every in-process patch.
 * `module.syncBuiltinESMExports()` is called afterwards so ESM named imports
 * (`import { request } from 'node:http'`) see the patched functions.
 *
 * What this CANNOT catch (be honest about it):
 *  - Native addons (.node files) doing their own socket syscalls. Benchstick has
 *    zero dependencies, so none are loaded, but the guard can't see inside one.
 *  - References captured BEFORE the guard was enabled, e.g.
 *    `const get = http.get` at module top level. Most of those still end in
 *    net.Socket.prototype.connect (patched), so they are usually still blocked,
 *    but not guaranteed (e.g. a captured dgram socket's internal handle).
 *  - worker_threads: a Worker starts a fresh JS environment with unpatched
 *    modules. (Not patched because nothing here is meant to run in workers;
 *    the static CI test is the line of defence there.)
 *  - process.binding()/internalBinding() raw handles (tcp_wrap, udp_wrap).
 *  - Sockets / servers that were already open before enabling, and listening
 *    servers (net.createServer().listen) — listening is not an outbound
 *    connection and is not blocked.
 *  - Anything outside this Node process: OS-level DNS caches, the shell that
 *    launched us, editors, etc.
 * The real guarantee is the combination of this runtime guard AND the static
 * test (no network module is even imported by scan code).
 */
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import childProcess from 'node:child_process';

export class OfflineViolationError extends Error {
  readonly code = 'ERR_BENCHSTICK_OFFLINE';
  /** The API that was called, e.g. "node:net.connect". */
  readonly attempted: string;
  constructor(attempted: string) {
    super(
      `OFFLINE VIOLATION: something tried to use the network via ${attempted} while the offline guard is on. ` +
        `Benchstick guarantees scan/report never touch the network; this is a bug — please report it.`,
    );
    this.name = 'OfflineViolationError';
    this.attempted = attempted;
  }
}

const GUARD_MARK = Symbol.for('benchstick.offlineGuard.blocker');
const ENABLED_MARK = Symbol.for('benchstick.offlineGuard.enabled');

interface PatchRecord {
  target: object;
  key: string;
  label: string;
}

const patched: PatchRecord[] = [];
let enabled = false;

function violation(label: string): OfflineViolationError {
  const err = new OfflineViolationError(label);
  try {
    process.stderr.write(`\n[benchstick] !!! ${err.message}\n`);
  } catch {
    // stderr unavailable: the thrown error is still the signal.
  }
  return err;
}

function makeBlocker(label: string): (...args: unknown[]) => never {
  // A `function` (not an arrow) so `new WebSocket(...)` also lands here and throws.
  const blocker = function blockedByOfflineGuard(): never {
    throw violation(label);
  };
  Object.defineProperty(blocker, GUARD_MARK, { value: label });
  return blocker;
}

function patch(target: object | undefined | null, key: string, label: string): void {
  if (target === undefined || target === null) return;
  const current = (target as Record<string, unknown>)[key];
  if (typeof current !== 'function') return;
  const blocker = makeBlocker(label);
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc === undefined || desc.configurable) {
    Object.defineProperty(target, key, {
      value: blocker,
      writable: true,
      configurable: true,
      enumerable: desc?.enumerable ?? true,
    });
  } else {
    (target as Record<string, unknown>)[key] = blocker; // throws if truly read-only: loud, which is what we want
  }
  patched.push({ target, key, label });
}

function patchMatching(target: object | undefined | null, test: RegExp, labelPrefix: string): void {
  if (target === undefined || target === null) return;
  for (const key of Object.getOwnPropertyNames(target)) {
    if (test.test(key)) patch(target, key, `${labelPrefix}.${key}`);
  }
}

const DNS_FN = /^(?:lookup|lookupService|resolve[A-Za-z0-9]*|reverse)$/;

/** Turn the offline guard on for the rest of the process. Idempotent; cannot be undone. */
export function enableOfflineGuard(): void {
  if (enabled) return;

  const g = globalThis as Record<string, unknown>;
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
    patch(g, name, `globalThis.${name}`);
  }
  const nav = g['navigator'] as Record<string, unknown> | undefined;
  if (nav && typeof nav === 'object') patch(nav, 'sendBeacon', 'navigator.sendBeacon');

  patch(net.Socket.prototype, 'connect', 'node:net.Socket.prototype.connect');
  patch(net, 'connect', 'node:net.connect');
  patch(net, 'createConnection', 'node:net.createConnection');

  patch(tls, 'connect', 'node:tls.connect');

  patch(dgram, 'createSocket', 'node:dgram.createSocket');
  for (const k of ['connect', 'send', 'bind']) patch(dgram.Socket.prototype, k, `node:dgram.Socket.prototype.${k}`);

  patchMatching(dns, DNS_FN, 'node:dns');
  patchMatching(dns.Resolver.prototype, DNS_FN, 'node:dns.Resolver.prototype');
  patchMatching(dns.promises, DNS_FN, 'node:dns.promises');
  if (dnsPromises !== dns.promises) patchMatching(dnsPromises, DNS_FN, 'node:dns/promises');
  patchMatching(dnsPromises.Resolver.prototype, DNS_FN, 'node:dns/promises.Resolver.prototype');

  patch(http, 'request', 'node:http.request');
  patch(http, 'get', 'node:http.get');
  patch(http.Agent.prototype, 'createConnection', 'node:http.Agent.prototype.createConnection');
  patch(https, 'request', 'node:https.request');
  patch(https, 'get', 'node:https.get');
  patch(https.Agent.prototype, 'createConnection', 'node:https.Agent.prototype.createConnection');
  patch(http2, 'connect', 'node:http2.connect');

  for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    patch(childProcess, k, `node:child_process.${k}`);
  }

  // Make `import { connect } from 'node:net'` style live bindings see the patches.
  syncBuiltinESMExports();

  enabled = true;
  Object.defineProperty(globalThis, ENABLED_MARK, { value: true, configurable: false, writable: false });
}

export function isOfflineGuardEnabled(): boolean {
  return enabled || (globalThis as Record<symbol, unknown>)[ENABLED_MARK] === true;
}

/**
 * Throws unless the guard is on AND every patched entry point is still the
 * guard's blocker (nothing re-assigned e.g. globalThis.fetch afterwards).
 * Intended for tests and for a sanity check at the start of an offline run.
 */
export function assertNoNetwork(): void {
  if (!isOfflineGuardEnabled()) {
    throw new Error('assertNoNetwork: offline guard is not enabled (call enableOfflineGuard() first)');
  }
  const broken: string[] = [];
  for (const rec of patched) {
    const fn = (rec.target as Record<string, unknown>)[rec.key];
    if (typeof fn !== 'function' || (fn as unknown as Record<symbol, unknown>)[GUARD_MARK] === undefined) {
      broken.push(rec.label);
    }
  }
  if (broken.length > 0) {
    throw new Error(`assertNoNetwork: these network entry points were un-patched after the guard was enabled: ${broken.join(', ')}`);
  }
}

/** Labels of everything the guard replaced (for tests / --offline diagnostics). */
export function guardedEntryPoints(): string[] {
  return patched.map((p) => p.label);
}
