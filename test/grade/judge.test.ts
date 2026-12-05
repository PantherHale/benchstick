import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import { krippendorffAlpha, plurality } from '../../src/grade/judge/agreement.ts';
import { anonymizePatch } from '../../src/grade/judge/anonymize.ts';
import { effectiveCompany, inferCompany, judgeSpec } from '../../src/grade/judge/company.ts';
import { eligibleJudges, estimatePanel, judgeTask, pairsForTask, winRates, type JudgeCall, type JudgeableRun, type PanelOptions, type PanelState } from '../../src/grade/judge/panel.ts';
import { buildJudgePrompt, firstJsonObject, mapBack, parseJudgment, readWinner } from '../../src/grade/judge/prompt.ts';
import { judgeStats } from '../../src/grade/summary.ts';
import type { JudgeOverride, JudgeSpec } from '../../src/grade/types.ts';
import type { ReplayRun, SetupSpec } from '../../src/replay/types.ts';

const prov = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;

test('company: hosted providers know it; local / router models are inferred (and marked guessed)', () => {
  assert.deepEqual(effectiveCompany('openai', 'gpt-x'), { company: 'openai', guessed: false });
  assert.deepEqual(effectiveCompany('local', 'gpt-oss:20b'), { company: 'openai', guessed: true });
  assert.deepEqual(effectiveCompany('local', 'qwen3-coder:30b'), { company: 'alibaba', guessed: true });
  assert.deepEqual(effectiveCompany('local', 'gemma3:27b'), { company: 'google', guessed: true });
  assert.deepEqual(effectiveCompany('local', 'mystery-7b'), { company: 'unknown', guessed: true });
  assert.deepEqual(effectiveCompany('local', 'mystery-7b', 'Acme'), { company: 'acme', guessed: false });
  assert.equal(inferCompany('o3-mini'), 'openai');
  assert.equal(inferCompany('devstral-small'), 'mistral');
  const j = judgeSpec(prov('openrouter'), 'anthropic/claude-x');
  assert.equal(j.company, 'anthropic');
  assert.equal(j.companyGuessed, false);
  const pinned = judgeSpec(prov('ollama'), 'my-model', [{ provider: 'ollama', model: 'my-model', company: 'meta', addedAt: '' }]);
  assert.equal(pinned.company, 'meta');
  assert.equal(pinned.local, true);
});

test('anonymize: brands, attribution lines and secrets removed; size capped', () => {
  const p = [
    'diff --git a/a.ts b/a.ts',
    '+// written by Claude Code (Opus) for you',
    '+Co-Authored-By: Claude <noreply@anthropic.com>',
    '+// 🤖 Generated with Codex',
    '+const key = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";',
    '+const model = "gpt-6.2" // via OpenAI or Gemini',
  ].join('\n');
  const a = anonymizePatch(p);
  assert.doesNotMatch(a.text, /claude|opus|anthropic|codex|openai|gemini|gpt-6/i);
  assert.doesNotMatch(a.text, /Co-Authored-By|Generated with/i);
  assert.doesNotMatch(a.text, /sk-ant-api03/);
  assert.match(a.text, /\[name\]/);
  assert.equal(anonymizePatch('').text, '(no changes)');
  const big = anonymizePatch('+x\n'.repeat(1000), 100);
  assert.equal(big.truncated, true);
  assert.match(big.text, /more characters not shown/);
});

