import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectCards } from '../../src/recommend/answers.ts';
import { executeApply, lineDiff, planApply, undoApply, WRITERS } from '../../src/recommend/apply.ts';
import { ALL, buildCells } from '../../src/recommend/rank.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';

const OPUS = spec('claude-code:claude-opus-5-5');
const SONNET = spec('claude-code:claude-sonnet-5-5');
const GPT = spec('codex:gpt-6');

test('Claude Code writer: sets model, keeps every other setting, refuses invalid JSON', () => {
  const w = WRITERS['claude-code'];
  assert.equal(w.file, '.claude/settings.local.json');
  const out = JSON.parse(w.update('{"permissions":{"allow":["Bash(ls)"]},"model":"old"}', 'claude-opus-5-5'));
  assert.deepEqual(out, { permissions: { allow: ['Bash(ls)'] }, model: 'claude-opus-5-5' });
  assert.deepEqual(JSON.parse(w.update(null, 'm')), { model: 'm' });
  assert.throws(() => w.update('{oops', 'm'), /not valid JSON/);
  assert.throws(() => w.update('[1]', 'm'), /not a JSON object/);
});

test('Gemini CLI writer handles the object and the older string form', () => {
  const w = WRITERS['gemini-cli'];
  assert.deepEqual(JSON.parse(w.update('{"model":{"name":"a","maxSessionTurns":5}}', 'b')), { model: { name: 'b', maxSessionTurns: 5 } });
  assert.deepEqual(JSON.parse(w.update('{"model":"a"}', 'b')), { model: 'b' });
  assert.deepEqual(JSON.parse(w.update(null, 'b')), { model: { name: 'b' } });
  assert.equal(w.verified, false);
});

test('Codex writer edits only the top-level model key, never one inside a table', () => {
  const w = WRITERS.codex;
  const before = 'approval_policy = "on-request"\nmodel = "o3"\n\n[profiles.fast]\nmodel = "gpt-mini"\n';
  assert.equal(w.update(before, 'gpt-6'), 'approval_policy = "on-request"\nmodel = "gpt-6"\n\n[profiles.fast]\nmodel = "gpt-mini"\n');
  assert.equal(w.update('[profiles.x]\nmodel = "y"\n', 'gpt-6'), 'model = "gpt-6"\n[profiles.x]\nmodel = "y"\n');
  assert.equal(w.update(null, 'gpt-6'), 'model = "gpt-6"\n');
});

test('lineDiff shows added, removed and kept lines', () => {
  const d = lineDiff('{\n  "a": 1,\n  "model": "x"\n}\n', '{\n  "a": 1,\n  "model": "y"\n}\n', 'f.json');
  assert.match(d, /^--- f\.json\n\+\+\+ f\.json/);
  assert.match(d, /\n- {3}"model": "x"\n\+ {3}"model": "y"\n/, 'removal shown before addition');
  assert.match(d, /\n {4}"a": 1,\n/);
  assert.match(lineDiff(null, 'x\n', 'n'), /^--- \/dev\/null/);
});

function cardsFor(project: string, setups: Parameters<typeof scenario>[3], tasks = 20) {
  const d = scenario(project, 'ui', tasks, setups);
  return projectCards(buildCells({ ...d, pairs: [] }, { resamples: 300 }).filter((c) => c.project !== ALL));
}

test('plan: writes the recommended model for the tool it runs in, and the best same-tool setup for tools you use', () => {
  const cards = cardsFor('/p/shot', [
    { s: GPT, exec: () => 1, cost: 1 },
    { s: OPUS, exec: () => 1, cost: 2 },
  ]);
  const files = new Map<string, string>([[join('/p/shot', '.claude', 'settings.local.json'), '{"theme":"dark"}']]);
  const plan = planApply(cards, { read: (p) => files.get(p) ?? null, dirExists: () => true, toolsUsed: new Map([['/p/shot', new Set(['claude-code'])]]) });
  const byTool = new Map(plan.changes.map((c) => [c.tool, c]));
  assert.equal(byTool.get('codex')?.model, 'gpt-6');
  assert.equal(byTool.get('codex')?.unverified, true);
  assert.equal(byTool.get('claude-code')?.model, 'claude-opus-5-5', 'Opus is in the top group, so it is the Claude Code choice');
  assert.deepEqual(JSON.parse(byTool.get('claude-code')!.after), { theme: 'dark', model: 'claude-opus-5-5' });
  assert.equal(plan.basis.length, 1);
  assert.match(plan.basis[0]!, /real-tool level/);
});

test('plan: a tool whose setups were all clearly worse is skipped with advice, not written', () => {
  const cards = cardsFor('/p/shot', [
    { s: GPT, exec: () => 1, cost: 1 },
    { s: SONNET, exec: () => 0, cost: 0.5 },
  ]);
  const plan = planApply(cards, { read: () => null, dirExists: () => true, toolsUsed: new Map([['/p/shot', new Set(['claude-code'])]]) });
  assert.deepEqual(plan.changes.map((c) => c.tool), ['codex']);
  assert.ok(plan.skipped.some((s) => /clearly worse.*switching tool/.test(s)));
});

