import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySettings, ChecksConfigError, loadChecksFile, parseChecksFile } from '../../src/grade/config.ts';
import { detectChecks, isTestFile, testFileCommandFor, type FileReader } from '../../src/grade/detect.ts';
import { parseTestCounts } from '../../src/grade/test-output.ts';

function reader(files: Record<string, string>): FileReader {
  return { read: (p) => files[p] ?? null, exists: (p) => p in files };
}

const pkg = (o: object): string => JSON.stringify(o);

test('node: scripts become checks, run with the lockfile\'s package manager', () => {
  const c = detectChecks(
    reader({
      'package.json': pkg({ scripts: { build: 'tsc -b', typecheck: 'tsc --noEmit', lint: 'eslint .', test: 'vitest run' }, devDependencies: { vitest: '^3' } }),
      'pnpm-lock.yaml': '',
    }),
  );
  assert.deepEqual(
    c.checks.map((x) => [x.kind, x.command]),
    [
      ['build', 'pnpm run build'],
      ['typecheck', 'pnpm run typecheck'],
      ['lint', 'pnpm run lint'],
      ['test', 'pnpm run test'],
    ],
  );
  assert.equal(c.testFileCommand, 'npx --no-install vitest run {file}');
  assert.equal(c.setupCommand, null, 'installing dependencies is never guessed');
  assert.ok(c.keepIgnored.includes('node_modules'));
});