test('prompt + parser: rubric is numbered, JSON is found in chatter, winners map back by order', () => {
  const prompt = buildJudgePrompt({ request: 'Add a parser', rubric: [{ id: 'x', text: 'Plain English in comments', source: 'instruction', evidence: [], weight: 1, enabled: true }], solution1: '+a', solution2: '+b' });
  assert.match(prompt, /R1\. Plain English in comments/);
  assert.match(prompt, /G1\. Correctness/);
  assert.match(prompt, /## Solution 1\n```diff\n\+a/);
  const parsed = parseJudgment('Sure! Here you go:\n```json\n{"criteria":[{"id":"r1","winner":"Solution 2"},{"id":"G2","winner":"n/a"}],"winner":"2","reason":"cleaner"}\n```');
  assert.deepEqual(parsed, { winner: '2', criteria: [{ id: 'R1', winner: '2' }, { id: 'G2', winner: 'n/a' }], reason: 'cleaner' });
  assert.equal(parseJudgment('no json here'), null);
  assert.equal(parseJudgment('{"winner":"maybe"}'), null);
  assert.deepEqual(firstJsonObject('x {bad} {"a": "}"} y'), { a: '}' });
  assert.equal(readWinner(1), '1');
  assert.equal(readWinner('Draw'), 'tie');
  assert.equal(mapBack('1', 'ab'), 'a');
  assert.equal(mapBack('1', 'ba'), 'b');
  assert.equal(mapBack('2', 'ba'), 'a');
  assert.equal(mapBack('tie', 'ba'), 'tie');
});

test('agreement: plurality and Krippendorff alpha', () => {
  assert.equal(plurality(['a', 'a', 'b']), 'a');
  assert.equal(plurality(['a', 'b']), 'tie');
  assert.equal(plurality(['tie', 'tie', 'a']), 'tie');
  assert.equal(plurality([]), null);
  assert.equal(krippendorffAlpha([['a', 'a'], ['b', 'b'], ['a', 'a']]), 1);
  assert.ok((krippendorffAlpha([['a', 'b'], ['b', 'a'], ['a', 'b']]) as number) < 0);
  assert.equal(krippendorffAlpha([['a', 'a'], ['a', 'a']]), null, 'no variation: undefined');
  assert.equal(krippendorffAlpha([['a']]), null);
  // Textbook-style check: 3 units, 2 coders, one disagreement.
  const al = krippendorffAlpha([['a', 'a'], ['b', 'b'], ['a', 'b']]) as number;
  assert.ok(al > 0 && al < 1);
});

// --- panel -------------------------------------------------------------------

function setup(id: string, company: string, model = id): SetupSpec {
  return { id, runner: 'agent', provider: company, model, company, level: 'model', local: false };
}

function run(id: string, s: SetupSpec, idx = 1): ReplayRun {
  return {
    id, batchId: 'b1', taskId: 't1', setup: s, runIndex: idx, startedAt: '', endedAt: '', durationMs: 1, status: 'completed', exitCode: 0, costUsd: 0.1, costSource: 'price-table',
    usage: null, turns: 1, reportedModels: [], patch: null, committed: false, blockedHosts: [], isolation: 'none', userConfig: false, outputTail: '', agentRunId: null, warnings: [], error: null,
  };
}

const J = (ref: string, company: string, local = false): JudgeSpec => ({ ref, provider: ref.split(':')[0] as string, model: ref.split(':')[1] as string, company, local, companyGuessed: false });

const ANTH = setup('agent:anthropic:claude-x', 'anthropic', 'claude-x');
const OAI = setup('agent:openai:gpt-x', 'openai', 'gpt-x');

/** A judge that prefers the solution containing GOOD; `biased` always says "1". */
function mockCall(log: string[], behaviour: Record<string, 'content' | 'biased' | 'garbage' | 'throws' | 'garbage-once'>): JudgeCall {
  const seen = new Map<string, number>();
  return async (j, req) => {
    log.push(j.ref);
    const b = behaviour[j.ref] ?? 'content';
    seen.set(j.ref, (seen.get(j.ref) ?? 0) + 1);
    if (b === 'throws') throw new Error('rate limited');
    if (b === 'garbage' || (b === 'garbage-once' && seen.get(j.ref) === 1)) return { text: 'I think the first one.', costUsd: 0.01 };
    if (b === 'biased') return { text: '{"winner":"1","criteria":[],"reason":"first"}', costUsd: 0.01 };
    assert.doesNotMatch(req.user, /claude|gpt|openai|anthropic/i, 'judges must not see contestant names');
    const s1 = req.user.slice(req.user.indexOf('## Solution 1'), req.user.indexOf('## Solution 2'));
    const w = s1.includes('GOOD') ? '1' : '2';
    return { text: JSON.stringify({ winner: w, criteria: [{ id: 'G1', winner: w }], reason: 'better' }), costUsd: 0.01 };
  };
}

function opts(call: JudgeCall, judges: JudgeSpec[], extra: Partial<PanelOptions> = {}): PanelOptions {
  return { judges, call, estimateUsd: () => 0.01, budgetUsd: 10, rubric: [], rubricVersion: 'v1', overrides: new Map(), ...extra };
}

const runs = (): JudgeableRun[] => [
  { run: run('r-anth', ANTH), patch: '+GOOD code from claude-x\n' },
  { run: run('r-oai', OAI), patch: '+meh code\n' },
];

test('panel: own-company judges are excluded; both orders asked; winner mapped back; win rates', async () => {
  const log: string[] = [];
  const judges = [J('anthropic:claude-judge', 'anthropic'), J('google:gemini-judge', 'google'), J('xai:grok-judge', 'xai'), J('ollama:mystery', 'unknown', true)];
  const state: PanelState = { spentUsd: 0, calls: 0, stoppedForBudget: false };
  const [pair] = await judgeTask({ id: 't1', request: 'do it', batchId: 'b1' }, runs(), opts(mockCall(log, {}), judges), state);
  assert.ok(pair);
  assert.equal(pair.a.setup, ANTH.id, 'setups sorted: a = anthropic');
  assert.deepEqual([...new Set(log)].sort(), ['google:gemini-judge', 'xai:grok-judge']);
  assert.equal(log.length, 4, 'two judges x two orders');
  assert.equal(pair.excluded.length, 2);
  assert.ok(pair.excluded.some((e) => /anthropic made one of the two/.test(e)));
  assert.ok(pair.excluded.some((e) => /company unknown/.test(e)));
  assert.equal(pair.panel, 'a');
  assert.equal(pair.final, 'a');
  assert.equal(pair.agreement, 1);
  assert.equal(pair.swapConsistency, 1);
  assert.deepEqual(pair.votes.map((v) => [v.order, v.winner]), [['ab', 'a'], ['ba', 'a'], ['ab', 'a'], ['ba', 'a']]);
  assert.equal(pair.votes[1]?.criteria[0]?.winner, 'a', 'criteria mapped back too');
  assert.equal(state.calls, 4);
  assert.ok(Math.abs(state.spentUsd - 0.04) < 1e-9);
  const wr = winRates([pair]);
  assert.equal(wr.get('r-anth'), 1);
  assert.equal(wr.get('r-oai'), 0);
});

test('panel: a position-biased judge becomes a tie and is flagged; disagreement is flagged', async () => {
  const judges = [J('google:g', 'google'), J('xai:x', 'xai')];
  const [pair] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, runs(), opts(mockCall([], { 'xai:x': 'biased' }), judges), { spentUsd: 0, calls: 0, stoppedForBudget: false });
  assert.ok(pair);
  assert.equal(pair.swapConsistency, 0.5);
  assert.equal(pair.panel, 'a', 'google says a, biased xai collapses to tie: a has the plurality');
  assert.ok(pair.flags.includes('low-agreement'));
  assert.equal(pair.agreement, 0.5);
  const st = judgeStats([pair]);
  assert.equal(st.swapConsistency, 0.5);
  assert.equal(st.flagged, 1);
});

