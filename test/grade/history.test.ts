import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitRepo } from '../../src/survival/git.ts';
import { commitReader, diffTrees, futureTests, keptTests, relation } from '../../src/grade/history.ts';
import { detectChecks } from '../../src/grade/detect.ts';
import { FakeRepo } from '../helpers/fake-git.ts';

const day = (d: number): string => new Date(Date.parse('2026-03-01T00:00:00Z') + d * 86_400_000).toISOString();

function scenario(): { repo: FakeRepo; base: string; accepted: string; later: string[] } {
  const r = new FakeRepo();
  r.write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  r.write('src/config.ts', 'export const a = 1;\n');
  r.write('src/other.ts', 'export const o = 1;\n');
  r.write('test/old.test.ts', 'old\n');
  const base = r.commit('base', day(0));
  r.write('src/config.ts', 'export const a = 1;\nexport function parseConfig(t: string) { return t; }\n');
  r.write('test/config.test.ts', "import { parseConfig } from '../src/config.ts';\n");
  const accepted = r.commit('ai work', day(1));
  const later: string[] = [];
  r.write('test/parse-more.test.ts', "import { parseConfig } from '../src/config.ts';\n// later\n");
  r.write('test/unrelated.test.ts', "import { o } from '../src/other.ts';\n");
  later.push(r.commit('more tests', day(5)));
  r.write('test/parse-more.test.ts', "import { parseConfig } from '../src/config.ts';\n// even later\n");
  later.push(r.commit('edit tests', day(6)));
  r.write('test/config.test.ts', "import { parseConfig } from '../src/config.ts';\n// v2\n");
  later.push(r.commit('change kept test', day(7)));
  r.write('test/too-late.test.ts', "import { parseConfig } from '../src/config.ts';\n");
  later.push(r.commit('too late', day(200)));
  return { repo: r, base, accepted, later };
}

test('diffTrees lists added / modified / deleted files recursively', () => {
  const s = scenario();
  const g = GitRepo.open(s.repo.dir)!;
  try {
    const ch = diffTrees(g, g.readCommit(s.base).tree, g.readCommit(s.accepted).tree);
    assert.deepEqual(ch.map((c) => [c.path, c.status]), [['src/config.ts', 'M'], ['test/config.test.ts', 'A']]);
    const all = diffTrees(g, null, g.readCommit(s.base).tree);
    assert.equal(all.length, 4);
    assert.ok(all.every((c) => c.status === 'A'));
  } finally {
    g.close();
    s.repo.cleanup();
  }
});

test('kept tests: test files committed with the accepted result', () => {
  const s = scenario();
  const g = GitRepo.open(s.repo.dir)!;
  try {
    const k = keptTests({ repo: g, baseSha: s.base, acceptedSha: s.accepted, taskFiles: ['src/config.ts'], interveningCommits: 0 });
    assert.deepEqual(k.map((f) => f.path), ['test/config.test.ts']);
    assert.match(k[0]?.content ?? '', /parseConfig/);
    assert.equal(k[0]?.commit, s.accepted);
    // With other commits mixed in, only related test files count.
    const strict = keptTests({ repo: g, baseSha: s.base, acceptedSha: s.accepted, taskFiles: ['src/nothing.ts'], interveningCommits: 2 });
    assert.deepEqual(strict, []);
  } finally {
    g.close();
    s.repo.cleanup();
  }
});

test('future tests: related, inside the window, earliest version, not the kept ones unchanged', () => {
  const s = scenario();
  const g = GitRepo.open(s.repo.dir)!;
  try {
    const trunk = g.trunkRef()!;
    const f = futureTests({ repo: g, trunkSha: trunk.sha, acceptedSha: s.accepted, taskFiles: ['src/config.ts'] });
    assert.deepEqual(f.files.map((x) => x.path).sort(), ['test/config.test.ts', 'test/parse-more.test.ts']);
    const more = f.files.find((x) => x.path === 'test/parse-more.test.ts')!;
    assert.match(more.content, /\/\/ later/, 'earliest version after the accepted commit');
    assert.equal(more.commit, s.later[0]);
    assert.match(more.reason, /imports src\/config\.ts/);
    assert.ok(!f.files.some((x) => x.path === 'test/unrelated.test.ts'));
    assert.ok(!f.files.some((x) => x.path === 'test/too-late.test.ts'), 'outside the 60-day window');
    const wide = futureTests({ repo: g, trunkSha: trunk.sha, acceptedSha: s.accepted, taskFiles: ['src/config.ts'], windowDays: 365 });
    assert.ok(wide.files.some((x) => x.path === 'test/too-late.test.ts'));
    const none = futureTests({ repo: g, trunkSha: s.accepted, acceptedSha: s.accepted, taskFiles: ['src/config.ts'] });
    assert.equal(none.files.length, 0);
    assert.match(none.note ?? '', /no trunk commits/);
    const off = futureTests({ repo: g, trunkSha: s.base, acceptedSha: s.accepted, taskFiles: ['src/config.ts'] });
    assert.match(off.note ?? '', /not on the first-parent/);
  } finally {
    g.close();
    s.repo.cleanup();
  }
});

test('relation: names, imports, python, go package', () => {
  assert.match(relation('test/config.test.ts', '', ['src/config.ts']) ?? '', /named after/);
  assert.match(relation('tests/test_config.py', '', ['app/config.py']) ?? '', /named after/);
  assert.match(relation('tests/test_x.py', 'from app.config import load\n', ['app/config.py']) ?? '', /imports/);
  assert.match(relation('pkg/a/b_test.go', 'package a', ['pkg/a/a.go']) ?? '', /same Go package/);
  assert.match(relation('test/x.test.ts', "const c = require('../lib/index')", ['lib/index.ts']) ?? '', /imports/, 'index files name their folder: lib');
  assert.equal(relation('test/x.test.ts', "import y from './y'", ['src/config.ts']), null);
});

test('commitReader lets detection read a commit without a checkout', () => {
  const s = scenario();
  const g = GitRepo.open(s.repo.dir)!;
  try {
    const r = commitReader(g, s.base);
    assert.equal(r.exists('package.json'), true);
    assert.equal(r.read('missing'), null);
    assert.equal(detectChecks(r).testFileCommand, 'node --test {file}');
  } finally {
    g.close();
    s.repo.cleanup();
  }
});
