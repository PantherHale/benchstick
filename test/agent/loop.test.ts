import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderError } from '../../src/adapters/providers/types.ts';
import type { ProviderStatePart, ToolResultPart } from '../../src/adapters/providers/types.ts';
import type { PriceEntry } from '../../src/pricing/prices.ts';
import {
  AgentConfigError,
  NEUTRAL_LIMITS,
  NEUTRAL_SYSTEM_PROMPT,
  TOOL_SPECS,
  promptHash,
  runAgent,
  toolsHash,
  withLimitOverrides,
} from '../../src/agent/index.ts';
import type { AgentEvent, RunAgentOptions } from '../../src/agent/index.ts';
import { fakeProvider, response, textResponse, toolCall, toolResponse, usage } from '../helpers/fake-provider.ts';
import type { ScriptStep } from '../helpers/fake-provider.ts';

const MODEL = 'zz-fake-model-1';
const MODEL2 = 'zz-fake-model-2';
/** $1 / M input, $10 / M output. 100k in + 10k out = $0.20 per call. */
const PRICES: readonly PriceEntry[] = [
  { provider: 'anthropic', model: MODEL, input: 1, output: 10, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, source: 'user-override' },
  { provider: 'anthropic', model: MODEL2, input: 1, output: 10, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, source: 'user-override' },
];
const CALL_USAGE = usage(100_000, 10_000);

let ws: string;
before(() => {
  ws = mkdtempSync(join(tmpdir(), 'ys-loop-'));
});
after(() => rmSync(ws, { recursive: true, force: true }));

function opts(script: ScriptStep[], o: Partial<RunAgentOptions> = {}, cfg: Parameters<typeof fakeProvider>[1] = {}) {
  const fp = fakeProvider(script, cfg);
  const full: RunAgentOptions = {
    adapter: fp.adapter,
    model: MODEL,
    task: 'Fix the bug.',
    workspace: ws,
    priceTable: PRICES,
    env: { PATH: process.env.PATH },
    retry: { sleep: async () => {}, random: () => 0 },
    ...o,
  };
  return { fp, full };
}

/** An endless supply of cheap tool-calling turns. */
const loopingCalls = (n: number, u = CALL_USAGE): ScriptStep[] =>
  Array.from({ length: n }, (_, i) => toolResponse([toolCall(`c${i}`, 'bash', { command: 'true' })], { usage: u }));

