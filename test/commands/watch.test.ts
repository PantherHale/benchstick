/** New-model alerts: model lists, snapshots, diffs and the opt-in re-run. Fake transport only. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { listModels, ListModelsError } from '../../src/alerts/list-models.ts';
import { DEFAULT_WATCH, diffModels, parseWatchConfig, planRerun } from '../../src/alerts/watch.ts';
import { runWatchCommand, type WatchIo } from '../../src/commands/watch.ts';
import { FAKE_KEY, fakeTransport } from '../helpers/fake-transport.ts';

const prov = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;

test('listModels: endpoint, auth header and response shape per provider kind', async () => {
  const a = fakeTransport([{ body: { data: [{ id: 'claude-b' }, { id: 'claude-a' }] } }]);
  assert.deepEqual(await listModels(prov('anthropic'), a.transport, { ANTHROPIC_API_KEY: FAKE_KEY }), ['claude-a', 'claude-b']);
  assert.equal(a.requests[0]?.url, 'https://api.anthropic.com/v1/models?limit=1000');
  assert.equal(a.requests[0]?.headers['x-api-key'], FAKE_KEY);
  assert.ok(!a.requests[0]?.url.includes(FAKE_KEY));

  const g = fakeTransport([{ body: { models: [{ name: 'models/gemini-9-pro' }] } }]);
  assert.deepEqual(await listModels(prov('google'), g.transport, { GEMINI_API_KEY: FAKE_KEY }), ['gemini-9-pro']);
  assert.equal(g.requests[0]?.headers['x-goog-api-key'], FAKE_KEY);
  assert.ok(!g.requests[0]?.url.includes(FAKE_KEY), 'key never in the URL');

  const o = fakeTransport([{ body: { data: [{ id: 'gpt-x' }] } }]);
  await listModels(prov('openai'), o.transport, { OPENAI_API_KEY: FAKE_KEY });
  assert.equal(o.requests[0]?.headers['authorization'], `Bearer ${FAKE_KEY}`);

  const l = fakeTransport([{ body: { models: [{ name: 'qwen3-coder:30b' }] } }]);
  assert.deepEqual(await listModels(prov('ollama'), l.transport, {}), ['qwen3-coder:30b']);
  assert.equal(l.requests[0]?.url, 'http://127.0.0.1:11434/api/tags');

  await assert.rejects(listModels(prov('openai'), o.transport, {}), ListModelsError);
  const bad = fakeTransport([{ status: 401, body: {} }]);
  await assert.rejects(listModels(prov('openai'), bad.transport, { OPENAI_API_KEY: 'k' }), /HTTP 401/);
});

test('diff: first check records only; later checks report new ids, filtered by include/exclude', () => {
  const cfg = parseWatchConfig({ include: '^(gpt|o\\d)', rerun: { enabled: true, baseline: ['agent:openai:gpt-5'], budgetUsd: 3 } });
  const snap = { version: 1 as const, providers: {} };
  assert.equal(diffModels(snap, 'openai', ['gpt-5'], cfg).firstCheck, true);
  const snap2 = { version: 1 as const, providers: { openai: { checkedAt: 'x', models: ['gpt-5', 'old-model'] } } };
  const d = diffModels(snap2, 'openai', ['gpt-5', 'gpt-6', 'text-embedding-9', 'dall-e-9', 'whatever'], cfg);
  assert.deepEqual(d.added, ['gpt-6']);
  const plan = planRerun([d], cfg, 'benchstick');
  assert.deepEqual(plan?.setups, ['agent:openai:gpt-5', 'agent:openai:gpt-6']);
  assert.equal(plan?.command, 'benchstick run --setups agent:openai:gpt-5,agent:openai:gpt-6 --budget 3 --runs 1');
  assert.equal(planRerun([{ ...d, added: [] }], cfg, 'c'), null);
  assert.equal(DEFAULT_WATCH.rerun.enabled, false);
  assert.throws(() => parseWatchConfig({ include: '(' }), /regular expression/);
});

function io(ydir: string, responses: unknown[][], replayCalls: string[][]): { io: WatchIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  let n = 0;
  return {
    io: {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: { OPENAI_API_KEY: FAKE_KEY },
      ydir,
      transport: () => fakeTransport([{ body: { data: (responses[n++] ?? []).map((id) => ({ id })) } }]).transport,
      now: () => new Date('2026-12-03T09:00:00Z'),
      replay: async (argv) => {
        replayCalls.push(argv);
        return 0;
      },
      skipOfflineGuard: true,
    },
    out,
    err,
  };
}

test('watch models: baseline, then alert + plan; --rerun only when enabled in watch.json too', async () => {
  const ydir = mkdtempSync(join(tmpdir(), 'cal-watch-'));
  const calls: string[][] = [];
  const first = io(ydir, [['gpt-5']], calls);
  assert.equal(await runWatchCommand(['watch', 'models', '--providers', 'openai'], first.io), 0);
  assert.match(first.out.join(''), /first check, recorded 1/);
  assert.ok(existsSync(join(ydir, 'known-models.json')));
  assert.ok(!existsSync(join(ydir, 'alerts.json')));

  const second = io(ydir, [['gpt-5', 'gpt-6']], calls);
  assert.equal(await runWatchCommand(['watch', 'models', '--providers', 'openai', '--rerun'], second.io), 0);
  assert.match(second.out.join(''), /NEW gpt-6/);
  assert.match(second.out.join(''), /benchstick run --setups agent:openai:gpt-6 --budget 5/);
  assert.match(second.err.join(''), /--rerun ignored/);
  assert.equal(calls.length, 0, 'no re-run without opt-in in watch.json');
  assert.equal(JSON.parse(readFileSync(join(ydir, 'alerts.json'), 'utf8'))[0].added[0], 'gpt-6');

  writeFileSync(join(ydir, 'watch.json'), JSON.stringify({ rerun: { enabled: true, baseline: ['agent:openai:gpt-5'], budgetUsd: 2, runs: 1 } }));
  const third = io(ydir, [['gpt-5', 'gpt-6', 'gpt-7']], calls);
  assert.equal(await runWatchCommand(['watch', 'models', '--providers', 'openai', '--rerun'], third.io), 0);
  assert.deepEqual(calls[0], ['run', '--setups', 'agent:openai:gpt-5,agent:openai:gpt-7', '--budget', '2', '--runs', '1']);
});

test('watch models: no key and no --providers -> clear error; usage without "models"', async () => {
  const ydir = mkdtempSync(join(tmpdir(), 'cal-watch-'));
  const x = io(ydir, [], []);
  x.io.env = {};
  assert.equal(await runWatchCommand(['watch', 'models'], x.io), 1);
  assert.match(x.err.join(''), /No provider to check/);
  const u = io(ydir, [], []);
  assert.equal(await runWatchCommand(['watch'], u.io), 1);
  assert.match(u.out.join(''), /never runs this on its own/);
});
