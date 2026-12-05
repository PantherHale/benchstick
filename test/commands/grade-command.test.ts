/**
 * `benchstick grade` / `grade show` / `grade override` / `rubric` end to end,
 * on the fake repository from grade-fixtures, with judges answering through
 * a fake HTTP transport in each provider's own wire format (Gemini, xAI).
 * No network, no real keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGradeCommand, runRubricCommand, type GradeIo } from '../../src/commands/grade.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/net/http.ts';
import { Store } from '../../src/store/db.ts';
import { world, type World } from '../helpers/grade-fixtures.ts';
import { tempDir } from '../helpers/replay-fixtures.ts';

const GEMINI_KEY = 'AIzaFAKE-gemini-key-000000000000000000';
const XAI_KEY = 'xai-FAKE-key-0000000000000000000000000000';

/** Prefers the solution that trims lines; answers in the provider's format. */
function judgeTransport(calls: string[]): HttpTransport {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    calls.push(req.url);
    const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
    const text = JSON.stringify(body);
    const i1 = text.indexOf('## Solution 1');
    const i2 = text.indexOf('## Solution 2');
    const s1 = text.slice(i1, i2);
    const s2 = text.slice(i2, text.indexOf('## Answer format'));
    const w = s1.includes('trim()') && !s2.includes('trim()') ? '1' : s2.includes('trim()') && !s1.includes('trim()') ? '2' : 'tie';
    const answer = JSON.stringify({ winner: w, criteria: [{ id: 'G1', winner: w }], reason: 'trims' });
    if (req.url.includes('generativelanguage')) {
      return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 50, totalTokenCount: 2050 } }) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ id: 'x', model: 'grok-judge', choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 2000, completion_tokens: 50, total_tokens: 2050 } }) };
  };
}

interface Fx {
  w: World;
  ydir: string;
  db: string;
  out: string[];
  err: string[];
  calls: string[];
  io(extra?: Partial<GradeIo>): GradeIo;
}

function fx(): Fx {
  const w = world();
  const ydir = tempDir('ys-gcmd-');
  const db = join(ydir, 'benchstick.db');
  const store = new Store(db);
  store.saveReplayTasks([w.task]);
  store.setReplayTaskStatus([w.task.id], 'approved');
  for (const r of w.runs) store.saveReplayRun(r);
  store.close();
  writeFileSync(
    join(ydir, 'prices.json'),
    JSON.stringify([
      { provider: 'google', model: 'gem-judge', input: 1, output: 4, cacheRead: 0.1 },
      { provider: 'xai', model: 'grok-judge', input: 2, output: 8, cacheRead: 0.2 },
    ]),
  );
  writeFileSync(join(w.repo.dir, 'CLAUDE.md'), '- Always trim user input.\n');
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  return {
    w,
    ydir,
    db,
    out,
    err,
    calls,
    io: (extra = {}) => ({
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: { PATH: process.env['PATH'], GEMINI_API_KEY: GEMINI_KEY, XAI_API_KEY: XAI_KEY },
      ydir,
      home: tempDir('ys-gcmd-home-'),
      transport: () => judgeTransport(calls),
      isolation: { platform: 'linux', bwrap: null, sandboxExec: null, unshare: null },
      sandboxBaseDir: tempDir('ys-gcmd-sb-'),
      browser: null,
      skipOfflineGuard: true,
      now: () => new Date('2026-12-02T12:00:00Z'),
      ...extra,
    }),
  };
}

test('grade --dry-run: checks, kept/future test counts and judge estimate, nothing run', async () => {
  const f = fx();
  try {
    const code = await runGradeCommand(['grade', '--dry-run', '--judges', 'google:gem-judge,xai:grok-judge,anthropic:claude-judge'], f.io());
    assert.equal(code, 0);
    const o = f.out.join('');
    assert.match(o, /test=`npm test`/);
    assert.match(o, /one test file: node --test \{file\}/);
    assert.match(o, /kept test files: 1; future test files: 2/);
    assert.match(o, /3 judge pair\(s\)/);
    assert.match(o, /estimated unknown \(a judge has no price\)/, 'claude-judge is not in the price table');
    f.out.length = 0;
    assert.equal(await runGradeCommand(['grade', '--dry-run', '--judges', 'google:gem-judge,xai:grok-judge'], f.io()), 0);
    assert.match(f.out.join(''), /up to 12 call\(s\), estimated \$0\.\d\d/);
    assert.deepEqual(f.calls, [], 'no judge called');
  } finally {
    f.w.repo.cleanup();
  }
});

