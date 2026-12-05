/**
 * End to end: the real `benchstick mcp` process over stdio, with real child
 * `benchstick` processes, on the fake Claude Code logs. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const LOGS = join(ROOT, 'test', 'fixtures', 'claude-code', 'projects');

test('benchstick mcp: initialize, list, scan, compare, recommend and a refused replay, stdout carries only JSON-RPC', { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'ys-mcp-e2e-'));
  const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'mcp', '--max-budget', '3'], {
    env: { ...process.env, BENCHSTICK_HOME: home, HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages: Array<Record<string, unknown>> = [];
  const raw: string[] = [];
  const waiters = new Map<number, (m: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on('line', (l) => {
    raw.push(l);
    const m = JSON.parse(l) as Record<string, unknown>;
    messages.push(m);
    waiters.get(m['id'] as number)?.(m);
  });
  let stderr = '';
  child.stderr.on('data', (b) => (stderr += String(b)));
  let next = 1;
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = next++;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name: string, args: Record<string, unknown>) => (await rpc('tools/call', { name, arguments: args }))['result'] as { content: Array<{ text: string }>; isError?: boolean };
  try {
    const init = (await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }))['result'] as Record<string, unknown>;
    assert.equal(init['protocolVersion'], '2025-11-25');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = (await rpc('tools/list'))['result'] as { tools: Array<{ name: string }> };
    assert.equal(list.tools.length, 5);

    const scan = await call('benchstick_scan', { logs_dir: LOGS, skip_survival: true });
    assert.equal(scan.isError, undefined, scan.content[0]!.text);
    assert.match(scan.content[0]!.text, /Scanned \d+ log file\(s\)/);
    assert.match(scan.content[0]!.text, /claude-code \+ claude-sonnet-4-5/);

    const cmp = await call('benchstick_compare', { project: 'acme-app' });
    assert.match(cmp.content[0]!.text, /From your logs \(observational\)/);
    assert.match(cmp.content[0]!.text, /From graded replays \(controlled\):\n {2}none yet/);

    const rec = await call('benchstick_recommend', {});
    assert.match(rec.content[0]!.text, /No recommendation yet/);

    const big = await call('benchstick_replay', { setups: ['claude-code:claude-opus-5-5'], budget_usd: 5 });
    assert.equal(big.isError, true);
    assert.match(big.content[0]!.text, /limit of \$3/);
    const none = await call('benchstick_replay', { setups: ['claude-code:claude-opus-5-5'], budget_usd: 1 });
    assert.equal(none.isError, true);
    assert.match(none.content[0]!.text, /No approved tasks/);

    const apply = await call('benchstick_apply', {});
    assert.match(apply.content[0]!.text, /No graded replay runs yet/);

    for (const l of raw) assert.equal((JSON.parse(l) as { jsonrpc: string }).jsonrpc, '2.0');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
    rmSync(home, { recursive: true, force: true });
  }
  assert.doesNotMatch(stderr, /OFFLINE VIOLATION/);
});