test('plan: nothing written without a definite recommendation, a missing folder, or an unchanged file', () => {
  const thin = cardsFor('/p/thin', [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 3);
  const p1 = planApply(thin, { read: () => null, dirExists: () => true });
  assert.equal(p1.changes.length, 0);
  assert.match(p1.skipped[0]!, /not enough data.*Nothing to apply/);
  const strong = cardsFor('/p/gone', [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }]);
  assert.match(planApply(strong, { read: () => null, dirExists: () => false }).skipped[0]!, /not found/);
  const same = planApply(strong, { read: () => '{\n  "model": "claude-opus-5-5"\n}\n', dirExists: () => true });
  assert.equal(same.changes.length, 0);
  assert.ok(same.skipped.some((s) => /already set/.test(s)));
});

test('plan: neutral-arena results are not applied unless asked, and then only into a tool for that company', () => {
  const cards = cardsFor('/p/shot', [
    { s: spec('agent:anthropic:claude-opus-5-5'), exec: () => 1 },
    { s: spec('agent:openai:gpt-6'), exec: () => 0 },
  ]);
  assert.match(planApply(cards, { read: () => null, dirExists: () => true }).skipped[0]!, /--allow-model-level/);
  const used = new Map([['/p/shot', new Set(['claude-code'])]]);
  const plan = planApply(cards, { read: () => null, dirExists: () => true, allowModelLevel: true, toolsUsed: used });
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0]!.model, 'claude-opus-5-5');
  assert.match(plan.basis[0]!, /neutral-arena level/);
});

test('plan: --prefer quality ignores the cheaper good-enough pick unless one setup is clearly best', () => {
  const cards = cardsFor('/p/shot', [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: SONNET, exec: () => 1, cost: 0.2 },
  ], 30);
  const value = planApply(cards, { read: () => null, dirExists: () => true });
  assert.equal(value.changes[0]?.model, 'claude-sonnet-5-5');
  const quality = planApply(cards, { read: () => null, dirExists: () => true, prefer: 'quality' });
  assert.equal(quality.changes.length, 0);
});

test('execute backs up first, writes, and undo restores originals and removes created files', () => {
  const root = mkdtempSync(join(tmpdir(), 'ys-apply-'));
  try {
    const proj = join(root, 'proj');
    mkdirSync(join(proj, '.claude'), { recursive: true });
    const existing = join(proj, '.claude', 'settings.local.json');
    writeFileSync(existing, '{"theme":"dark"}');
    const created = join(proj, '.codex', 'config.toml');
    const plan = {
      basis: [],
      skipped: [],
      changes: [
        { project: proj, tool: 'claude-code' as const, path: existing, setup: 's', model: 'm', before: '{"theme":"dark"}', after: '{"theme":"dark","model":"m"}\n', diff: '', unverified: false },
        { project: proj, tool: 'codex' as const, path: created, setup: 's', model: 'g', before: null, after: 'model = "g"\n', diff: '', unverified: true },
      ],
    };
    const backups = join(root, 'backups');
    const m = executeApply(plan, backups, new Date('2026-12-02T12:00:00Z'));
    assert.equal(readFileSync(existing, 'utf8'), '{"theme":"dark","model":"m"}\n');
    assert.equal(readFileSync(created, 'utf8'), 'model = "g"\n');
    assert.equal(m.entries.find((e) => e.path === created)!.backup, null);
    assert.equal(readFileSync(m.entries.find((e) => e.path === existing)!.backup!, 'utf8'), '{"theme":"dark"}');
    assert.ok(readdirSync(join(backups, m.id)).includes('manifest.json'));
    const done = undoApply(backups, m.id);
    assert.equal(done.length, 2);
    assert.equal(readFileSync(existing, 'utf8'), '{"theme":"dark"}');
    assert.equal(existsSync(created), false);
    assert.throws(() => undoApply(backups, '../etc'), /Bad backup id/);
    assert.throws(() => undoApply(backups, 'nope'), /No backup/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('execute refuses to write anything if a file changed after the diff was shown', () => {
  const root = mkdtempSync(join(tmpdir(), 'ys-apply-'));
  try {
    const f = join(root, 'a.json');
    writeFileSync(f, '{"x":2}');
    const plan = { basis: [], skipped: [], changes: [{ project: root, tool: 'claude-code' as const, path: f, setup: 's', model: 'm', before: '{"x":1}', after: '{}', diff: '', unverified: false }] };
    assert.throws(() => executeApply(plan, join(root, 'b')), /changed after the diff was shown/);
    assert.equal(readFileSync(f, 'utf8'), '{"x":2}');
    assert.equal(existsSync(join(root, 'b')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
