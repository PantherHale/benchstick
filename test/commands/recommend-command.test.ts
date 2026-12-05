import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAnswerCommand } from '../../src/commands/recommend.ts';
import { main } from '../../src/cli.ts';
import { Store } from '../../src/store/db.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';

const OPUS = spec('claude-code:claude-opus-5-5');
const SONNET = spec('claude-code:claude-sonnet-5-5');
const GPT = spec('codex:gpt-6');

function setup(): { home: string; proj: string; run: (argv: string[], confirm?: boolean) => Promise<{ code: number; out: string; err: string }> } {
  const home = mkdtempSync(join(tmpdir(), 'ys-p5-'));
  const proj = join(home, 'acme-shop');
  mkdirSync(join(proj, '.claude'), { recursive: true });
  writeFileSync(join(proj, '.claude', 'settings.local.json'), '{"theme":"dark"}\n');
  const d = scenario(proj, 'ui', 20, [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: SONNET, exec: () => 1, cost: 0.25 },
    { s: GPT, exec: () => 0, cost: 0.5 },
  ]);
  const store = new Store(join(home, 'benchstick.db'));
  store.saveReplayTasks(d.replayTasks);
  for (const r of d.replayRuns) store.saveReplayRun(r);
  for (const g of d.grades) store.saveRunGrade(g);
  store.close();
  const run = async (argv: string[], confirm = false) => {
    let out = '';
    let err = '';
    const code = await runAnswerCommand([...argv, '--resamples', '200'], {
      out: (s) => (out += s),
      err: (s) => (err += s),
      confirm: async () => confirm,
      home,
      now: () => new Date('2026-12-02T12:00:00Z'),
    });
    return { code, out, err };
  };
  return { home, proj, run };
}

test('rank prints Bradley-Terry with intervals, labels the level and marks Elo as reference only', async () => {
  const s = setup();
  try {
    const r = await s.run(['rank', '--project', 'acme-shop', '--type', 'ui']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /acme-shop · ui \[real tool\]/);
    assert.match(r.out, /win rate vs field \(95%\)/);
    assert.match(r.out, /Elo is shown for familiarity only/);
    const j = JSON.parse((await s.run(['rank', '--json', '--layer', 'exec'])).out) as Array<{ layer: string; pairwise: Record<string, unknown> }>;
    assert.ok(j.length > 0 && j.every((c) => c.layer === 'exec'));
    assert.ok(Object.keys(j.find((c) => Object.keys(c.pairwise).length)!.pairwise).length > 0);
    assert.equal((await s.run(['rank', '--layer', 'vibes'])).code, 1);
    assert.equal((await s.run(['rank', '--level', 'company'])).code, 1);
  } finally {
    rmSync(s.home, { recursive: true, force: true });
  }
});

test('recommend, pareto and scoreboard answer in plain English', async () => {
  const s = setup();
  try {
    const rec = await s.run(['recommend']);
    assert.match(rec.out, /== acme-shop ==/);
    assert.match(rec.out, /ui → claude-code:claude-sonnet-5-5: wins 50% of head-to-heads against the top setup/);
    assert.match(rec.out, /at 25% of its cost/);
    const par = await s.run(['pareto', '--project', 'acme-shop', '--type', 'ui']);
    assert.match(par.out, /\* claude-code:claude-sonnet-5-5/);
    assert.match(par.out, /beaten on both by/);
    const sb = await s.run(['scoreboard']);
    assert.match(sb.out, /ui: anthropic wins/);
    assert.match(sb.out, /Wins: anthropic 1 \(ui\)/);
    const json = JSON.parse((await s.run(['recommend', '--json'])).out) as Array<{ headline: string }>;
    assert.match(json[0]!.headline, /acme-shop/);
  } finally {
    rmSync(s.home, { recursive: true, force: true });
  }
});

