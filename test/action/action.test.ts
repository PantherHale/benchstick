/**
 * Static checks of the GitHub Action (it has not been run on GitHub; see action/README.md)
 * and the shared-suite import it relies on. Fake data only.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSuiteCommand, type SuiteIo } from '../../src/commands/suite.ts';
import { cardToReplayTask, SuiteCardError } from '../../src/share/suite.ts';
import { Store } from '../../src/store/db.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const action = readFileSync(join(ROOT, 'action', 'action.yml'), 'utf8');
const workflow = readFileSync(join(ROOT, 'action', 'example-workflow.yml'), 'utf8');
const example = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(ROOT, 'spec', 'examples', `${name}.json`), 'utf8')) as Record<string, unknown>;

function declaredInputs(): string[] {
  const block = action.split(/^inputs:\n/m)[1]!.split(/^\S/m)[0]!;
  return [...block.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1]!);
}

test('action: every ${{ inputs.x }} is declared; setups and budget are required with no default', () => {
  const declared = declaredInputs();
  for (const m of action.matchAll(/\$\{\{\s*inputs\.([a-z0-9-]+)\s*\}\}/g)) assert.ok(declared.includes(m[1]!), `undeclared input ${m[1]}`);
  for (const req of ['setups', 'budget']) {
    const block = action.split(new RegExp(`^  ${req}:\\n`, 'm'))[1]!.split(/^ {2}\S/m)[0]!;
    assert.match(block, /required: true/);
    assert.doesNotMatch(block, /default:/);
  }
});

test('action: inputs reach shell scripts only through env (no ${{ }} inside run: blocks)', () => {
  const runBlocks = action.split(/^\s+run: \|\n/m).slice(1).map((b) => b.split(/^\s{4}- /m)[0]!);
  assert.ok(runBlocks.length >= 4);
  for (const b of runBlocks) assert.doesNotMatch(b, /\$\{\{/, 'expression interpolated into a script');
});

test('action: every benchstick subcommand it calls exists in the CLI', () => {
  const cli = readFileSync(join(ROOT, 'src', 'cli.ts'), 'utf8');
  const used = new Set([...action.matchAll(/\$BENCHSTICK_CLI ([a-z]+)/g)].map((m) => m[1]!));
  assert.deepEqual([...used].sort(), ['card', 'grade', 'impact', 'recommend', 'report', 'run', 'suite']);
  for (const cmd of used) assert.ok(cli.includes(`'${cmd}'`), `cli.ts has no "${cmd}" command`);
});

test('example workflow: full history, read-only token, no pull_request_target, keys from secrets', () => {
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow.replace(/^\s*#.*$/gm, ''), /pull_request_target/);
  for (const m of workflow.matchAll(/_API_KEY: (.+)$/gm)) assert.match(m[1]!, /^\$\{\{ secrets\.[A-Z_]+ \}\}$/);
});

test('suite: private cards become approved replay tasks; shareable cards are refused', async () => {
  const t = cardToReplayTask(example('private'), { repoRoot: '/w/repo', trunkRef: 'main', now: new Date('2026-12-03T00:00:00Z') });
  assert.equal(t.repoRoot, '/w/repo');
  assert.ok(t.baseSha && t.request.length > 0 && t.replayable);
  assert.throws(() => cardToReplayTask(example('shareable'), { repoRoot: '/w' }), SuiteCardError);
  assert.throws(() => cardToReplayTask({ nope: 1 }, { repoRoot: '/w' }), /not a valid Task Card/);

  const home = mkdtempSync(join(tmpdir(), 'cal-suite-'));
  const dir = join(home, 'suite');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.json'), JSON.stringify(example('private')));
  writeFileSync(join(dir, 'b.json'), JSON.stringify(example('shareable')));
  const out: string[] = [];
  const err: string[] = [];
  const io: SuiteIo = { out: (s) => out.push(s), err: (s) => err.push(s), home, skipOfflineGuard: true };
  assert.equal(await runSuiteCommand(['suite', 'import', dir, '--repo', home], io), 2);
  assert.match(out.join(''), /Imported 1 task\(s\); 1 approved/);
  assert.match(err.join(''), /b\.json: skipped/);
  const store = new Store(join(home, 'benchstick.db'));
  try {
    assert.equal(store.loadReplayTasks('approved').length, 1);
  } finally {
    store.close();
  }
  assert.equal(await runSuiteCommand(['suite', 'import', dir], io), 1);
});