test('grade: grades, judges through the provider adapters, stores results; keys never stored', async () => {
  const f = fx();
  try {
    const code = await runGradeCommand(['grade', '--judges', 'google:gem-judge,xai:grok-judge', '--allow-weak-sandbox'], f.io());
    assert.equal(code, 0, f.err.join(''));
    const o = f.out.join('');
    assert.match(o, /Graded 4 run\(s\) of 1 task\(s\)/);
    assert.match(o, /agent:anthropic:claude-x: exec 100% \(1\)/);
    assert.match(o, /Judges: \d+ call\(s\)/);
    assert.ok(f.calls.some((u) => u.includes('generativelanguage')) && f.calls.some((u) => u.includes('api.x.ai')));
    const store = new Store(f.db);
    try {
      const grades = store.loadRunGrades();
      assert.equal(grades.length, 4);
      const pairs = store.loadJudgePairs();
      assert.ok(pairs.length >= 1);
      const good = pairs.find((p) => p.a.runId === 'r-good' && p.b.runId === 'r-bad');
      assert.equal(good?.final, 'a');
      assert.equal(good?.rubricVersion !== null, true, 'a rubric was learned (CLAUDE.md in the project)');
    } finally {
      store.close();
    }
    const raw = readFileSync(f.db).toString('latin1');
    assert.ok(!raw.includes(GEMINI_KEY) && !raw.includes(XAI_KEY), 'API keys must never reach the database');

    // show, then override, then show again.
    f.out.length = 0;
    assert.equal(await runGradeCommand(['grade', 'show'], f.io()), 0);
    const shown = f.out.join('');
    assert.match(shown, /agent:anthropic:claude-x/);
    assert.match(shown, /Agreement \(Krippendorff's alpha\)/);
    const pairId = /^ {2}(\S+\|\S+\|\S+\|1)\s+a=agent:anthropic:claude-x b=agent:openai:gpt-x/m.exec(shown)?.[1];
    assert.ok(pairId, shown);
    f.out.length = 0;
    assert.equal(await runGradeCommand(['grade', 'override', pairId, '--winner', 'b', '--note', 'Never rename my functions'], f.io()), 0);
    assert.match(f.out.join(''), /agent:openai:gpt-x wins/);
    f.out.length = 0;
    await runGradeCommand(['grade', 'show'], f.io());
    assert.match(f.out.join(''), /YOU=b/);
    f.out.length = 0;
    await runGradeCommand(['grade', 'show', '--json'], f.io());
    const js = JSON.parse(f.out.join('')) as { judges: { overridden: number } };
    assert.equal(js.judges.overridden, 1);
    await assert.rejects(runGradeCommand(['grade', 'override', 'nope', '--winner', 'a'], f.io()), /no judged pair/);
    await assert.rejects(runGradeCommand(['grade', 'override', pairId, '--winner', 'c'], f.io()), /--winner/);

    // The override note becomes a rubric item.
    f.out.length = 0;
    assert.equal(await runRubricCommand(['rubric', 'learn', '--project', f.w.repo.dir], f.io()), 0);
    const rub = f.out.join('');
    assert.match(rub, /\[override, w3\] Never rename my functions/);
    assert.match(rub, /\[instruction, w1\] Always trim user input\./);
    f.out.length = 0;
    assert.equal(await runGradeCommand(['grade', 'override', pairId, '--clear'], f.io()), 0);
    assert.match(f.out.join(''), /Override removed/);
  } finally {
    f.w.repo.cleanup();
  }
});

test('grade --offline skips the judges but still grades; --local-judges refuses remote judges', async () => {
  const f = fx();
  try {
    assert.equal(await runGradeCommand(['grade', '--offline', '--judges', 'google:gem-judge', '--allow-weak-sandbox'], f.io()), 0);
    assert.deepEqual(f.calls, []);
    assert.match(f.err.join(''), /offline: judge panel skipped/);
    assert.match(f.out.join(''), /Graded 4 run/);
    await assert.rejects(runGradeCommand(['grade', '--local-judges', '--judges', 'google:gem-judge', '--allow-weak-sandbox'], f.io()), /not on this machine/);
    await assert.rejects(runGradeCommand(['grade', '--judges', 'google:gem-judge'], f.io()), /No OS sandbox/);
    await assert.rejects(runGradeCommand(['grade', '--batch', 'nope', '--allow-weak-sandbox'], f.io()), /no runs in batch/);
  } finally {
    f.w.repo.cleanup();
  }
});
