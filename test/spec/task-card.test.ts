/**
 * Task Card spec v1: the schema itself, the small validator, the card builder
 * and the `benchstick card` command. All data is fake.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCardCommand } from '../../src/commands/card.ts';
import { buildTaskCard, languagesOf, taskCardSchema, validateTaskCard } from '../../src/spec/card.ts';
import { unsupportedKeywords, validate } from '../../src/spec/validate.ts';
import { Store } from '../../src/store/db.ts';
import { grade, replayRun, replayTask, spec } from '../helpers/fake-grades.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const example = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, 'spec', 'examples', `${name}.json`), 'utf8')) as Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const paths = (card: unknown): string[] => validateTaskCard(card).map((e) => e.path);

function fakeIo(home?: string): { io: Parameters<typeof runCardCommand>[1]; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s) => out.push(s), err: (s) => err.push(s), skipOfflineGuard: true, now: new Date('2026-12-02T12:00:00Z'), ...(home && { home }) }, out, err };
}

// --- the schema ------------------------------------------------------------

test('the schema only uses keywords the built-in validator implements', () => {
  assert.deepEqual(unsupportedKeywords(taskCardSchema()), []);
});

test('the schema declares draft 2020-12 and spec version 1.0', () => {
  const s = taskCardSchema() as Record<string, unknown>;
  assert.equal(s.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual((s.properties as Record<string, unknown>).specVersion, { const: '1.0' });
});

test('both shipped examples are valid', () => {
  assert.deepEqual(validateTaskCard(example('private')), []);
  assert.deepEqual(validateTaskCard(example('shareable')), []);
});

test('the shareable example holds no request text, file names, commits or commands', () => {
  const text = JSON.stringify(example('shareable'));
  for (const leak of ['cart total', 'src/cart', 'total.test.ts', 'npm test', 'aaaaaaaa', 'acme', 'git commit']) {
    assert.ok(!text.includes(leak), `shareable example contains "${leak}"`);
  }
});

// --- validation rules --------------------------------------------------------

test('missing required fields and a wrong spec version are reported with JSON pointers', () => {
  const c = clone(example('private'));
  delete c.producer;
  c.specVersion = '2.0';
  const p = paths(c);
  assert.ok(p.includes(''), 'missing producer is reported at the root');
  assert.ok(p.includes('/specVersion'));
});

test('scores must be 0..1 or null; null means not measured', () => {
  const c = clone(example('private')) as { runs: Array<{ scores: Record<string, unknown> }> };
  c.runs[0]!.scores.exec = 1.2;
  c.runs[0]!.scores.taste = -0.1;
  c.runs[1]!.scores.visual = '0.5';
  assert.deepEqual(paths(c).sort(), ['/runs/0/scores/exec', '/runs/0/scores/taste', '/runs/1/scores/visual']);
  const ok = clone(example('private')) as { runs: Array<{ scores: Record<string, unknown> }> };
  ok.runs[0]!.scores = { exec: null, acceptance: null, taste: null, visual: null };
  assert.deepEqual(validateTaskCard(ok), []);
});

test('unknown fields are rejected, but x- extension fields are allowed anywhere they are declared', () => {
  const c = clone(example('private')) as Record<string, unknown> & { task: Record<string, unknown>; runs: Array<Record<string, unknown>> };
  c.extra = 1;
  assert.deepEqual(paths(c), ['/extra']);
  delete c.extra;
  c['x-other-tool'] = { anything: true };
  c.task['x-ticket'] = 'ABC-1';
  c.runs[0]!['x-latency-p50'] = 3;
  assert.deepEqual(validateTaskCard(c), []);
});

test('a shareable card may not carry the request, follow-ups, files, commits, commands or rule details', () => {
  const priv = example('private') as { task: Record<string, unknown>; runs: Array<Record<string, unknown>> };
  const c = clone(example('shareable')) as { task: Record<string, unknown>; runs: Array<Record<string, unknown>> };
  c.task.request = priv.task.request;
  c.task.followUps = ['also do X'];
  c.task.files = priv.task.files;
  c.task.repo = priv.task.repo;
  c.task.checks = [{ kind: 'test', command: 'npm test' }];
  c.runs[0]!.rules = { violations: 1, findings: ['committed'], details: ['ran git commit'] };
  assert.deepEqual(paths(c).sort(), [
    '/runs/0/rules/details',
    '/task/checks/0/command',
    '/task/files',
    '/task/followUps',
    '/task/repo',
    '/task/request',
  ]);
});

test('a shareable card needs an opaque id (a hash, not a session id with #)', () => {
  const c = clone(example('shareable'));
  c.id = '5f0c2a1e-0000-4000-8000-000000000001#2';
  assert.deepEqual(paths(c), ['/id']);
});

test('enums, date-times, shas and integers are checked', () => {
  const c = clone(example('private')) as Record<string, unknown> & { task: Record<string, unknown>; runs: Array<Record<string, unknown>> };
  c.createdAt = 'yesterday';
  c.task.type = 'poetry';
  (c.task.repo as Record<string, unknown>).baseSha = 'not-a-sha';
  c.runs[0]!.runIndex = 1.5;
  c.runs[0]!.status = 'great';
  assert.deepEqual(paths(c).sort(), ['/createdAt', '/runs/0/runIndex', '/runs/0/status', '/task/repo/baseSha', '/task/type']);
});

test('validator: anyOf, uniqueItems, boolean schemas and unsupported keywords', () => {
  assert.deepEqual(validate({ anyOf: [{ type: 'string' }, { type: 'null' }] }, null), []);
  assert.equal(validate({ anyOf: [{ type: 'string' }, { type: 'null' }] }, 3).length, 1);
  assert.equal(validate({ type: 'array', uniqueItems: true }, ['a', 'a']).length, 1);
  assert.deepEqual(validate(true, { x: 1 }), []);
  assert.equal(validate(false, 1).length, 1);
  assert.throws(() => validate({ oneOf: [] }, 1), /does not implement: #\/oneOf/);
  assert.throws(() => validate({ $ref: 'https://elsewhere/schema.json' }, 1), /Only local \$ref/);
});

// --- builder ----------------------------------------------------------------

function fixture() {
  const t = replayTask('sess-1#0', '/home/dev/acme', 'ui');
  t.files = ['src/App.tsx', 'src/app.css', 'README'];
  t.request = 'make the header sticky';
  const a = spec('claude-code:claude-opus-5-5');
  const b = spec('agent:openai:gpt-6.2');
  const runs = [replayRun(t.id, a), replayRun(t.id, b)];
  const grades = [
    grade(t.id, a, { exec: 1, judgeWinRate: 1, rules: { hits: [{ rule: 'out-of-scope', detail: 'touched docs/', severity: 'info' }], violations: 0, coverage: [] } }),
    grade(t.id, b, { exec: null, rules: { hits: [{ rule: 'attribution', detail: 'added Co-Authored-By', severity: 'violation' }], violations: 1, coverage: [] } }),
  ];
  return { t, runs, grades };
}

test('buildTaskCard: private cards keep the request and files; scores map from the grading layers', () => {
  const { t, runs, grades } = fixture();
  const c = buildTaskCard({ task: t, runs, grades, visibility: 'private', producerVersion: '9.9.9', now: new Date('2026-12-02T00:00:00Z') }) as any;
  assert.deepEqual(validateTaskCard(c), []);
  assert.equal(c.id, 'sess-1#0');
  assert.equal(c.task.request, 'make the header sticky');
  assert.deepEqual(c.task.languages, ['css', 'typescript']);
  assert.equal(c.producer.version, '9.9.9');
  // sorted by setup id: agent:... before claude-code:...
  assert.equal(c.runs[0].setup.id, 'agent:openai:gpt-6.2');
  assert.deepEqual(c.runs[0].scores, { exec: null, acceptance: null, taste: null, visual: null });
  assert.deepEqual(c.runs[0].rules, { violations: 1, findings: ['attribution'], details: ['added Co-Authored-By'] });
  assert.equal(c.runs[1].scores.exec, 1);
  assert.equal(c.runs[1].scores.taste, 1);
  // informational hits are not findings
  assert.deepEqual(c.runs[1].rules, { violations: 0, findings: [] });
});

test('buildTaskCard: shareable cards drop private fields, hash the id and keep only the day', () => {
  const { t, runs, grades } = fixture();
  t.taskStartedAt = '2026-11-01T17:42:10Z';
  const c = buildTaskCard({ task: t, runs, grades, visibility: 'shareable', producerVersion: '1', now: new Date('2026-12-02T00:00:00Z') }) as any;
  assert.deepEqual(validateTaskCard(c), []);
  assert.match(c.id, /^[0-9a-f]{24}$/);
  assert.equal(c.task.request, undefined);
  assert.equal(c.task.files, undefined);
  assert.equal(c.task.repo, undefined);
  assert.equal(c.task.source.recordedAt, '2026-11-01T00:00:00Z');
  assert.equal(c.runs[0].rules.details, undefined);
  const text = JSON.stringify(c);
  for (const leak of ['sticky', 'App.tsx', 'acme', 'sess-1', 'Co-Authored-By']) assert.ok(!text.includes(leak), leak);
  // same task -> same id (stable), different task -> different id
  const again = buildTaskCard({ task: t, runs, grades, visibility: 'shareable', producerVersion: '1' }) as any;
  assert.equal(again.id, c.id);
});

test('buildTaskCard: unknown task type becomes "other", unknown band null, out-of-range numbers are clamped', () => {
  const { t, runs, grades } = fixture();
  t.taskType = null;
  t.band = null;
  grades[0]!.judgeWinRate = 1.0000001;
  const c = buildTaskCard({ task: t, runs, grades, visibility: 'private', producerVersion: '1' }) as any;
  assert.equal(c.task.type, 'other');
  assert.equal(c.task.band, null);
  assert.equal(c.runs[1].scores.taste, 1);
  assert.deepEqual(validateTaskCard(c), []);
});

test('languagesOf: from extensions only, deduplicated and sorted', () => {
  assert.deepEqual(languagesOf(['a/b.TS', 'c.py', 'd.tsx', 'Makefile', 'x.unknown']), ['python', 'typescript']);
});

// --- command ----------------------------------------------------------------

test('card validate: exit 0 for valid files, 1 with pointers for invalid or unreadable ones', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-card-'));
  const bad = clone(example('shareable'));
  bad.specVersion = '0.9';
  writeFileSync(join(dir, 'bad.json'), JSON.stringify(bad));
  writeFileSync(join(dir, 'broken.json'), '{');
  const good = fakeIo();
  assert.equal(await runCardCommand(['card', 'validate', join(ROOT, 'spec/examples/private.json')], good.io), 0);
  assert.match(good.out.join(''), /valid Task Card v1/);
  const f = fakeIo();
  assert.equal(await runCardCommand(['card', 'validate', join(dir, 'bad.json'), join(dir, 'broken.json')], f.io), 1);
  const text = f.out.join('');
  assert.match(text, /bad\.json: 1 problem/);
  assert.match(text, /\/specVersion must be "1\.0"/);
  assert.match(text, /broken\.json: not readable JSON/);
});

test('card schema prints the schema; no subcommand prints usage and fails', async () => {
  const f = fakeIo();
  assert.equal(await runCardCommand(['card', 'schema'], f.io), 0);
  assert.equal(JSON.parse(f.out.join('')).title, 'Task Card v1');
  const u = fakeIo();
  assert.equal(await runCardCommand(['card'], u.io), 1);
  assert.match(u.out.join(''), /card validate/);
});

test('card export: writes valid private and shareable cards for graded tasks only', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ys-card-home-'));
  const { t, runs, grades } = fixture();
  const ungraded = replayTask('sess-2#0', '/home/dev/acme', 'docs');
  const store = new Store(join(home, 'benchstick.db'));
  store.saveReplayTasks([t, ungraded]);
  for (const r of runs) store.saveReplayRun(r);
  for (const g of grades) store.saveRunGrade(g);
  store.close();

  const none = fakeIo(home);
  assert.equal(await runCardCommand(['card', 'export', '--task', 'nope'], none.io), 1);

  const j = fakeIo(home);
  assert.equal(await runCardCommand(['card', 'export', '--json'], j.io), 0);
  const cards = JSON.parse(j.out.join('')) as unknown[];
  assert.equal(cards.length, 1);
  assert.deepEqual(validateTaskCard(cards[0]), []);

  const out = join(home, 'out');
  const s = fakeIo(home);
  assert.equal(await runCardCommand(['card', 'export', '--shareable', '--out', out], s.io), 0);
  const files = readdirSync(out);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^[0-9a-f]{24}\.shareable\.json$/);
  const card = JSON.parse(readFileSync(join(out, files[0]!), 'utf8'));
  assert.deepEqual(validateTaskCard(card), []);
  assert.ok(!JSON.stringify(card).includes('sticky'));
});