describe('full scripted run', () => {
  test('tool calls edit a real file; all results of a turn in one user message; final answer ends the run', async () => {
    writeFileSync(join(ws, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n');
    const events: AgentEvent[] = [];
    const { fp, full } = opts(
      [
        toolResponse([
          toolCall('t1', 'read_file', { path: 'app.js' }),
          toolCall('t2', 'edit_file', { path: 'app.js', old_string: 'a - b', new_string: 'a + b' }),
          toolCall('t3', 'bash', { command: 'cat app.js' }),
        ], { usage: CALL_USAGE }),
        textResponse('Fixed add() to use +.', { usage: CALL_USAGE, responseModel: 'zz-fake-model-1-2026' }),
      ],
      { onEvent: (e) => events.push(e) },
    );
    const run = await runAgent(full);

    assert.equal(readFileSync(join(ws, 'app.js'), 'utf8'), 'function add(a, b) {\n  return a + b;\n}\n');
    assert.equal(run.stopReason, 'end_turn');
    assert.equal(run.turns, 2);
    assert.equal(run.toolCalls, 3);
    assert.equal(run.toolErrors, 0);
    assert.equal(run.provider, 'fakeprov');
    assert.equal(run.company, 'fakeco');
    assert.equal(run.model, MODEL);
    assert.deepEqual(run.responseModels, ['fake-model', 'zz-fake-model-1-2026']);
    assert.equal(run.effort, 'high');
    assert.equal(run.effortApplied, 'all');
    assert.equal(run.promptHash, promptHash());
    assert.equal(run.toolsHash, toolsHash());
    assert.deepEqual(run.limits, { ...NEUTRAL_LIMITS });
    assert.match(run.id, /^[0-9a-f-]{36}$/);
    assert.match(run.taskHash, /^[0-9a-f]{64}$/);
    assert.equal(run.usage.inputTokens, 200_000);
    assert.equal(run.usage.outputTokens, 20_000);
    assert.equal(run.totalTokens, 220_000);
    assert.ok(Math.abs((run.costUsd ?? -1) - 0.4) < 1e-9, String(run.costUsd));
    assert.equal(run.providerReportedCostUsd, null);
    assert.equal(run.calls.length, 2);
    assert.deepEqual(run.warnings, []);

    // Requests: same system prompt, tools, effort; tool results in ONE user message, in order.
    assert.equal(fp.requests.length, 2);
    for (const r of fp.requests) {
      assert.equal(r.system, NEUTRAL_SYSTEM_PROMPT);
      assert.deepEqual(r.tools, TOOL_SPECS);
      assert.equal(r.effort, 'high');
      assert.equal(r.model, MODEL);
      assert.equal(r.maxOutputTokens, NEUTRAL_LIMITS.maxOutputTokensPerTurn);
    }
    const second = fp.requests[1]!.messages;
    assert.equal(second.length, 3);
    assert.deepEqual(second[0], { role: 'user', content: [{ type: 'text', text: 'Fix the bug.' }] });
    assert.equal(second[1]!.role, 'assistant');
    const results = second[2]!;
    assert.equal(results.role, 'user');
    assert.deepEqual(results.content.map((p) => (p as ToolResultPart).callId), ['t1', 't2', 't3']);
    const r3 = results.content[2] as ToolResultPart;
    assert.match(r3.content, /return a \+ b/); // bash ran after the edit
    assert.equal(r3.name, 'bash');

    assert.equal(run.transcript.length, 4);
    assert.deepEqual(events.map((e) => e.type).filter((t) => t === 'turn_start' || t === 'stop'), ['turn_start', 'turn_start', 'stop']);
  });

  test('provider_state parts go back to the adapter verbatim but are not stored', async () => {
    const state: ProviderStatePart = { type: 'provider_state', provider: 'anthropic', model: MODEL, data: { signature: 'opaque-blob-xyz', thinking: 'secret reasoning' } };
    const { fp, full } = opts([
      response([state, { type: 'text', text: 'Let me look.' }, toolCall('a', 'search', { pattern: 'nothing-here-zzz' })]),
      textResponse('Done.'),
    ]);
    const run = await runAgent(full);
    const sentBack = fp.requests[1]!.messages[1]!;
    assert.equal(sentBack.role, 'assistant');
    assert.deepEqual(sentBack.content[0], state);
    assert.equal(sentBack.content.length, 3);
    const stored = run.transcript[1]!.content[0]!;
    assert.deepEqual(stored, { type: 'provider_state', provider: 'anthropic', bytes: JSON.stringify(state.data).length });
    assert.ok(!JSON.stringify(run).includes('opaque-blob-xyz'));
    assert.ok(!JSON.stringify(run).includes('secret reasoning'));
  });

  test('bad tool arguments become error results, not crashes', async () => {
    const bad = { ...toolCall('x', 'edit_file', {}), argumentsError: 'not JSON', rawArguments: '{oops' };
    const { fp, full } = opts([toolResponse([bad, toolCall('y', 'nope', {})]), textResponse('ok')]);
    const run = await runAgent(full);
    assert.equal(run.toolErrors, 2);
    const res = fp.requests[1]!.messages[2]!.content as ToolResultPart[];
    assert.equal(res.length, 2);
    assert.ok(res.every((r) => r.isError));
  });
});

describe('stop reasons', () => {
  test('max_turns', async () => {
    const { fp, full } = opts(loopingCalls(5), { limits: withLimitOverrides({ maxTurns: 2 }) });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'max_turns');
    assert.equal(run.turns, 2);
    assert.equal(fp.requests.length, 2);
  });

  test('cost_limit: stops before a turn the remaining budget cannot cover', async () => {
    const { fp, full } = opts(loopingCalls(10), { limits: withLimitOverrides({ maxCostUsd: 0.5 }) });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'cost_limit');
    assert.equal(run.turns, 2); // 0.4 spent; another 0.2 would exceed 0.5
    assert.ok((run.costUsd ?? 0) <= 0.5);
    assert.equal(fp.requests.length, 2);
  });

  test('cost_limit when a single call blows the budget', async () => {
    const { full } = opts(loopingCalls(3, usage(0, 200_000)), { limits: withLimitOverrides({ maxCostUsd: 1 }) });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'cost_limit');
    assert.equal(run.turns, 1);
  });

  test('token_limit', async () => {
    const { full } = opts(loopingCalls(10, usage(100, 10)), { limits: withLimitOverrides({ maxTotalTokens: 150 }) });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'token_limit');
    assert.equal(run.turns, 2);
    assert.equal(run.totalTokens, 220);
  });

  test('wall_time with an injected clock', async () => {
    let t = 1_000_000;
    const slow: ScriptStep = () => {
      t += 31 * 60 * 1000;
      return toolResponse([toolCall('w', 'bash', { command: 'true' })]);
    };
    const { fp, full } = opts([slow, slow], { now: () => t });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'wall_time');
    assert.equal(run.turns, 1);
    assert.equal(fp.requests.length, 1);
    assert.ok(run.durationMs >= 31 * 60 * 1000);
  });

  test('refusal', async () => {
    const { full } = opts([textResponse('I cannot help with that.', { stopReason: 'refusal' })]);
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'refusal');
    assert.equal(run.turns, 1);
  });

  test('max_tokens without tool calls is recorded', async () => {
    const { full } = opts([textResponse('I was about to', { stopReason: 'max_tokens' })]);
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'max_tokens');
  });

  test('provider error after retries (fake sleep), no stack in the record', async () => {
    const sleeps: number[] = [];
    const err = () => new ProviderError('fakeprov', 'rate_limit', 'HTTP 429: slow down', { status: 429, retryable: true });
    const { fp, full } = opts([err(), err(), err(), err()], {
      retry: { maxRetries: 3, sleep: async (ms) => void sleeps.push(ms), random: () => 0 },
    });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'provider_error');
    assert.equal(sleeps.length, 3);
    assert.equal(fp.requests.length, 4);
    assert.equal(run.turns, 0);
    assert.deepEqual(run.error, { kind: 'rate_limit', message: '[fakeprov] HTTP 429: slow down', status: 429 });
    assert.ok(!JSON.stringify(run).includes('    at '));
  });

  test('non-retryable provider error stops immediately; a transient one is retried', async () => {
    const auth = new ProviderError('fakeprov', 'auth', 'invalid key', { status: 401 });
    const a = opts([auth]);
    const run = await runAgent(a.full);
    assert.equal(run.stopReason, 'provider_error');
    assert.equal(run.error?.kind, 'auth');
    assert.equal(a.fp.requests.length, 1);

    const transient = new ProviderError('fakeprov', 'overloaded', 'busy', { status: 529, retryable: true });
    const b = opts([transient, textResponse('done')]);
    const ok = await runAgent(b.full);
    assert.equal(ok.stopReason, 'end_turn');
    assert.equal(b.fp.requests.length, 2);
  });

  test('aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const { fp, full } = opts([textResponse('x')], { signal: ac.signal });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'aborted');
    assert.equal(fp.requests.length, 0);
  });
});

