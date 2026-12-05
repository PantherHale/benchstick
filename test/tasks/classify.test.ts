import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTask, difficultyBand, isWorkFile, stratumKey, stratumLabel } from '../../src/tasks/classify.ts';
import { assistant, ok, prompt, read, resetClock, slash, task, toolCall, toolResult } from '../helpers/build-session.ts';
import type { ToolCall } from '../../src/types.ts';

let n = 0;
function w(file: string, lines = 5): ToolCall {
  const content = Array.from({ length: lines }, (_, i) => `line ${i} of ${file}`).join('\n');
  return toolCall('Write', { file_path: file, content }, { id: `w${++n}`, filesWritten: [file] });
}

function mk(promptText: string, calls: ToolCall[], extra: Parameters<typeof task>[0] = []) {
  resetClock();
  return task([prompt(promptText), assistant({ toolCalls: calls }), toolResult(calls.map((c) => ok(c.id))), ...extra]);
}

const sh = (command: string): ToolCall => toolCall('Bash', { command }, { id: `b${++n}`, command });

test('code written through shell commands counts: a game script written with a heredoc is game code, not research', () => {
  const body = Array.from({ length: 12 }, (_, i) => `local part${i} = Instance.new("Part")`).join('\n');
  const c = classifyTask(mk('add the shop system', [sh(`cd ~/Documents/GPU_Tycoon && cat > src/server/Shop.server.luau <<'EOF'\n${body}\nEOF`)]));
  assert.equal(c.type, 'game');
  assert.equal(c.band, 'small');
  assert.equal(c.filesWritten, 1);
  assert.equal(c.linesAdded, 12);
  assert.ok(c.reasons.includes('shell commands wrote 1 file'));
});

test('a shell write to a file the Edit tool also wrote is counted once; temp files and output do not count', () => {
  const both = classifyTask(mk('update the parser', [w('/r/src/parser.ts', 3), sh("sed -i 's/a/b/' src/parser.ts")]));
  assert.equal(both.filesWritten, 1);
  const question = classifyTask(mk('how does the cache work?', [sh("cat > /tmp/probe.ts <<'EOF'\nconsole.log(1)\nEOF"), sh('npm test > out.txt 2>&1')]));
  assert.equal(question.band, 'no-code');
  assert.equal(question.type, 'research');
});

test('agent notes, temp files and throwaway probes are not the work: a question answered with a ledger note stays a question', () => {
  const ledgerOnly = classifyTask(mk('why is the build slow?', [sh("cat >> docs/design/WORK_LEDGER.md <<'EOF'\nverify: build is slow because of X\nEOF")]));
  assert.equal(ledgerOnly.band, 'no-code');
  assert.equal(ledgerOnly.type, 'research');
  assert.ok(ledgerOnly.reasons.includes('left out 1 note, temp or scratch file'));

  const withProbe = classifyTask(mk('fix the chart bug', [w('/r/src/chart.ts', 3), w('/r/e2e/zz-tmp-shot.spec.ts', 30), w('/r/scripts/cnt.tmp.cjs', 5)]));
  assert.equal(withProbe.filesWritten, 1);
  assert.equal(withProbe.linesAdded, 3);

  const scratch = classifyTask(mk('what does this regex match?', [w('C:\\Users\\me\\AppData\\Local\\Temp\\claude\\s\\scratchpad\\try.ts', 4)]));
  assert.equal(scratch.band, 'no-code');
  // Ordinary names that only contain the letters stay: template.ts, temperature.ts.
  assert.equal(classifyTask(mk('add the email template', [w('/r/src/template.ts', 3), w('/r/src/temperature.ts', 3)])).filesWritten, 2);
});

test('real code named temp or scratch, or in a temp/ folder of the project, is the work', () => {
  for (const p of ['/r/src/temp.ts', '/r/sensors/temp_converter.py', '/r/scratch.py', '/r/src/temp/units.ts']) {
    assert.equal(isWorkFile(p), true, p);
  }
  for (const p of ['/r/x.tmp.mjs', '/r/.tmp-shots.mjs', '/r/notes_tmp.md', '/r/e2e/zz_probe.spec.ts', '.claude/plans/a.md', '/home/me/.claude/projects/p/memory/m.md']) {
    assert.equal(isWorkFile(p), false, p);
  }
});

