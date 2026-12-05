import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyDelta, findRepository, GitReadError, GitRepo, repoRelative } from '../../src/survival/git.ts';
import { FakeRepo } from '../helpers/fake-git.ts';

function gitShow(dir: string, spec: string): string {
  return execFileSync('git', ['show', spec], { cwd: dir, encoding: 'utf8' });
}

function buildHistory(r: FakeRepo, commits = 15): string[] {
  let body = Array.from({ length: 200 }, (_, i) => `export const value${i} = ${i}; // filler text to make deltas`).join('\n');
  r.write('src/a.ts', body + '\n');
  r.write('docs/readme.md', '# hello\n');
  const shas = [r.commit('init', '2026-01-01T00:00:00Z')];
  for (let k = 1; k < commits; k++) {
    body = body.replace(`value${k * 3} = ${k * 3}`, `value${k * 3} = ${k * 1000}`);
    r.write('src/a.ts', body + '\n');
    if (k % 5 === 0) r.write(`src/new${k}.ts`, `export const n${k} = true;\n`);
    shas.push(r.commit(`change ${k}`, new Date(Date.parse('2026-01-02T00:00:00Z') + k * 3_600_000)));
  }
  return shas;
}

function checkAllBlobsMatch(r: FakeRepo, repo: GitRepo, shas: string[]): void {
  for (const sha of shas) {
    const blob = repo.blobShaAt(sha, 'src/a.ts');
    assert.ok(blob, `blob at ${sha}`);
    assert.equal(repo.readBlob(blob).toString('utf8'), gitShow(r.dir, `${sha}:src/a.ts`));
  }
}

test('reads loose objects: commits, trees, blobs, first-parent history', () => {
  const r = new FakeRepo();
  try {
    const shas = buildHistory(r, 6);
    const repo = GitRepo.open(join(r.dir, 'src'))!;
    assert.ok(repo, 'found from a subfolder');
    assert.equal(repo.workTree, r.dir);
    const trunk = repo.trunkRef()!;
    assert.equal(trunk.ref, 'refs/heads/main');
    assert.equal(trunk.sha, shas[shas.length - 1]);
    const hist = repo.firstParentHistory(trunk.sha);
    assert.deepEqual(hist.map((c) => c.sha), [...shas].reverse());
    assert.equal(hist[hist.length - 1]!.committerTime, Date.parse('2026-01-01T00:00:00Z') / 1000);
    assert.equal(hist[hist.length - 1]!.parents.length, 0);
    checkAllBlobsMatch(r, repo, shas);
    assert.equal(repo.blobShaAt(shas[0]!, 'src/missing.ts'), null);
    assert.equal(repo.blobShaAt(shas[0]!, 'src'), null, 'a directory is not a blob');
    assert.equal(repo.blobShaAt(shas[0]!, 'src/a.ts/deeper'), null);
    repo.close();
  } finally {
    r.cleanup();
  }
});

test('reads packed objects with delta chains after gc, and packed-refs', () => {
  const r = new FakeRepo();
  try {
    const shas = buildHistory(r, 25);
    r.git('tag', '-a', 'v1', '-m', 'release', shas[3]!);
    r.gc(); // packs objects (with OFS_DELTA chains) and packs refs
    const repo = GitRepo.open(r.dir)!;
    assert.equal(repo.resolveRef('refs/heads/main'), shas[shas.length - 1], 'from packed-refs');
    checkAllBlobsMatch(r, repo, shas);
    // Annotated tag peels to its commit.
    const tagSha = repo.resolveRef('refs/tags/v1')!;
    assert.equal(repo.readCommit(tagSha).sha, shas[3]);
    repo.close();
  } finally {
    r.cleanup();
  }
});

test('REF_DELTA objects (repack.useDeltaBaseOffset=false) are read', () => {
  const r = new FakeRepo();
  try {
    const shas = buildHistory(r, 8);
    // Repack without OFS deltas: forces REF_DELTA entries.
    execFileSync('git', ['-c', 'repack.useDeltaBaseOffset=false', 'repack', '-a', '-d', '-f', '-q'], { cwd: r.dir });
    const repo = GitRepo.open(r.dir)!;
    checkAllBlobsMatch(r, repo, shas);
    repo.close();
  } finally {
    r.cleanup();
  }
});