describe('cost and pricing', () => {
  test('unpriced model refuses to start, naming the model and the fix', async () => {
    const { fp, full } = opts([textResponse('x')], { model: 'mystery-model-9' });
    await assert.rejects(runAgent(full), (e: unknown) => {
      assert.ok(e instanceof AgentConfigError);
      assert.match(e.message, /mystery-model-9/);
      assert.match(e.message, /prices\.json/);
      assert.match(e.message, /cost cap/);
      return true;
    });
    assert.equal(fp.requests.length, 0);
  });

  test('allowUnpriced runs with costUsd null and a warning; cap not enforced', async () => {
    const { full } = opts(loopingCalls(3).concat([textResponse('done')]), {
      model: 'mystery-model-9',
      allowUnpriced: true,
      limits: withLimitOverrides({ maxCostUsd: 0.0001 }),
    });
    const run = await runAgent(full);
    assert.equal(run.stopReason, 'end_turn');
    assert.equal(run.costUsd, null);
    assert.match(run.warnings.join('\n'), /unpriced.*NOT enforced/);
  });

  test('local models cost 0 even when unpriced', async () => {
    const { full } = opts([textResponse('done', { usage: CALL_USAGE })], { model: 'llama-local-7b' }, { local: true, apiKeyEnv: null, id: 'ollama' });
    const run = await runAgent(full);
    assert.equal(run.costUsd, 0);
    assert.equal(run.local, true);
  });

  test('providerCostUsd is recorded as a cross-check only', async () => {
    const { full } = opts([textResponse('done', { usage: CALL_USAGE, providerCostUsd: 0.9 })]);
    const run = await runAgent(full);
    assert.ok(Math.abs((run.costUsd ?? 0) - 0.2) < 1e-9);
    assert.equal(run.providerReportedCostUsd, 0.9);
    assert.match(run.warnings.join('\n'), /differs from the price-table cost/);
  });

  test('effortApplied some / router company from model prefix', async () => {
    const { full } = opts(
      [toolResponse([toolCall('a', 'bash', { command: 'true' })], { effortApplied: false }), textResponse('done')],
      { model: `fakeco2/${MODEL}` },
      { router: true },
    );
    const run = await runAgent(full);
    assert.equal(run.effortApplied, 'some');
    assert.equal(run.company, 'fakeco2');
  });
});

