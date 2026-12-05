/**
 * Builds throwaway git repositories with controlled commit dates for tests.
 *
 * Tests (not src/) may run the real `git` binary: it is only used to CREATE
 * fixtures. Benchstick itself reads them with src/survival/git.ts, which never
 * runs a subprocess.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const DAY = 86_400;

export class FakeRepo {
  readonly dir: string;
  constructor(dir?: string, opts: { branch?: string } = {}) {
    this.dir = dir ?? mkdtempSync(join(tmpdir(), 'ys-git-'));
    mkdirSync(this.dir, { recursive: true });
    this.git('init', '-q', '-b', opts.branch ?? 'main');
    this.git('config', 'user.name', 'Fake Dev');
    this.git('config', 'user.email', 'dev@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir } });
  }

  write(rel: string, content: string): void {
    const p = join(this.dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }

  remove(rel: string): void {
    this.git('rm', '-q', rel);
  }

  /** Commit everything with author+committer date = `when` (ISO or Date). Returns the sha. */
  commit(message: string, when: string | Date): string {
    const iso = typeof when === 'string' ? when : when.toISOString();
    this.git('add', '-A');
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], {
      cwd: this.dir,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
    });
    return this.git('rev-parse', 'HEAD').trim();
  }

  /** `git merge --no-ff` with a controlled date. */
  merge(branch: string, when: string): string {
    execFileSync('git', ['merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch], {
      cwd: this.dir,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
    return this.git('rev-parse', 'HEAD').trim();
  }

  /** Pack everything (exercises pack + delta reading). */
  gc(): void {
    this.git('gc', '-q', '--aggressive', '--prune=now');
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function isoPlusDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY * 1000).toISOString();
}