test('panel: bad JSON is retried once; errors abstain; single judge flagged', async () => {
  const log: string[] = [];
  const judges = [J('google:g', 'google'), J('xai:x', 'xai'), J('deepseek:d', 'deepseek')];
  const [pair] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, runs(), opts(mockCall(log, { 'google:g': 'garbage-once', 'xai:x': 'throws', 'deepseek:d': 'garbage' }), judges), { spentUsd: 0, calls: 0, stoppedForBudget: false });
  assert.ok(pair);
  assert.equal(log.filter((x) => x === 'google:g').length, 3, 'first order retried once, second order fine');
  assert.equal(pair.panel, 'a');
  assert.ok(pair.votes.some((v) => v.judge === 'xai:x' && v.error === 'rate limited'));
  assert.ok(pair.votes.some((v) => v.judge === 'deepseek:d' && /not the required JSON/.test(v.error ?? '')));
  assert.ok(pair.flags.includes('single-judge'));
});

test('panel: the budget stops calls before they are made', async () => {
  const log: string[] = [];
  const judges = [J('google:g', 'google'), J('xai:x', 'xai')];
  const state: PanelState = { spentUsd: 0, calls: 0, stoppedForBudget: false };
  const [pair] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, runs(), opts(mockCall(log, {}), judges, { budgetUsd: 0.025 }), state);
  assert.equal(log.length, 2);
  assert.equal(state.stoppedForBudget, true);
  assert.ok(pair?.flags.includes('budget-reached'));
  assert.ok(state.spentUsd <= 0.025);
});

