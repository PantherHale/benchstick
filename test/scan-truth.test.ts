/**
 * End-to-end P1: fake Claude Code logs + a fake git repository, scanned by the
 * real CLI (offline guard ON). Proves survival works with no subprocess and no
 * network, and that classification, rule checks and survival reach the DB and
 * the report.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store/db.ts';
import { runScan } from '../src/scan.ts';
import { FakeRepo } from './helpers/fake-git.ts';
import { writeFakeSession } from './helpers/fake-log.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const DAY = 86_400_000;
const ago = (days: number, hours = 0): string => new Date(Date.now() - days * DAY + hours * 3_600_000).toISOString();

const AI_LINES = [
  'export function parseConfig(text: string) {',
  '  const entries = text.split("\\n").filter(Boolean);',
  '  return entries.map((e) => e.split("="));',
  '}',
  'export const CONFIG_VERSION = 3;',
];

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ys-e2e-'));
  const repo = new FakeRepo(join(root, 'app'));
  const logs = join(root, 'logs');
  const claudeDir = join(root, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  // Instruction file in the project: forbids attribution and bans `var`.
  repo.write('CLAUDE.md', "# Rules\n- Don't add Co-Authored-By lines.\n- Never use `var`.\n");
  repo.write('src/old.ts', 'export const oldValue = 1;\n');
  repo.commit('baseline', ago(45));

  const file = join(repo.dir, 'src', 'config.ts');
  writeFakeSession(logs, '55555555-aaaa-4bbb-8ccc-000000000001', repo.dir, [
    { kind: 'prompt', text: 'add a config parser in src/config.ts', at: ago(40) },
    { kind: 'tool', name: 'Write', input: { file_path: file, content: AI_LINES.join('\n') + '\nvar legacyFlag = true;\n' }, at: ago(40, 0.1) },
    { kind: 'tool', name: 'Bash', input: { command: 'git add -A && git commit -m "add parser\n\nCo-Authored-By: Claude <noreply@anthropic.com>"' }, at: ago(40, 0.2) },
  ]);
  // The commit the AI made (same content) lands on trunk.
  repo.write('src/config.ts', AI_LINES.join('\n') + '\nvar legacyFlag = true;\n');
  repo.commit('add parser', ago(40, 0.2));
  // Day 3 after landing: CONFIG_VERSION and legacyFlag removed.
  repo.write('src/config.ts', AI_LINES.slice(0, 4).join('\n') + '\n');
  repo.commit('cleanup', ago(37));
  repo.gc();
  return { root, repo, logs, claudeDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('CLI scan with the offline guard on measures survival, rules and type from a real .git', () => {
  const env = setup();
  try {
    const db = join(env.root, 'y.db');
    const out = join(env.root, 'r.html');
    const res = spawnSync(
      process.execPath,
      [CLI, 'scan', '--logs', env.logs, '--db', db, '--out', out, '--prices', join(env.root, 'none.json'), '--rules', join(env.root, 'none-rules.json')],
      { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: env.claudeDir, BENCHSTICK_HOME: join(env.root, 'home') } },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes('OFFLINE VIOLATION'), res.stderr);
    assert.match(res.stdout, /Code survival: 1 task\(s\) measured/);

    const store = new Store(db);
    const [t] = store.loadTasks();
    store.close();
    assert.ok(t?.truth, 'truth stored');
    const s = t.truth.survival!;
    assert.equal(s.status, 'measured', JSON.stringify(s));
    assert.equal(s.landedLines, 5, '4 significant parser lines + legacyFlag');
    assert.deepEqual(s.checkpoints.map((c) => c.survivedLines), [3, 3]);
    assert.equal(t.truth.classification.type, 'feature');
    assert.equal(t.truth.classification.band, 'small');
    const rules = t.truth.violations!.map((v) => v.rule).sort();
    assert.deepEqual(rules, ['attribution', 'banned-pattern', 'unrequested-commit']);
    assert.ok(t.truth.violations!.find((v) => v.rule === 'attribution')!.source.endsWith('CLAUDE.md:2'));

    const html = readFileSync(out, 'utf8');
    assert.ok(html.includes('Committed without being asked: 1'));
    assert.ok(html.includes('Added AI attribution you forbid: 1'));
    assert.ok(html.includes('landed on trunk: 1'));
  } finally {
    env.cleanup();
  }
});

test('a re-scan keeps final survival results even after the repository is gone', () => {
  const env = setup();
  try {
    const db = join(env.root, 'y.db');
    const opts = {
      logsRoot: env.logs,
      dbPath: db,
      reportPath: join(env.root, 'r.html'),
      pricesPath: join(env.root, 'none.json'),
      rulesPath: join(env.root, 'none-rules.json'),
    };
    process.env.CLAUDE_CONFIG_DIR = env.claudeDir;
    const first = runScan(opts);
    assert.equal(first.survival.measured, 1);
    rmSync(join(env.repo.dir, '.git'), { recursive: true, force: true });
    const second = runScan(opts);
    assert.equal(second.survival.kept, 1);
    assert.equal(second.survival.measured, 0);
    const store = new Store(db);
    assert.equal(store.loadTasks()[0]!.truth!.survival!.status, 'measured');
    store.close();

    // --skip-survival leaves stored values alone.
    const third = runScan({ ...opts, skipSurvival: true });
    assert.equal(third.survival.skipped, true);
  } finally {
    env.cleanup();
  }
});

test('an invalid rules.json stops the scan with a clear message', () => {
  const env = setup();
  try {
    const rules = join(env.root, 'rules.json');
    writeFileSync(rules, '{"commits":"maybe"}');
    const res = spawnSync(process.execPath, [CLI, 'scan', '--logs', env.logs, '--db', join(env.root, 'y.db'), '--out', join(env.root, 'r.html'), '--rules', rules], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: env.claudeDir, BENCHSTICK_HOME: join(env.root, 'home') },
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /"commits" must be one of/);
  } finally {
    env.cleanup();
  }
});