test('apply shows the diff and writes nothing without --yes or a "y"', async () => {
  const s = setup();
  try {
    const r = await s.run(['apply']);
    assert.equal(r.code, 0);
    assert.match(r.out, /\+ {3}"model": "claude-sonnet-5-5"/);
    assert.match(r.out, /Nothing written/);
    assert.equal(readFileSync(join(s.proj, '.claude', 'settings.local.json'), 'utf8'), '{"theme":"dark"}\n');
    assert.equal(existsSync(join(s.home, 'backups')), false);
  } finally {
    rmSync(s.home, { recursive: true, force: true });
  }
});

test('apply with confirmation backs up, writes, and --undo restores', async () => {
  const s = setup();
  try {
    const r = await s.run(['apply'], true);
    assert.match(r.out, /Wrote 1 file\(s\)\. Backup (\S+)/);
    const id = /Backup (\S+)/.exec(r.out)![1]!;
    assert.deepEqual(JSON.parse(readFileSync(join(s.proj, '.claude', 'settings.local.json'), 'utf8')), { theme: 'dark', model: 'claude-sonnet-5-5' });
    assert.ok(readdirSync(join(s.home, 'backups', id)).includes('manifest.json'));
    const u = await s.run(['apply', '--undo', id]);
    assert.match(u.out, /restored/);
    assert.equal(readFileSync(join(s.proj, '.claude', 'settings.local.json'), 'utf8'), '{"theme":"dark"}\n');
    const q = await s.run(['apply', '--yes', '--prefer', 'quality']);
    assert.match(q.out, /Nothing to write/);
  } finally {
    rmSync(s.home, { recursive: true, force: true });
  }
});

test('empty database: a helpful message, not an error; cli routes the P5 commands', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ys-p5-'));
  try {
    let out = '';
    const code = await runAnswerCommand(['recommend'], { out: (x) => (out += x), err: () => {}, home });
    assert.equal(code, 0);
    assert.match(out, /No graded replay runs yet/);
    const orig = process.stdout.write.bind(process.stdout);
    let captured = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (x: string) => ((captured += x), true);
    try {
      assert.equal(await main(['scoreboard', '--help']), 0);
    } finally {
      (process.stdout as unknown as { write: typeof orig }).write = orig;
    }
    assert.match(captured, /benchstick scoreboard/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P6: apply --json previews with a planHash and never writes; --expect-plan refuses a changed plan', async () => {
  const s = setup();
  const file = join(s.proj, '.claude', 'settings.local.json');
  try {
    const p = await s.run(['apply', '--json']);
    assert.equal(p.code, 0, p.err);
    const plan = JSON.parse(p.out) as { planHash: string; changes: Array<{ path: string; after: string }> };
    assert.match(plan.planHash, /^[0-9a-f]{32}$/);
    assert.equal(plan.changes.length, 1);
    assert.equal(readFileSync(file, 'utf8'), '{"theme":"dark"}\n', 'preview must not write');

    // The settings file changes after the preview: the old hash no longer matches.
    writeFileSync(file, '{"theme":"light"}\n');
    const stale = await s.run(['apply', '--json', '--yes', `--expect-plan=${plan.planHash}`]);
    assert.equal(stale.code, 3);
    assert.match(stale.err, /plan changed/);
    assert.equal(readFileSync(file, 'utf8'), '{"theme":"light"}\n');

    const fresh = JSON.parse((await s.run(['apply', '--json'])).out) as { planHash: string };
    assert.notEqual(fresh.planHash, plan.planHash);
    const done = await s.run(['apply', '--json', '--yes', `--expect-plan=${fresh.planHash}`]);
    assert.equal(done.code, 0, done.err);
    const j = JSON.parse(done.out) as { written: number; backupId: string; files: string[] };
    assert.equal(j.written, 1);
    assert.deepEqual(j.files, [file]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { theme: 'light', model: 'claude-sonnet-5-5' });
    assert.ok(existsSync(join(s.home, 'backups', j.backupId, 'manifest.json')));
  } finally {
    rmSync(s.home, { recursive: true, force: true });
  }
});