test('panel: unpriced remote judges abstain; local judges cost nothing', async () => {
  const judges = [J('google:g', 'google'), J('ollama:llama3', 'meta', true)];
  const est = (j: JudgeSpec): number | null => (j.local ? 0 : null);
  const [pair] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, runs(), opts(mockCall([], {}), judges, { estimateUsd: est }), { spentUsd: 0, calls: 0, stoppedForBudget: false });
  assert.ok(pair?.votes.some((v) => v.judge === 'google:g' && /no price/.test(v.error ?? '')));
  assert.equal(pair?.panel, 'a');
});

test('panel: your override wins (and is not paid for); empty pairs tie without calls', async () => {
  const log: string[] = [];
  const overrides = new Map<string, JudgeOverride>([['t1|agent:anthropic:claude-x|agent:openai:gpt-x|1', { pairId: 'x', winner: 'b', note: 'keep it short', at: '2026-12-02' }]]);
  const [pair] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, runs(), opts(mockCall(log, {}), [J('google:g', 'google')], { overrides }), { spentUsd: 0, calls: 0, stoppedForBudget: false });
  assert.equal(log.length, 0);
  assert.equal(pair?.final, 'b');
  assert.equal(pair?.override?.note, 'keep it short');
  const empty: JudgeableRun[] = [{ run: run('x', ANTH), patch: '' }, { run: run('y', OAI), patch: '  ' }];
  const [e] = await judgeTask({ id: 't1', request: 'r', batchId: 'b1' }, empty, opts(mockCall(log, {}), [J('google:g', 'google')]), { spentUsd: 0, calls: 0, stoppedForBudget: false });
  assert.equal(e?.panel, 'tie');
  assert.ok(e?.flags.includes('both-empty'));
  assert.equal(log.length, 0);
});

test('pairs: same run numbers only; eligible judges; estimate', () => {
  const g = setup('agent:google:gem', 'google');
  const rs: JudgeableRun[] = [
    { run: run('a1', ANTH, 1), patch: '' },
    { run: run('a2', ANTH, 2), patch: '' },
    { run: run('o1', OAI, 1), patch: '' },
    { run: run('g1', g, 1), patch: '' },
    { run: run('g2', g, 2), patch: '' },
  ];
  const p = pairsForTask(rs);
  assert.deepEqual(p.map((x) => `${x.a.run.id}-${x.b.run.id}`), ['a1-g1', 'a2-g2', 'a1-o1', 'g1-o1']);
  const e = eligibleJudges([J('google:j', 'google'), J('xai:j', 'xai')], run('a', ANTH), run('g', g));
  assert.deepEqual(e.ok.map((x) => x.ref), ['xai:j']);
  assert.deepEqual(estimatePanel(4, [J('xai:j', 'xai'), J('ollama:l', 'meta', true)], 1000, (j) => (j.local ? 0 : 0.5)), { calls: 16, usd: 4 });
  assert.equal(estimatePanel(1, [J('xai:j', 'xai')], 1000, () => null).usd, null);
});
