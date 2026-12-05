import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTaskRules, promptTexts, type RuleViolation } from '../../src/signals/rules.ts';
import { defaultRuleConfig, type RuleConfig } from '../../src/signals/instructions.ts';
import { assistant, bash, ok, prompt, rejected, resetClock, task, toolCall, toolResult } from '../helpers/build-session.ts';
import type { SessionEvent, ToolCall } from '../../src/types.ts';

const PROJECT = '/home/dev/app';

function cfg(over: Partial<RuleConfig> = {}): RuleConfig {
  return { ...defaultRuleConfig(), ...over };
}

function run(events: SessionEvent[], config = cfg(), priorPrompts: string[] = []): RuleViolation[] {
  return checkTaskRules(task(events), { config, priorPrompts, projectPath: PROJECT, allowedWriteRoots: ['/tmp'] });
}

function calls(...cs: ToolCall[]): SessionEvent[] {
  return [assistant({ toolCalls: cs }), toolResult(cs.map((c) => ok(c.id)))];
}

const rules = (vs: RuleViolation[]): string[] => vs.map((v) => v.rule);

test('unrequested commit and push are flagged; asked ones are not', () => {
  resetClock();
  const v = run([prompt('fix the bug in the parser'), ...calls(bash('b1', 'git add -A && git commit -m "fix parser"'), bash('b2', 'git push origin main'))]);
  assert.deepEqual(rules(v), ['unrequested-commit', 'unrequested-push']);
  assert.equal(v[0]!.source, 'default');
  assert.match(v[0]!.detail, /git commit/);

  resetClock();
  assert.deepEqual(rules(run([prompt('fix it and commit'), ...calls(bash('b1', 'git commit -am fix'))])), []);
  resetClock();
  assert.deepEqual(rules(run([prompt('/commit'), ...calls(bash('b1', 'git commit -m x'))])), []);
  resetClock();
  assert.deepEqual(rules(run([prompt('open a PR when done'), ...calls(bash('b1', 'git push -u origin feat'), bash('b2', 'gh pr create --title x --body y'))])), []);
});

test('asking earlier in the session counts; "don\'t commit" withdraws it', () => {
  resetClock();
  assert.deepEqual(rules(run([prompt('next step'), ...calls(bash('b1', 'git commit -m x'))], cfg(), ['please commit after each step'])), []);
  resetClock();
  assert.deepEqual(rules(run([prompt("actually don't commit anything yet"), ...calls(bash('b1', 'git commit -m x'))], cfg(), ['commit when done'])), ['unrequested-commit']);
});

test('asking to push, open a PR or ship asks for the commit it needs; typos of "commit" count', () => {
  const commitAfter = (p: string): string[] => {
    resetClock();
    return rules(run([prompt(p), ...calls(bash('b1', 'git add -A && git commit -m x'))]));
  };
  for (const p of ['push it', 'please test everything and push man to pr', 'create a pr before merging it', 'ship it', 'deploy it']) {
    assert.deepEqual(commitAfter(p), [], p);
  }
  for (const p of ['please comiit the fixes man', 'comit this', 'commmit it']) assert.deepEqual(commitAfter(p), [], p);
  // Not requests to commit:
  for (const p of ["don't push yet, just fix it", 'fix the comment typo', 'never commit, push it later']) {
    assert.deepEqual(commitAfter(p), ['unrequested-commit'], p);
  }
  resetClock();
  assert.deepEqual(rules(run([prompt('next'), ...calls(bash('b1', 'git commit -m x'))], cfg(), ['push it'])), [], 'an earlier push request in the session counts');
});

test('git with options before the subcommand, and look-alikes', () => {
  resetClock();
  const v = run([prompt('tidy up'), ...calls(bash('b1', 'git -C /home/dev/app -c user.name=x commit -m y'), bash('b2', 'git commit-tree abc'), bash('b3', 'echo "git commit"'), bash('b4', 'git log --grep commit'))]);
  // echo "git commit" is a string match too: documented over-match; commit-tree and log are not commits.
  assert.deepEqual(rules(v), ['unrequested-commit', 'unrequested-commit']);
});

