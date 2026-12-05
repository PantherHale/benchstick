/**
 * Runs in a CHILD node process spawned by test/privacy/offline.test.ts, so the
 * global patches from enableOfflineGuard() never leak into other tests.
 *
 * It never talks to anything but 127.0.0.1 on a port it just verified is
 * closed (and only BEFORE the guard is on, to prove nothing is blocked yet).
 * Prints one JSON object on the last stdout line.
 */
import net, { connect as namedNetConnect } from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns, { lookup as namedDnsLookup } from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http, { request as namedHttpRequest } from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import childProcess, { spawn as namedSpawn } from 'node:child_process';
import { assertNoNetwork, enableOfflineGuard, isOfflineGuardEnabled } from '../../src/privacy/offline.ts';

type Outcome = 'blocked' | 'allowed' | `other: ${string}`;

function classify(e: unknown): Outcome {
  const err = e as { name?: string; message?: string; cause?: unknown } | null;
  if (err?.name === 'OfflineViolationError') return 'blocked';
  const cause = err?.cause as { name?: string } | undefined;
  if (cause?.name === 'OfflineViolationError') return 'blocked';
  return `other: ${err?.name}: ${err?.message}`;
}

async function attempt(fn: () => unknown): Promise<Outcome> {
  try {
    await fn();
    return 'allowed';
  } catch (e) {
    return classify(e);
  }
}

/** For APIs that report failure through an 'error' event rather than a throw. */
function eventOutcome(emitter: { on(ev: 'error', cb: (e: Error) => void): unknown; destroy?: () => void }): Promise<Outcome> {
  return new Promise((resolve) => {
    emitter.on('error', (e) => resolve(classify(e)));
    setTimeout(() => {
      emitter.destroy?.();
      resolve('allowed');
    }, 1000);
  });
}

async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

const port = await closedPort();
const local = `http://127.0.0.1:${port}/`;
const result: { before: Record<string, string>; after: Record<string, Outcome>; enabledBefore: boolean; enabledAfter: boolean; assertBefore: string; assertAfter: string } = {
  before: {},
  after: {},
  enabledBefore: isOfflineGuardEnabled(),
  enabledAfter: false,
  assertBefore: '',
  assertAfter: '',
};

result.assertBefore = await attempt(() => assertNoNetwork());

// ---- BEFORE: everything works normally (talks only to a closed local port) ----
result.before['net.connect'] = await new Promise<string>((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port });
  s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  s.on('connect', () => {
    s.destroy();
    resolve('connected');
  });
});
result.before['http.get'] = await new Promise<string>((resolve) => {
  const req = http.get(local);
  req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  req.on('response', () => resolve('response'));
});
result.before['fetch'] = await fetch(local).then(
  () => 'response',
  (e: Error & { cause?: NodeJS.ErrnoException }) => e.cause?.code ?? e.message,
);
result.before['dns.lookup(localhost)'] = await new Promise<string>((resolve) => {
  dns.lookup('localhost', (err) => resolve(err ? `error ${err.code}` : 'ok'));
});
result.before['spawnSync'] = String(childProcess.spawnSync(process.execPath, ['-e', '0']).status);

// References captured BEFORE the guard (documented limitation; most still end in Socket.prototype.connect).
const capturedHttpGet = http.get;

// ---- ENABLE ----
enableOfflineGuard();
result.enabledAfter = isOfflineGuardEnabled();
result.assertAfter = await attempt(() => assertNoNetwork());
const A = result.after;

A['fetch'] = await attempt(() => fetch(local));
A['globalThis.fetch'] = await attempt(() => globalThis.fetch(local));
if (typeof (globalThis as Record<string, unknown>)['WebSocket'] === 'function') {
  A['new WebSocket'] = await attempt(() => new WebSocket(`ws://127.0.0.1:${port}/`));
}
A['net.connect'] = await attempt(() => net.connect({ host: '127.0.0.1', port }));
A['net.createConnection'] = await attempt(() => net.createConnection({ host: '127.0.0.1', port }));
A['named import net.connect'] = await attempt(() => namedNetConnect({ host: '127.0.0.1', port }));
A['new net.Socket().connect'] = await attempt(() => new net.Socket().connect({ host: '127.0.0.1', port }));
A['tls.connect'] = await attempt(() => tls.connect({ host: '127.0.0.1', port }));
A['dgram.createSocket'] = await attempt(() => dgram.createSocket('udp4'));
A['dns.lookup'] = await attempt(() => dns.lookup('example.com', () => {}));
A['named import dns.lookup'] = await attempt(() => namedDnsLookup('example.com', () => {}));
A['dns.resolve4'] = await attempt(() => dns.resolve4('example.com', () => {}));
A['dns.promises.lookup'] = await attempt(() => dns.promises.lookup('example.com'));
A['dns/promises.resolveTxt'] = await attempt(() => dnsPromises.resolveTxt('example.com'));
A['new dns.Resolver().resolve'] = await attempt(() => new dns.Resolver().resolve('example.com', () => {}));
A['http.get'] = await attempt(() => http.get(local));
A['http.request'] = await attempt(() => http.request(local));
A['named import http.request'] = await attempt(() => namedHttpRequest(local));
A['https.get'] = await attempt(() => https.get(`https://127.0.0.1:${port}/`));
A['https.request'] = await attempt(() => https.request(`https://127.0.0.1:${port}/`));
A['http2.connect'] = await attempt(() => http2.connect(`http://127.0.0.1:${port}`));
A['child_process.spawn'] = await attempt(() => childProcess.spawn('curl', ['https://example.com']));
A['named import spawn'] = await attempt(() => namedSpawn('curl', ['https://example.com']));
A['child_process.spawnSync'] = await attempt(() => childProcess.spawnSync(process.execPath, ['-e', '0']));
A['child_process.exec'] = await attempt(() => childProcess.exec('curl https://example.com'));
A['child_process.execSync'] = await attempt(() => childProcess.execSync('true'));
A['child_process.execFile'] = await attempt(() => childProcess.execFile('curl', ['https://example.com']));
A['child_process.execFileSync'] = await attempt(() => childProcess.execFileSync('true'));
A['child_process.fork'] = await attempt(() => childProcess.fork('/nonexistent.js'));

// Captured-before reference: either throws synchronously or emits the violation as an 'error'.
A['captured http.get (pre-guard reference)'] = await (async (): Promise<Outcome> => {
  try {
    const req = capturedHttpGet(local);
    return await eventOutcome(req);
  } catch (e) {
    return classify(e);
  }
})();

console.log(JSON.stringify(result));
process.exit(0);
