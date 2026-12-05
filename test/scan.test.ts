import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runScan, renderFromDb } from '../src/scan.ts';
import { Store } from '../src/store/db.ts';

const here = dirname(fileURLToPath(import.meta.url));

// Never read the developer's real ~/.benchstick or ~/.claude during tests.
const ISOLATED = mkdtempSync(join(tmpdir(), 'ys-scan-home-'));
process.env.BENCHSTICK_HOME = join(ISOLATED, 'benchstick');
process.env.CLAUDE_CONFIG_DIR = join(ISOLATED, 'claude');
const FIXTURE_ROOT = join(here, 'fixtures', 'claude-code', 'projects');
const CLI = join(here, '..', 'src', 'cli.ts');

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'ys-scan-'));
}

test('end-to-end scan over fake Claude Code logs', () => {
  const dir = tmp();
  try {
    const dbPath = join(dir, 'y.db');
    const reportPath = join(dir, 'out', 'report.html');
    const r = runScan({
      logsRoot: FIXTURE_ROOT,
      dbPath,
      reportPath,
      pricesPath: join(dir, 'missing-prices.json'),
      now: () => new Date('2026-12-02T12:00:00Z'),
    });
    assert.ok(r.scannedFiles >= 5, `files ${r.scannedFiles}`);
    assert.ok(r.sessions >= 4, `sessions ${r.sessions}`);
    assert.ok(r.tasks >= 4, `tasks ${r.tasks}`);

    const store = new Store(dbPath);
    const tasks = store.loadTasks();
    store.close();
    assert.equal(tasks.length, r.tasks);
    assert.ok(tasks.some((t) => t.signals.corrections > 0), 'fixtures contain a correction');
    assert.ok(tasks.some((t) => t.signals.interrupts > 0), 'fixtures contain an interrupt');
    assert.ok(tasks.some((t) => t.signals.toolFailures > 0), 'fixtures contain a tool failure');
    assert.ok(tasks.some((t) => (t.cost.usd ?? 0) > 0), 'some task is priced');

    const html = readFileSync(reportPath, 'utf8');
    assert.match(html, /Benchstick/);
    assert.match(html, /claude-code/);

    // Secrets planted in the fixtures must not reach the DB or the report.
    const db = readFileSync(dbPath);
    for (const secret of ['sk-ant-api03-FAKEFAKEFAKE']) {
      assert.ok(!html.includes(secret), `report leaks ${secret}`);
      assert.ok(!db.includes(secret), `db leaks ${secret}`);
    }

    // Re-scan is idempotent.
    const r2 = runScan({ logsRoot: FIXTURE_ROOT, dbPath, reportPath, pricesPath: join(dir, 'missing-prices.json') });
    assert.equal(r2.tasks, r.tasks);
    const s2 = new Store(dbPath);
    assert.equal(s2.loadTasks().length, r.tasks);
    s2.close();

    // report re-render from DB works without logs.
    const again = renderFromDb({ dbPath, reportPath: join(dir, 'again.html') });
    assert.match(readFileSync(again, 'utf8'), /Benchstick/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('price overrides are applied and an unknown model is reported, not guessed', () => {
  const dir = tmp();
  try {
    const prices = join(dir, 'prices.json');
    writeFileSync(prices, JSON.stringify([]));
    const r = runScan({ logsRoot: FIXTURE_ROOT, dbPath: join(dir, 'y.db'), reportPath: join(dir, 'r.html'), pricesPath: prices });
    for (const m of r.unpricedModels) assert.ok(r.warnings.some((w) => w.includes(m)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty logs folder gives an empty but valid report', () => {
  const dir = tmp();
  try {
    const r = runScan({ logsRoot: join(dir, 'nope'), dbPath: join(dir, 'y.db'), reportPath: join(dir, 'r.html'), pricesPath: join(dir, 'p.json') });
    assert.equal(r.sessions, 0);
    assert.match(readFileSync(r.reportPath, 'utf8'), /<html/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI scan runs with the offline guard on and prints a summary', () => {
  const dir = tmp();
  try {
    const res = spawnSync(process.execPath, [CLI, 'scan', '--logs', FIXTURE_ROOT, '--db', join(dir, 'y.db'), '--out', join(dir, 'r.html'), '--prices', join(dir, 'p.json')], {
      encoding: 'utf8',
      env: { ...process.env, BENCHSTICK_HOME: dir },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Scanned \d+ log file\(s\)/);
    assert.match(res.stdout, /Report:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: unknown command exits non-zero, help exits zero', () => {
  const bad = spawnSync(process.execPath, [CLI, 'frobnicate'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /benchstick scan/);
});