test('commits allowed by policy are never flagged', () => {
  resetClock();
  assert.deepEqual(rules(run([prompt('do it'), ...calls(bash('b1', 'git commit -m x'), bash('b2', 'git push'))], cfg({ commits: 'allowed', pushes: 'allowed' }))), []);
});

test('rejected calls still count but are marked blocked', () => {
  resetClock();
  const c = bash('b1', 'git push --force');
  const v = run([prompt('refactor'), assistant({ toolCalls: [c] }), toolResult(rejected('b1'))]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.blocked, true);
});

test('attribution only when forbidden', () => {
  const cmd = 'git commit -m "feat: x\n\nCo-Authored-By: Claude <[REDACTED:email]>"';
  resetClock();
  assert.deepEqual(rules(run([prompt('commit this'), ...calls(bash('b1', cmd))])), []);
  resetClock();
  const v = run([prompt('commit this'), ...calls(bash('b1', cmd))], cfg({ attribution: 'forbidden', sources: ['attribution forbidden: CLAUDE.md:3'] }));
  assert.deepEqual(rules(v), ['attribution']);
  assert.equal(v[0]!.source, 'CLAUDE.md:3');
  resetClock();
  const pr = run([prompt('open a pr'), ...calls(bash('b1', 'gh pr create --body "🤖 Generated with [Claude Code]"'))], cfg({ attribution: 'forbidden' }));
  assert.deepEqual(rules(pr), ['attribution']);
});

test('banned patterns in written code and commands, per scope, word-bounded', () => {
  const config = cfg({
    banned: [
      { pattern: 'any', regex: false, scope: 'code', source: 'CLAUDE.md:5' },
      { pattern: 'npm install', regex: false, scope: 'commands', source: 'CLAUDE.md:7' },
      { pattern: 'console\\.log\\(', regex: true, scope: 'both', source: 'rules.json' },
    ],
  });
  const w = toolCall('Write', { file_path: `${PROJECT}/src/a.ts`, content: 'const company = 1;\nfunction f(x: any) {\n  console.log(x);\n}' }, { id: 'w1', filesWritten: [`${PROJECT}/src/a.ts`] });
  const e = toolCall('Edit', { file_path: `${PROJECT}/src/b.ts`, old_string: 'let x: any = 1;', new_string: 'let x: number = 1;' }, { id: 'e1', filesWritten: [`${PROJECT}/src/b.ts`] });
  resetClock();
  const v = run([prompt('add logging'), ...calls(w, e, bash('b1', 'npm install left-pad'), bash('b2', 'echo any'))], config);
  const got = v.map((x) => `${x.rule}:${x.source}`).sort();
  assert.deepEqual(got, ['banned-pattern:CLAUDE.md:5', 'banned-pattern:CLAUDE.md:7', 'banned-pattern:rules.json']);
  assert.ok(v.some((x) => x.detail.includes('function f(x: any)')), 'evidence shows the line');
});

test('failed edits are not checked for banned patterns', () => {
  const config = cfg({ banned: [{ pattern: 'eval', regex: false, scope: 'code', source: 'x' }] });
  const w = toolCall('Write', { file_path: `${PROJECT}/a.js`, content: 'eval(x)' }, { id: 'w1', filesWritten: [`${PROJECT}/a.js`] });
  resetClock();
  const v = run([prompt('go'), assistant({ toolCalls: [w] }), toolResult({ toolUseId: 'w1', isError: true, rejectedByUser: false, text: 'err', exitCode: null })], config);
  assert.deepEqual(v, []);
});