test('node: npm placeholder test is skipped; tsc fallback; node --test file runner; jest', () => {
  const a = detectChecks(reader({ 'package.json': pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' }, devDependencies: { typescript: '5' } }), 'tsconfig.json': '{}' }));
  assert.deepEqual(a.checks.map((x) => x.command), ['npx --no-install tsc --noEmit -p tsconfig.json']);
  assert.ok(a.notes.some((n) => /placeholder/.test(n)));
  const b = detectChecks(reader({ 'package.json': pkg({ scripts: { test: 'node --test "test/**/*.test.ts"' } }) }));
  assert.equal(b.checks[0]?.command, 'npm test');
  assert.equal(b.testFileCommand, 'node --test {file}');
  const j = detectChecks(reader({ 'package.json': pkg({ scripts: { test: 'jest' } }), 'yarn.lock': '' }));
  assert.equal(j.checks[0]?.command, 'yarn run test');
  assert.match(j.testFileCommand ?? '', /jest --runTestsByPath \{file\}/);
  const unknown = detectChecks(reader({ 'package.json': pkg({ scripts: { test: './run-tests.sh' } }) }));
  assert.equal(unknown.testFileCommand, null);
  assert.ok(unknown.notes.some((n) => /testFileCommand/.test(n)));
});

test('node: vite / next apps get a visual start command', () => {
  const v = detectChecks(reader({ 'package.json': pkg({ scripts: { dev: 'vite' }, devDependencies: { vite: '6' } }) }));
  assert.match(v.visual?.start ?? '', /vite .*--port \{port\}/);
  const n = detectChecks(reader({ 'package.json': pkg({ scripts: { dev: 'next dev' }, dependencies: { next: '15' } }) }));
  assert.match(n.visual?.start ?? '', /next dev .*\{port\}/);
  assert.equal(detectChecks(reader({ 'package.json': pkg({ scripts: {} }) })).visual, null);
});

test('rust, go, python and make detection; all offline-safe', () => {
  const r = detectChecks(reader({ 'Cargo.toml': '[package]' }));
  assert.ok(r.checks.every((c) => c.command.includes('--offline')));
  assert.deepEqual(r.checks.map((c) => c.kind), ['build', 'lint', 'test']);
  const g = detectChecks(reader({ 'go.mod': 'module x' }));
  assert.equal(g.testFileCommand, 'go test ./{dir}');
  const p = detectChecks(reader({ 'pyproject.toml': '[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n' }));
  assert.deepEqual(p.checks.map((c) => c.command), ['mypy .', 'ruff check .', 'python -m pytest -q']);
  assert.equal(p.testFileCommand, 'python -m pytest -q {file}');
  const m = detectChecks(reader({ Makefile: 'build:\n\tcc x.c\ntest: build\n\t./t\nVAR := 1\n' }));
  assert.deepEqual(m.checks.map((c) => c.command), ['make build', 'make test']);
  const none = detectChecks(reader({}));
  assert.equal(none.checks.length, 0);
  assert.ok(none.notes.some((n) => /checks\.json/.test(n)));
});

test('testFileCommandFor quotes paths; isTestFile', () => {
  assert.equal(testFileCommandFor('node --test {file}', "test/it's.test.ts"), "node --test 'test/it'\\''s.test.ts'");
  assert.equal(testFileCommandFor('go test ./{dir}', 'pkg/a/a_test.go'), "go test ./'pkg/a'");
  for (const f of ['test/a.test.ts', 'src/a.spec.js', '__tests__/x.js', 'pkg/a_test.go', 'tests/test_x.py', 'test_y.py']) assert.ok(isTestFile(f), f);
  for (const f of ['src/a.ts', 'src/testing.ts', 'contest.py']) assert.ok(!isTestFile(f), f);
});

test('checks.json: strict validation', () => {
  assert.throws(() => parseChecksFile({ nope: 1 }), ChecksConfigError);
  assert.throws(() => parseChecksFile({ projects: { '/r': { checks: [{ name: 'x', kind: 'deploy', command: 'x' }] } } }), /kind/);
  assert.throws(() => parseChecksFile({ projects: { '/r': { testFileCommand: 'npm test' } } }), /\{file\}/);
  assert.throws(() => parseChecksFile({ projects: { '/r': { visual: { start: 'npm run dev' } } } }), /\{port\}/);
  assert.throws(() => parseChecksFile({ projects: { '/r': { keepIgnored: ['../x'] } } }), /relative/);
  assert.throws(() => parseChecksFile({ projects: { '/r': { typo: 1 } } }), /unknown key "typo"/);
  const dir = mkdtempSync(join(tmpdir(), 'ys-checks-'));
  writeFileSync(join(dir, 'bad.json'), '{oops');
  assert.throws(() => loadChecksFile(join(dir, 'bad.json')), /not valid JSON/);
  assert.deepEqual(loadChecksFile(join(dir, 'missing.json')), { default: {}, projects: {} });
});

test('checks.json: your settings win over detection', () => {
  const detected = detectChecks(reader({ 'package.json': pkg({ scripts: { lint: 'eslint .', test: 'jest' } }) }));
  const file = parseChecksFile({
    default: { setupCommand: 'npm ci' },
    projects: { '/repo': { disable: ['lint'], checks: [{ name: 'e2e', kind: 'test', command: 'npm run e2e' }], testFileCommand: 'npx jest {file}', visual: { start: 'npm run dev -- --port {port}', paths: ['/', '/pricing'] } } },
  });
  const c = applySettings(detected, file, '/repo');
  assert.deepEqual(c.checks.map((x) => x.name), ['npm test', 'e2e']);
  assert.equal(c.setupCommand, 'npm ci');
  assert.equal(c.testFileCommand, 'npx jest {file}');
  assert.deepEqual(c.visual?.paths, ['/', '/pricing']);
  assert.equal(c.visual?.source, 'user');
  assert.equal(applySettings(detected, file, '/repo', 'pnpm i').setupCommand, 'pnpm i', 'the command line wins');
  const off = applySettings(detected, parseChecksFile({ projects: { '/repo': { replaceDetected: true, visual: false } } }), '/repo');
  assert.equal(off.checks.length, 0);
  assert.equal(off.visual, null);
});

test('test counts from common runners', () => {
  assert.deepEqual(parseTestCounts('ℹ tests 3\nℹ pass 2\nℹ fail 1\n'), { passed: 2, failed: 1 });
  assert.deepEqual(parseTestCounts('Tests:       1 failed, 12 passed, 13 total'), { passed: 12, failed: 1 });
  assert.deepEqual(parseTestCounts(' Tests  2 failed | 5 passed (7)'), { passed: 5, failed: 2 });
  assert.deepEqual(parseTestCounts('test result: ok. 3 passed; 0 failed; 0 ignored\ntest result: FAILED. 1 passed; 2 failed;'), { passed: 4, failed: 2 });
  assert.deepEqual(parseTestCounts('==== 1 failed, 9 passed in 0.31s ===='), { passed: 9, failed: 1 });
  assert.deepEqual(parseTestCounts('  4 passing (12ms)\n  1 failing\n'), { passed: 4, failed: 1 });
  assert.deepEqual(parseTestCounts('ok  \texample.com/a\t0.1s\nFAIL\texample.com/b\t0.2s\n'), { passed: 1, failed: 1 });
  assert.equal(parseTestCounts('compiled fine'), null);
});