describe('fairness hashes', () => {
  test('configHash is identical across models/providers with the same limits, different when limits differ', async () => {
    const a = opts([textResponse('a')]);
    const b = opts([textResponse('b')], { model: MODEL2 }, { id: 'otherprov', company: 'otherco', kind: 'google' });
    const runA = await runAgent(a.full);
    const runB = await runAgent(b.full);
    assert.notEqual(runA.provider, runB.provider);
    assert.notEqual(runA.model, runB.model);
    assert.equal(runA.configHash, runB.configHash);
    assert.equal(runA.limitsHash, runB.limitsHash);

    const c = opts([textResponse('c')], { limits: withLimitOverrides({ maxTurns: 10 }) });
    const runC = await runAgent(c.full);
    assert.notEqual(runC.configHash, runA.configHash);
    assert.equal(runC.promptHash, runA.promptHash);

    const d = opts([textResponse('d')], { effort: 'low' });
    const runD = await runAgent(d.full);
    assert.notEqual(runD.configHash, runA.configHash);
  });
});

describe('privacy', () => {
  const ANTHROPIC_SHAPED = 'sk-ant-api03-FAKEFAKEFAKEFAKE1234567890abcdefXYZ';
  const AWS_SHAPED = 'AKIAZZZZ1234567890AB';

  test('transcript redacts secrets in tool output and arguments while the model saw them raw', async () => {
    writeFileSync(join(ws, '.env.local'), `ANTHROPIC_KEY=${ANTHROPIC_SHAPED}\nAWS=${AWS_SHAPED}\n`);
    const { fp, full } = opts([
      toolResponse([
        toolCall('r', 'read_file', { path: '.env.local' }),
        toolCall('b', 'bash', { command: `echo ${AWS_SHAPED}` }),
      ]),
      textResponse(`The key is ${ANTHROPIC_SHAPED}`),
    ]);
    const run = await runAgent(full);
    const seen = JSON.stringify(fp.requests[1]!.messages);
    assert.ok(seen.includes(ANTHROPIC_SHAPED), 'model must see raw tool output');
    assert.ok(seen.includes(AWS_SHAPED));
    const stored = JSON.stringify(run);
    assert.ok(!stored.includes(ANTHROPIC_SHAPED), 'transcript must not contain the anthropic-shaped key');
    assert.ok(!stored.includes(AWS_SHAPED), 'transcript must not contain the AWS-shaped key');
    assert.match(stored, /\[REDACTED:/);
  });

  test('the API key env value never reaches bash, the model, or the run record', async () => {
    const KEY_VALUE = 'fakeprov-secret-value-0123456789';
    const OTHER = 'other-fake-token-value-987';
    const { fp, full } = opts(
      [toolResponse([toolCall('e', 'bash', { command: 'env; echo "k=$FAKEPROV_KEY"; echo "g=$MY_SERVICE_KEY"' })]), textResponse('done')],
      { env: { PATH: process.env.PATH, FAKEPROV_KEY: KEY_VALUE, MY_SERVICE_KEY: OTHER, VISIBLE_VAR: 'yes' }, keyEnvNames: ['MY_SERVICE_KEY'] },
    );
    const run = await runAgent(full);
    const seen = JSON.stringify(fp.requests);
    assert.match(seen, /VISIBLE_VAR=yes/);
    assert.ok(!seen.includes(KEY_VALUE));
    assert.ok(!seen.includes(OTHER));
    assert.ok(!JSON.stringify(run).includes(KEY_VALUE));
    assert.ok(!JSON.stringify(run).includes(OTHER));
  });

  test('bad workspace and invalid limits are config errors', async () => {
    await assert.rejects(runAgent({ ...opts([]).full, workspace: join(ws, 'missing-dir') }), AgentConfigError);
    await assert.rejects(runAgent({ ...opts([]).full, limits: { ...NEUTRAL_LIMITS, maxTurns: 0 } }), AgentConfigError);
  });
});