test('origin/HEAD is preferred as trunk; HEAD is the fallback', () => {
  const r = new FakeRepo(undefined, { branch: 'feature' });
  try {
    const shas = buildHistory(r, 3);
    let repo = GitRepo.open(r.dir)!;
    assert.deepEqual(repo.trunkRef(), { ref: 'HEAD', sha: shas[2] });
    r.git('update-ref', 'refs/remotes/origin/develop', shas[1]!);
    r.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    repo = GitRepo.open(r.dir)!;
    assert.deepEqual(repo.trunkRef(), { ref: 'refs/remotes/origin/develop', sha: shas[1] });
  } finally {
    r.cleanup();
  }
});

test('linked worktree (.git file + commondir)', () => {
  const r = new FakeRepo();
  const wt = mkdtempSync(join(tmpdir(), 'ys-wt-'));
  try {
    const shas = buildHistory(r, 3);
    rmSync(wt, { recursive: true, force: true });
    r.git('worktree', 'add', '-q', '-b', 'side', wt, shas[1]!);
    const repo = GitRepo.open(join(wt, 'src'))!;
    assert.equal(repo.workTree, wt);
    assert.notEqual(repo.gitDir, repo.commonDir);
    assert.equal(repo.resolveRef('HEAD'), shas[1]);
    assert.equal(repo.resolveRef('refs/heads/main'), shas[2]);
    checkAllBlobsMatch(r, repo, shas);
  } finally {
    r.cleanup();
    rmSync(wt, { recursive: true, force: true });
  }
});

test('shallow clone: history stops at the boundary instead of failing', () => {
  const r = new FakeRepo();
  const clone = mkdtempSync(join(tmpdir(), 'ys-shallow-'));
  try {
    buildHistory(r, 6);
    rmSync(clone, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth', '2', `file://${r.dir}`, clone]);
    const repo = GitRepo.open(clone)!;
    const head = repo.resolveRef('HEAD')!;
    assert.equal(repo.firstParentHistory(head).length, 2);
  } finally {
    r.cleanup();
    rmSync(clone, { recursive: true, force: true });
  }
});

test('not a repository, SHA-256 and reftable are refused clearly', () => {
  const plain = mkdtempSync(join(tmpdir(), 'ys-plain-'));
  try {
    assert.equal(GitRepo.open(join(plain, 'missing', 'file.ts')), null);
    // Fake a sha256 repo by config only.
    mkdirSync(join(plain, '.git', 'objects'), { recursive: true });
    writeFileSync(join(plain, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(plain, '.git', 'config'), '[extensions]\n\tobjectformat = sha256\n');
    assert.throws(() => GitRepo.open(plain), (e: unknown) => e instanceof GitReadError && /SHA-256/.test(e.message));
    writeFileSync(join(plain, '.git', 'config'), '[extensions]\n\trefstorage = reftable\n');
    assert.throws(() => GitRepo.open(plain), /reftable/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('missing object -> GitReadError', () => {
  const r = new FakeRepo();
  try {
    buildHistory(r, 2);
    const repo = GitRepo.open(r.dir)!;
    assert.throws(() => repo.readObject('0'.repeat(40)), GitReadError);
    assert.throws(() => repo.readObject('nope'), GitReadError);
    assert.equal(repo.hasObject('0'.repeat(40)), false);
  } finally {
    r.cleanup();
  }
});

test('findRepository walks up through deleted folders', () => {
  const r = new FakeRepo();
  try {
    buildHistory(r, 1);
    assert.equal(findRepository(join(r.dir, 'gone', 'deeper', 'x.ts'))?.workTree, r.dir);
  } finally {
    r.cleanup();
  }
});

test('repoRelative', () => {
  assert.equal(repoRelative('/a/b', '/a/b/src/x.ts'), 'src/x.ts');
  assert.equal(repoRelative('/a/b', 'src/x.ts'), 'src/x.ts');
  assert.equal(repoRelative('/a/b', '/a/bc/x.ts'), null);
  assert.equal(repoRelative('/a/b', '/a/b'), null);
  assert.equal(repoRelative('/a/b', '/a/x.ts'), null);
});

test('applyDelta: copy + insert, and corrupt deltas throw', () => {
  const base = Buffer.from('hello world');
  // base size 11, result size 11: copy "hello " (off 0, size 6) + insert "there"
  const delta = Buffer.from([11, 11, 0x80 | 0x10, 6, 5, ...Buffer.from('there')]);
  assert.equal(applyDelta(base, delta).toString(), 'hello there');
  assert.throws(() => applyDelta(base, Buffer.from([10, 1, 1, 0x41])), GitReadError, 'base size mismatch');
  assert.throws(() => applyDelta(base, Buffer.from([11, 1, 0])), GitReadError, 'opcode 0');
  assert.throws(() => applyDelta(base, Buffer.from([11, 3, 0x80 | 0x01 | 0x10, 10, 5])), GitReadError, 'copy out of range');
});
