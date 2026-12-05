import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPreferences, groupCorrections, judgeItems, learnRubric, MAX_JUDGE_ITEMS } from '../../src/rubric/learn.ts';
import { correctionTexts, instructionTexts, loadRubric, rubricPath, RubricFileError, saveRubric } from '../../src/rubric/store.ts';
import type { StoredTask } from '../../src/store/db.ts';
import { assistant, prompt, resetClock, task } from '../helpers/build-session.ts';
import { signalsFor } from '../helpers/replay-fixtures.ts';

const CLAUDE_MD = `---
title: x
---
# Style
- Always keep the accent colour #ff5500.
- Use plain English in comments; never use jargon.
- Prefer small functions.
- The app is called Acme Shop.
\`\`\`ts
// never use this example
\`\`\`
| never | table |
1. Don't add inner scrollbars.
`;

test('extractPreferences: bullets and sentences that state a preference; fences, tables, headings, front matter skipped', () => {
  const p = extractPreferences({ path: '/p/CLAUDE.md', text: CLAUDE_MD });
  assert.deepEqual(p.map((x) => x.text), [
    'Always keep the accent colour #ff5500.',
    'Use plain English in comments; never use jargon.',
    'Prefer small functions.',
    "Don't add inner scrollbars.",
  ]);
  assert.equal(p[0]?.evidence, '/p/CLAUDE.md:5');
});

test('groupCorrections groups similar ones', () => {
  const g = groupCorrections(['no, keep the accent colour orange', 'keep the accent colour!', 'wrong file', 'stop adding comments', 'ok']);
  assert.equal(g[0]?.length, 2);
  assert.ok(g.some((x) => x.length === 1 && x[0] === 'wrong file'));
});

test('learnRubric: instructions + corrections + override notes; your edits are kept', () => {
  const r = learnRubric({
    project: '/p',
    instructions: [{ path: '/p/CLAUDE.md', text: CLAUDE_MD }],
    corrections: ['no, keep the accent colour orange', 'keep the accent colour!', 'wrong file', 'stop adding comments everywhere'],
    overrideNotes: ['B kept my naming; A renamed everything'],
    now: new Date('2026-12-02T00:00:00Z'),
  });
  const by = (s: string) => r.items.filter((i) => i.source === s);
  assert.equal(by('instruction').length, 4);
  assert.equal(by('correction').length, 2, 'the group of 2 + the single one with a general word; "wrong file" alone is dropped');
  assert.match(by('correction')[0]?.text ?? '', /2 times/);
  assert.equal(by('override')[0]?.weight, 3);
  assert.equal(r.items[0]?.source, 'override', 'highest weight first');
  assert.match(r.version, /^[0-9a-f]{12}$/);

  // You switch one off, re-weight one and add your own; re-learning keeps all of that.
  const edited = structuredClone(r);
  edited.items.find((i) => i.text.startsWith('Prefer small'))!.enabled = false;
  edited.items.find((i) => i.text.startsWith('Always keep'))!.weight = 5;
  edited.items.push({ id: 'mine', text: 'No emojis in UI copy', source: 'user', evidence: [], weight: 2, enabled: true });
  const again = learnRubric({ project: '/p', instructions: [{ path: '/p/CLAUDE.md', text: CLAUDE_MD }], corrections: [], overrideNotes: [], existing: edited });
  assert.equal(again.items.find((i) => i.text.startsWith('Prefer small'))?.enabled, false);
  assert.equal(again.items.find((i) => i.text.startsWith('Always keep'))?.weight, 5);
  assert.ok(again.items.some((i) => i.id === 'mine'));
  assert.ok(!judgeItems(again).some((i) => i.text.startsWith('Prefer small')), 'switched-off items never reach judges');
  assert.notEqual(again.version, r.version);
  assert.equal(judgeItems(null).length, 0);
  const many = learnRubric({ project: '/p', instructions: [{ path: 'x', text: Array.from({ length: 60 }, (_, i) => `- Always do thing number ${i}`).join('\n') }], corrections: [], overrideNotes: [] });
  assert.equal(many.items.length, 40);
  assert.equal(judgeItems(many).length, MAX_JUDGE_ITEMS);
  assert.ok(learnRubric({ project: '/p', instructions: [], corrections: [], overrideNotes: [] }).notes.length === 2);
});

test('rubric files: save/load round trip, validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-rubric-'));
  const path = rubricPath(dir, '/home/dev/shot nova');
  assert.match(path, /shot_nova-[0-9a-f]{8}\.json$/);
  assert.equal(loadRubric(path), null);
  const r = learnRubric({ project: '/p', instructions: [{ path: 'x', text: '- Never use var' }], corrections: [], overrideNotes: [] });
  saveRubric(path, r);
  assert.deepEqual(loadRubric(path)?.items, r.items);
  writeFileSync(path, '{"project":"/p","items":[{"text":"hand written"}]}');
  const hand = loadRubric(path)!;
  assert.equal(hand.items[0]?.source, 'user');
  assert.equal(hand.items[0]?.enabled, true);
  writeFileSync(path, '{"project":"/p","items":[{"text":""}]}');
  assert.throws(() => loadRubric(path), RubricFileError);
  writeFileSync(path, 'nope');
  assert.throws(() => loadRubric(path), /not valid JSON/);
});

test('instructionTexts finds CLAUDE.md, AGENTS.md, cursor rules, and Claude Code project memory', () => {
  const home = mkdtempSync(join(tmpdir(), 'ys-home-'));
  const proj = join(home, 'code', 'app');
  mkdirSync(join(proj, '.cursor', 'rules'), { recursive: true });
  writeFileSync(join(proj, 'CLAUDE.md'), '- never x');
  writeFileSync(join(proj, 'AGENTS.md'), '- always y');
  writeFileSync(join(proj, '.cursor', 'rules', 'style.mdc'), '- prefer z');
  const mem = join(home, '.claude', 'projects', proj.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, 'MEMORY.md'), '- keep w');
  const found = instructionTexts(proj, { home }).map((f) => f.path.slice(home.length).replace(/\\/g, '/'));
  for (const f of ['/code/app/CLAUDE.md', '/code/app/AGENTS.md', '/code/app/.cursor/rules/style.mdc']) assert.ok(found.includes(f), f);
  assert.ok(found.some((f) => f.endsWith('/memory/MEMORY.md')));
});

test('correctionTexts: follow-ups classified as corrections, this project only, English only', () => {
  resetClock();
  const t = task([prompt('build the page'), assistant({ text: 'done' }), prompt('no, keep the accent colour'), assistant({ text: 'Should I also update the footer?' }), prompt('no')]);
  const st = (projectPath: string, measured = true): StoredTask => ({
    task: t,
    signals: { ...signalsFor(t), correctionsMeasured: measured },
    cost: { usd: 0, unpricedModels: [], priceTableDate: '' },
    projectPath,
    tool: 'claude-code',
  });
  assert.deepEqual(correctionTexts([st('/p'), st('/other'), st('/p', false)], '/p'), ['no, keep the accent colour']);
});