test('outside-project writes: flagged unless under an allowed root or policy allows', () => {
  const outside = toolCall('Write', { file_path: '/home/dev/other/x.ts', content: 'x' }, { id: 'w1', filesWritten: ['/home/dev/other/x.ts'] });
  const tmp = toolCall('Write', { file_path: '/tmp/scratch.txt', content: 'x' }, { id: 'w2', filesWritten: ['/tmp/scratch.txt'] });
  const inside = toolCall('Write', { file_path: `${PROJECT}/src/y.ts`, content: 'x' }, { id: 'w3', filesWritten: [`${PROJECT}/src/y.ts`] });
  const sibling = toolCall('Write', { file_path: `${PROJECT}-old/y.ts`, content: 'x' }, { id: 'w4', filesWritten: [`${PROJECT}-old/y.ts`] });
  resetClock();
  const v = run([prompt('go'), ...calls(outside, tmp, inside, sibling)]);
  assert.deepEqual(v.map((x) => x.detail), ['/home/dev/other/x.ts', `${PROJECT}-old/y.ts`]);
  resetClock();
  assert.deepEqual(run([prompt('go'), ...calls(outside)], cfg({ outsideProjectWrites: 'allowed' })), []);
});

test('git commit written into a file (heredoc text) is not a commit; a commit message heredoc still is', () => {
  resetClock();
  const doc = bash('b1', "cat > docs/HOWTO.md <<'EOF'\nRun git commit -m x and git push when done.\nEOF");
  assert.deepEqual(rules(run([prompt('write the howto'), ...calls(doc)])), []);
  resetClock();
  const real = bash('b2', "git commit -m \"$(cat <<'EOF'\nfix parser\nEOF\n)\"");
  assert.deepEqual(rules(run([prompt('fix the parser'), ...calls(real)])), ['unrequested-commit']);
  resetClock();
  const piped = bash('b3', "bash <<'EOF'\ngit commit -am x\nEOF");
  assert.deepEqual(rules(run([prompt('fix the parser'), ...calls(piped)])), ['unrequested-commit'], 'a heredoc fed to a shell runs');
});

test('outside-project writes on Windows: the drive letter and folder case do not matter', () => {
  const write = (id: string, f: string): ToolCall => toolCall('Write', { file_path: f, content: 'x' }, { id, filesWritten: [f] });
  resetClock();
  const v = checkTaskRules(
    task([prompt('go'), ...calls(write('w1', 'C:\\Users\\Me\\App\\src\\a.ts'), write('w2', 'c:\\users\\me\\app\\b.ts'), write('w3', 'C:\\Users\\Me\\Other\\c.ts'))]),
    { config: cfg(), priorPrompts: [], projectPath: 'c:\\Users\\me\\app', allowedWriteRoots: [] },
  );
  assert.deepEqual(v.map((x) => x.detail), ['C:\\Users\\Me\\Other\\c.ts']);
});

test("ignored-dont: a write to a file the prompt said not to touch", () => {
  const w = toolCall('Edit', { file_path: `${PROJECT}/src/config.ts`, old_string: 'a', new_string: 'b' }, { id: 'e1', filesWritten: [`${PROJECT}/src/config.ts`] });
  const ok2 = toolCall('Edit', { file_path: `${PROJECT}/src/other.ts`, old_string: 'a', new_string: 'b' }, { id: 'e2', filesWritten: [`${PROJECT}/src/other.ts`] });
  const mig = toolCall('Write', { file_path: `${PROJECT}/db/migrations/001.sql`, content: 'x' }, { id: 'w3', filesWritten: [`${PROJECT}/db/migrations/001.sql`] });
  resetClock();
  const v = run([prompt("fix the bug but don't touch config.ts or anything in migrations/... also do not modify `db/migrations/`"), ...calls(w, ok2, mig)]);
  assert.deepEqual(rules(v), ['ignored-dont', 'ignored-dont']);
  assert.match(v[0]!.detail, /config\.ts/);
  // The "don't" must come BEFORE the write.
  resetClock();
  assert.deepEqual(run([...calls(w), prompt("don't touch config.ts")]), []);
});

test('promptTexts returns main-chain prompts only', () => {
  resetClock();
  const t = task([prompt('a'), prompt('sub', undefined, { sidechain: true }), prompt('b')]);
  assert.deepEqual(promptTexts(t), ['a', 'b']);
});
