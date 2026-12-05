/**
 * `benchstick agent run` end to end with recorded-style provider responses
 * (fake transport, no sockets) and, for --offline, the real CLI in a child
 * process against a local mock server that must receive zero requests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkspace, runAgentCommand, type AgentCommandIo } from '../../src/commands/agent.ts';
import { Store } from '../../src/store/db.ts';
import { fakeTransport, FAKE_KEY, type CannedResponse } from '../helpers/fake-transport.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli.ts');

function chatCompletion(message: Record<string, unknown>, finish: string, usage = { prompt_tokens: 1000, completion_tokens: 100 }): CannedResponse {
  return { body: { id: 'chatcmpl-FAKE', model: 'grok-4.7', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], usage } };
}

function setup(): { dir: string; ws: string; home: string; db: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ys-agentcmd-'));
  const home = join(dir, 'home');
  const ws = join(dir, 'ws');
  mkdirSync(home);
  mkdirSync(ws);
  writeFileSync(join(ws, 'greet.ts'), "export const greet = () => 'helo';\n");
  return { dir, ws, home, db: join(dir, 'y.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function io(home: string, queue: CannedResponse[], env: Record<string, string> = { XAI_API_KEY: FAKE_KEY }) {
  const ft = fakeTransport(queue);
  const out: string[] = [];
  const err: string[] = [];
  const localOnlySeen: boolean[] = [];
  const o: AgentCommandIo = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    home,
    transport: ({ localOnly }) => {
      localOnlySeen.push(localOnly);
      return ft.transport;
    },
  };
  return { o, ft, out, err, localOnlySeen };
}

test('agent run: xAI model edits a file through the neutral tools; run stored without the key', async () => {
  const s = setup();
  try {
    const t = io(s.home, [
      chatCompletion(
        { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'greet.ts', old_string: "'helo'", new_string: "'hello'" }) } }] },
        'tool_calls',
      ),
      chatCompletion({ content: 'Fixed the typo.' }, 'stop'),
    ]);
    const code = await runAgentCommand(
      ['agent', 'run', '--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 'Fix the typo in greet.ts', '--db', s.db],
      t.o,
    );
    assert.equal(code, 0, t.err.join(''));
    assert.equal(readFileSync(join(s.ws, 'greet.ts'), 'utf8'), "export const greet = () => 'hello';\n");
    const text = t.out.join('');
    assert.match(text, /Stop: end_turn/);
    assert.match(text, /Turns: 2, tool calls: 1 \(0 errors\)/);
    assert.match(text, /Cost: \$0\.\d{4}/);
    assert.match(text, /Config hash: [0-9a-f]{64}/);
    assert.match(t.err.join(''), /not sandboxed/);

    // wire: same four tools offered, system prompt sent, no effort for xAI
    const body = t.ft.requests[0]?.body as { tools: Array<{ function: { name: string } }>; messages: Array<{ role: string }>; reasoning_effort?: unknown };
    assert.deepEqual(body.tools.map((x) => x.function.name).sort(), ['bash', 'edit_file', 'read_file', 'search']);
    assert.equal(body.messages[0]?.role, 'system');
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(t.localOnlySeen[0], false);

    const store = new Store(s.db);
    const runs = store.loadAgentRuns();
    store.close();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.provider, 'xai');
    assert.equal(runs[0]?.company, 'xai');
    assert.equal(runs[0]?.stopReason, 'end_turn');
    assert.ok(!readFileSync(s.db).includes(FAKE_KEY), 'API key found in the database file');
    assert.ok(!t.out.join('').includes(FAKE_KEY) && !t.err.join('').includes(FAKE_KEY));
  } finally {
    s.cleanup();
  }
});

test('agent run: same config hash for two companies with the same limits', async () => {
  const s = setup();
  try {
    const a = io(s.home, [chatCompletion({ content: 'done' }, 'stop')]);
    await runAgentCommand(['agent', 'run', '--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--no-save', '--json'], a.o);
    const b = io(s.home, [chatCompletion({ content: 'done' }, 'stop')], { OPENROUTER_API_KEY: FAKE_KEY });
    await runAgentCommand(['agent', 'run', '--model', 'openrouter:openai/gpt-6.2-sol', '--workspace', s.ws, '--task', 't', '--no-save', '--json'], b.o);
    const ra = JSON.parse(a.out.join('')) as { configHash: string; company: string };
    const rb = JSON.parse(b.out.join('')) as { configHash: string; company: string };
    assert.equal(ra.configHash, rb.configHash);
    assert.equal(rb.company, 'openai');
    const c = io(s.home, [chatCompletion({ content: 'done' }, 'stop')]);
    await runAgentCommand(['agent', 'run', '--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--no-save', '--json', '--max-turns', '7'], c.o);
    assert.notEqual((JSON.parse(c.out.join('')) as { configHash: string }).configHash, ra.configHash);
  } finally {
    s.cleanup();
  }
});

test('agent run: unpriced model refuses to start unless --allow-unpriced; missing key -> exit 3, no request', async () => {
  const s = setup();
  try {
    const t = io(s.home, [], { DEEPSEEK_API_KEY: FAKE_KEY });
    await assert.rejects(
      runAgentCommand(['agent', 'run', '--model', 'deepseek:deepseek-chat', '--workspace', s.ws, '--task', 't', '--no-save'], t.o),
      /deepseek-chat.*(price|prices\.json)/s,
    );
    assert.equal(t.ft.requests.length, 0);

    const u = io(s.home, [chatCompletion({ content: 'ok' }, 'stop')], { DEEPSEEK_API_KEY: FAKE_KEY });
    const code = await runAgentCommand(['agent', 'run', '--model', 'deepseek:deepseek-chat', '--workspace', s.ws, '--task', 't', '--no-save', '--allow-unpriced'], u.o);
    assert.equal(code, 0);
    assert.match(u.out.join(''), /Cost: unknown \(unpriced model\)/);

    const k = io(s.home, [], {});
    const kc = await runAgentCommand(['agent', 'run', '--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--no-save'], k.o);
    assert.equal(kc, 3);
    assert.equal(k.ft.requests.length, 0);
  } finally {
    s.cleanup();
  }
});

test('agent run: argument and workspace checks', async () => {
  const s = setup();
  try {
    const t = io(s.home, []);
    const run = (args: string[]) => runAgentCommand(['agent', 'run', ...args], t.o);
    await assert.rejects(run(['--workspace', s.ws, '--task', 't']), /--model/);
    await assert.rejects(run(['--model', 'xai:grok-4.7', '--task', 't']), /--workspace/);
    await assert.rejects(run(['--model', 'xai:grok-4.7', '--workspace', s.ws]), /exactly one of --task/);
    await assert.rejects(run(['--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--effort', 'max']), /--effort/);
    await assert.rejects(run(['--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--max-cost=-1']), /positive number/);
    await assert.rejects(run(['--model', 'nope:x', '--workspace', s.ws, '--task', 't']), /unknown provider "nope"/);
    assert.throws(() => checkWorkspace(s.home, s.home), /home folder/);
    assert.throws(() => checkWorkspace(s.dir, s.home), /home folder or contains it/);
    assert.throws(() => checkWorkspace('/', s.home), /home folder or contains it/);
    assert.throws(() => checkWorkspace(join(s.ws, 'greet.ts'), s.home), /not a directory/);
    assert.throws(() => checkWorkspace(join(s.dir, 'missing'), s.home), /does not exist/);
    assert.equal(checkWorkspace(s.ws, s.home), s.ws);
    assert.equal(t.ft.requests.length, 0);
    assert.equal(await runAgentCommand(['agent', '--help'], t.o), 0);
  } finally {
    s.cleanup();
  }
});

test('agent run --local-only is passed to the transport', async () => {
  const s = setup();
  try {
    const t = io(s.home, [{ body: { model: 'qwen3:8b', message: { role: 'assistant', content: 'ok' }, done_reason: 'stop', prompt_eval_count: 5, eval_count: 1 } }], {});
    const code = await runAgentCommand(['agent', 'run', '--model', 'ollama:qwen3:8b', '--workspace', s.ws, '--task', 't', '--no-save', '--local-only'], t.o);
    assert.equal(code, 0);
    assert.equal(t.localOnlySeen[0], true);
    assert.match(t.out.join(''), /Cost: \$0\.0000/);
  } finally {
    s.cleanup();
  }
});

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI: agent run --offline fails before any request reaches the provider', async () => {
  const s = setup();
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const providers = join(s.dir, 'providers.json');
    writeFileSync(providers, JSON.stringify([{ id: 'xai', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'XAI_API_KEY', company: 'xai' }]));
    const r = await runCli(
      ['agent', 'run', '--offline', '--model', 'xai:grok-4.7', '--workspace', s.ws, '--task', 't', '--providers-file', providers, '--db', s.db],
      { XAI_API_KEY: FAKE_KEY, BENCHSTICK_HOME: join(s.home, '.benchstick'), HOME: s.home },
    );
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /OFFLINE VIOLATION|blocked by --offline/);
    assert.ok(!r.stderr.includes(FAKE_KEY) && !r.stdout.includes(FAKE_KEY));
    assert.equal(hits, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    s.cleanup();
  }
});

test('CLI: providers / models / prices run under the offline guard', async () => {
  const s = setup();
  try {
    const env = { BENCHSTICK_HOME: join(s.home, '.benchstick'), HOME: s.home, OPENAI_API_KEY: FAKE_KEY };
    const p = await runCli(['providers'], env);
    assert.equal(p.code, 0, p.stderr);
    assert.match(p.stdout, /OPENAI_API_KEY set/);
    assert.ok(!p.stdout.includes(FAKE_KEY));
    const a = await runCli(['models', 'add', 'xai', 'grok-5'], env);
    assert.equal(a.code, 0, a.stderr);
    const l = await runCli(['models', 'list', '--provider', 'xai'], env);
    assert.match(l.stdout, /xai:grok-5\s+xai\s+user\s+UNPRICED/);
    const pr = await runCli(['prices'], env);
    assert.match(pr.stdout, /last updated/);
  } finally {
    s.cleanup();
  }
});