test('with the project folder known, a shell write and a tool write of the same file count once', () => {
  const c = classifyTask(mk('update the readme', [w('C:\\p\\README.md', 3), sh("sed -i 's/a/b/' README.md"), sh("cd docs && sed -i 's/a/b/' README.md")]), { cwd: 'c:\\p' });
  assert.equal(c.filesWritten, 2, 'README.md and docs/README.md');
});

test('difficulty band thresholds', () => {
  assert.equal(difficultyBand(0, 0), 'no-code');
  assert.equal(difficultyBand(1, 40), 'small');
  assert.equal(difficultyBand(1, 41), 'medium');
  assert.equal(difficultyBand(4, 250), 'medium');
  assert.equal(difficultyBand(5, 10), 'large');
  assert.equal(difficultyBand(2, 251), 'large');
});

test('bug fix: keyword + code file', () => {
  const c = classifyTask(mk('The login crashes with a TypeError, please fix it', [w('/r/src/login.ts', 8)]));
  assert.equal(c.type, 'bugfix');
  assert.equal(c.band, 'small');
  assert.equal(c.language, 'en');
  assert.ok(c.reasons.some((r) => r.includes('bugfix')));
});

test('tests: keyword and test files agree -> high confidence', () => {
  const c = classifyTask(mk('add unit tests for the parser', [w('/r/test/parser.test.ts', 30), w('/r/test/lexer.test.ts', 30)]));
  assert.equal(c.type, 'tests');
  assert.equal(c.confidence, 'high');
  assert.equal(c.band, 'medium');
  assert.equal(c.filesWritten, 2);
  assert.equal(c.linesAdded, 60);
});

test('ui by files alone', () => {
  const c = classifyTask(mk('make it nicer', [w('/r/src/Header.tsx'), w('/r/src/header.css')]));
  assert.equal(c.type, 'ui');
});

test('docs, infra, game, refactor', () => {
  assert.equal(classifyTask(mk('update the README with install steps', [w('/r/README.md')])).type, 'docs');
  assert.equal(classifyTask(mk('set up CI', [w('/r/.github/workflows/ci.yml'), w('/r/Dockerfile')])).type, 'infra');
  assert.equal(classifyTask(mk('make the player jump higher', [w('/r/src/Player.luau')])).type, 'game');
  assert.equal(classifyTask(mk('refactor the store into smaller modules', [w('/r/src/store.ts'), w('/r/src/store-io.ts')])).type, 'refactor');
});

test('no files written: research or review, never a build type', () => {
  resetClock();
  const r = classifyTask(task([prompt('why does the build fail on CI? explain'), assistant({ toolCalls: [read('r1', '/r/a.ts')] }), toolResult(ok('r1'))]));
  assert.equal(r.type, 'research');
  assert.equal(r.band, 'no-code');
  const rv = classifyTask(mk('review my PR please', []));
  assert.equal(rv.type, 'review');
  const fallback = classifyTask(mk('hmm', []));
  assert.equal(fallback.type, 'research');
  assert.equal(fallback.confidence, 'low');
});

test('nothing matches but code was written -> feature (low confidence)', () => {
  const c = classifyTask(mk('the thing from yesterday', [w('/r/src/x.ts')]));
  assert.equal(c.type, 'feature');
  assert.equal(c.confidence, 'low');
});

test('non-English prompt: keywords skipped, files decide, confidence low', () => {
  const c = classifyTask(mk('bhai yeh test file mein naya case add karo, abhi kaam nahi kar raha', [w('/r/test/a.test.ts')]));
  assert.equal(c.language, 'other');
  assert.equal(c.type, 'tests');
  assert.equal(c.confidence, 'low');
  assert.ok(c.reasons.some((r) => r.includes('not English')));
});

test('a leading slash command is not the opening prompt; failed writes do not count', () => {
  resetClock();
  const bad = w('/r/src/a.ts');
  const t = task([slash('/clear'), prompt('fix the crash in a.ts'), assistant({ toolCalls: [bad] }), toolResult({ toolUseId: bad.id, isError: true, rejectedByUser: false, text: 'err', exitCode: null })]);
  const c = classifyTask(t);
  assert.equal(c.filesWritten, 0);
  assert.equal(c.band, 'no-code');
  assert.equal(c.type, 'research', 'a "fix" with no successful edits is an investigation');
});

test('stratum key and label', () => {
  assert.equal(stratumKey({ type: 'bugfix', band: 'small' }), 'bugfix/small');
  assert.equal(stratumLabel({ type: 'bugfix', band: 'small' }), 'Bug fix · small');
});
