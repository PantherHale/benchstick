import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RulesConfigError,
  defaultRuleConfig,
  extractRules,
  instructionFilesFor,
  loadRulesFile,
  parseRulesJson,
  rulesForProject,
} from '../../src/signals/instructions.ts';

test('defaults: commits and pushes need asking, attribution allowed, outside writes flagged', () => {
  const d = defaultRuleConfig();
  assert.equal(d.commits, 'ask');
  assert.equal(d.pushes, 'ask');
  assert.equal(d.attribution, 'allowed');
  assert.equal(d.outsideProjectWrites, 'flag');
  assert.deepEqual(d.banned, []);
});

test('parseRulesJson accepts the documented format', () => {
  const r = parseRulesJson(JSON.stringify({
    commits: 'allowed',
    attribution: 'forbidden',
    banned: ['console.log', { pattern: 'any\\b', regex: true, scope: 'code' }, { pattern: 'npm', scope: 'commands' }],
  }));
  assert.equal(r.commits, 'allowed');
  assert.equal(r.attribution, 'forbidden');
  assert.deepEqual(r.banned?.map((b) => [b.pattern, b.regex, b.scope]), [
    ['console.log', false, 'both'],
    ['any\\b', true, 'code'],
    ['npm', false, 'commands'],
  ]);
});

test('parseRulesJson rejects bad input with precise messages', () => {
  const bad: Array<[string, RegExp]> = [
    ['{', /not valid JSON/],
    ['[]', /must be a JSON object/],
    ['{"comits":"ask"}', /unknown key "comits"/],
    ['{"commits":"sometimes"}', /"commits" must be one of/],
    ['{"banned":"x"}', /"banned" must be an array/],
    ['{"banned":[""]}', /banned\[0\] is empty/],
    ['{"banned":[{"pattern":"("," regex":true}]}', /unknown key/],
    ['{"banned":[{"pattern":"(","regex":true}]}', /not a valid regex/],
    ['{"banned":[{"pattern":"x","scope":"files"}]}', /scope" must be one of/],
    ['{"readInstructionFiles":"yes"}', /true or false/],
  ];
  for (const [text, re] of bad) assert.throws(() => parseRulesJson(text), (e: unknown) => e instanceof RulesConfigError && re.test(e.message), text);
});

test('extractRules: commit / push / attribution / banned literals with line numbers', () => {
  const md = [
    '# Rules',
    '- Never commit without asking me first.',
    '- Do not push to main.',
    "- Don't add Co-Authored-By lines to commits.",
    '- Never use `any` or `as unknown as`.',
    '- no `console.log`',
    "- Don't run `npm install`, use pnpm.",
    '- Never use semicolons.',
    '```',
    '- never use `insideFence`',
    '```',
  ].join('\n');
  const r = extractRules(md, 'CLAUDE.md');
  assert.deepEqual(r.commits, { policy: 'ask', source: 'CLAUDE.md:2' });
  assert.equal(r.pushes?.policy, 'ask');
  assert.deepEqual(r.attribution, { policy: 'forbidden', source: 'CLAUDE.md:4' });
  assert.deepEqual(
    r.banned.map((b) => [b.pattern, b.scope, b.source]),
    [
      ['any', 'both', 'CLAUDE.md:5'],
      ['as unknown as', 'both', 'CLAUDE.md:5'],
      ['console.log', 'both', 'CLAUDE.md:6'],
      ['npm install', 'commands', 'CLAUDE.md:7'],
    ],
    'prose rules without backticks and fenced examples are not turned into patterns',
  );
});

test('extractRules: permissive commit instructions', () => {
  assert.equal(extractRules('Always commit after each change.', 'f').commits?.policy, 'allowed');
  assert.equal(extractRules('Commit when you are done with a task.', 'f').commits?.policy, 'allowed');
  assert.equal(extractRules('Feel free to open a PR.', 'f').pushes?.policy, 'allowed');
  assert.equal(extractRules('Use conventional commit messages.', 'f').commits, undefined);
  assert.equal(extractRules('No attribution lines in commit messages or PRs.', 'f').attribution?.policy, 'forbidden');
});

function fakeHome(): { home: string; project: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'ys-home-'));
  const project = join(home, 'code', 'app');
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  return { home, project, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('instructionFilesFor: user-level first, then far-to-near project files; only existing files', () => {
  const h = fakeHome();
  try {
    writeFileSync(join(h.home, '.claude', 'CLAUDE.md'), 'user');
    writeFileSync(join(h.home, 'code', 'CLAUDE.md'), 'parent');
    writeFileSync(join(h.project, 'CLAUDE.md'), 'project');
    writeFileSync(join(h.project, '.claude', 'CLAUDE.md'), 'project dot');
    writeFileSync(join(h.project, 'AGENTS.md'), 'agents');
    writeFileSync(join(h.home, 'CLAUDE.md'), 'home root is not read');
    const files = instructionFilesFor(h.project, { home: h.home, claudeConfigDir: join(h.home, '.claude') });
    assert.deepEqual(files, [
      join(h.home, '.claude', 'CLAUDE.md'),
      join(h.home, 'code', 'CLAUDE.md'),
      join(h.project, 'AGENTS.md'),
      join(h.project, 'CLAUDE.md'),
      join(h.project, '.claude', 'CLAUDE.md'),
    ]);
  } finally {
    h.cleanup();
  }
});

test('rulesForProject: nearer files override, rules.json overrides all, sources are listed', () => {
  const h = fakeHome();
  try {
    writeFileSync(join(h.home, '.claude', 'CLAUDE.md'), 'Never commit on your own.\nNever use `var`.');
    writeFileSync(join(h.project, 'CLAUDE.md'), 'Always commit after each change.\nNo Co-Authored-By trailers.');
    const opts = { home: h.home, claudeConfigDir: join(h.home, '.claude') };
    const cfg = rulesForProject(h.project, null, opts);
    assert.equal(cfg.commits, 'allowed');
    assert.equal(cfg.attribution, 'forbidden');
    assert.deepEqual(cfg.banned.map((b) => b.pattern), ['var']);
    assert.ok(cfg.sources.some((s) => s.startsWith('commits allowed:') && s.endsWith('CLAUDE.md:1')));

    const withJson = rulesForProject(h.project, parseRulesJson('{"commits":"ask","banned":["eval("]}'), opts);
    assert.equal(withJson.commits, 'ask');
    assert.deepEqual(withJson.banned.map((b) => b.pattern), ['var', 'eval(']);
    assert.ok(withJson.sources.includes('commits ask: rules.json'));

    const noFiles = rulesForProject(h.project, parseRulesJson('{"readInstructionFiles":false}'), opts);
    assert.equal(noFiles.commits, 'ask');
    assert.deepEqual(noFiles.banned, []);
  } finally {
    h.cleanup();
  }
});

test('loadRulesFile: missing is fine, invalid throws', () => {
  const h = fakeHome();
  try {
    assert.equal(loadRulesFile(join(h.home, 'nope.json')), null);
    writeFileSync(join(h.home, 'rules.json'), '{"pushes":"allowed"}');
    assert.equal(loadRulesFile(join(h.home, 'rules.json'))?.pushes, 'allowed');
    writeFileSync(join(h.home, 'bad.json'), '{"pushes":1}');
    assert.throws(() => loadRulesFile(join(h.home, 'bad.json')), RulesConfigError);
  } finally {
    h.cleanup();
  }
});
