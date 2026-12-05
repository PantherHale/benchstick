import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import {
  basename,
  escapeHtml,
  formatDuration,
  formatMoney,
  formatPercent,
  renderReport,
  type ReportInput,
} from '../../src/report/html.ts';
import { writeReport } from '../../src/report/write.ts';
import { many, scored } from '../helpers/scored-task.ts';

const FIXTURE = new URL('../fixtures/report/scored-tasks.json', import.meta.url);

function input(tasks: ScoredTask[], extra: Partial<ReportInput> = {}): ReportInput {
  return {
    generatedAt: '2026-12-01T12:34:56.000Z',
    scannedFiles: 12,
    sessions: 4,
    tasks,
    warnings: [],
    priceTableDate: '2026-11-01',
    ...extra,
  };
}

function assertOffline(html: string): void {
  for (const bad of ['http://', 'https://', '//cdn', '<link', 'src=', '@import', 'url(']) {
    assert.ok(!html.includes(bad), `report must not contain ${JSON.stringify(bad)}`);
  }
}

test('escapeHtml escapes all HTML-significant characters', () => {
  assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(escapeHtml(`a"b'c&d\`e`), 'a&quot;b&#39;c&amp;d&#96;e');
  assert.equal(escapeHtml('&amp;'), '&amp;amp;'); // no double-decode shortcuts
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('format helpers', () => {
  assert.equal(formatPercent(0.234), '23%');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatPercent(0.001), '<1%');
  assert.equal(formatPercent(null), '—');
  assert.equal(formatMoney(0), '$0.00');
  assert.equal(formatMoney(0.004), '<$0.01');
  assert.equal(formatMoney(0.005), '$0.01');
  assert.equal(formatMoney(12.345), '$12.35');
  assert.equal(formatMoney(1234.5), '$1,234.50');
  assert.equal(formatMoney(null), '—');
  assert.equal(formatDuration(252_000), '4m 12s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(3_780_000), '1h 3m');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(400), '<1s');
  assert.equal(formatDuration(null), '—');
  assert.equal(basename('/home/dev/projects/alpha'), 'alpha');
  assert.equal(basename('/home/dev/projects/alpha/'), 'alpha');
  assert.equal(basename('C:\\Users\\dev\\proj'), 'proj');
  assert.equal(basename(null), '(unknown project)');
});

test('XSS: log text is escaped everywhere it appears', () => {
  const evil = '<script>alert(1)</script> "onload=alert(2) \'x\' <img onerror=alert(3)>';
  const tasks = [
    scored({ prompt: evil, model: '<b>m"odel</b>', projectPath: '/tmp/<svg onload=alert(4)>"proj' }),
  ];
  tasks[0]!.cost.unpricedModels = ['<i>bad-model</i>'];
  const html = renderReport(input(tasks, { warnings: ['line 3: <script>evil()</script>'], priceTableDate: '<x>"' }));
  assert.ok(!html.includes('<script>alert'), 'raw script from prompt');
  assert.ok(!html.includes('<script>evil'), 'raw script from warning');
  assert.ok(!html.includes('<img'), 'raw img');
  assert.ok(!html.includes('<svg'), 'raw svg');
  assert.ok(!html.includes('<b>m'), 'raw model');
  assert.ok(!html.includes('<i>bad'), 'raw unpriced model');
  assert.ok(!html.includes('"onload='), 'attribute breakout via double quote');
  assert.ok(!html.includes('<x>'), 'price table date');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&quot;onload=alert(2)'));
  // The only <script> tag is our own sorter at the end.
  assert.equal(html.match(/<script/g)?.length, 1);
});

test('offline: no external resources; dark mode present', () => {
  const html = renderReport(input(many(3, {})));
  assertOffline(html);
  assert.ok(html.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('<meta charset="utf-8">'));
});

test('key sections: header, honesty box, setup table, projects, recent, warnings', () => {
  const tasks = [
    ...many(20, { model: 'claude-sonnet-4-5', projectPath: '/home/dev/projects/alpha', usd: 0.5 }),
    ...many(3, { model: 'claude-haiku-4-5', projectPath: '/home/dev/projects/beta', usd: null, unpricedModels: ['claude-haiku-4-5'] }),
  ];
  const html = renderReport(input(tasks, { warnings: ['unknown entry type "foo"'] }));
  assert.ok(html.includes('<h1>Benchstick scan</h1>'));
  assert.ok(html.includes('2026-12-01 12:34 UTC'));
  assert.ok(html.includes('12 files scanned'));
  assert.ok(html.includes('4 sessions'));
  assert.ok(html.includes('23 tasks'));
  assert.ok(html.includes('Offline scan · nothing left this machine'));
  assert.ok(html.includes('These are observational numbers.'));
  assert.ok(html.includes('Every rate has a 95% interval under it'));
  assert.ok(html.includes('Correction detection is English-only'));
  assert.ok(html.includes('fewer than 20 tasks'));
  assert.ok(html.includes('price table dated 2026-11-01'));
  assert.ok(html.includes("subscription users don't pay this"));
  for (const h of ['Correction rate', 'Interrupt rate', 'Tool failure rate', 'Rework rate', 'Median cost', 'Total cost', 'Median time', 'Median turns']) {
    assert.ok(html.includes(`>${h}</th>`), h);
  }
  // Insufficient row muted + tagged; sufficient row not.
  assert.match(html, /<tr class="insufficient"><td class="l" data-v="claude-code \+ claude-haiku-4-5">claude-code \+ claude-haiku-4-5<span class="tag">not enough data<\/span>/);
  assert.match(html, /<tr><td class="l" data-v="claude-code \+ claude-sonnet-4-5">claude-code \+ claude-sonnet-4-5<\/td>/);
  assert.ok(html.includes('$10.00')); // sonnet total
  assert.ok(html.includes('3 unpriced'));
  // Projects: basename + muted full path.
  assert.ok(html.includes('<section id="projects">'));
  assert.ok(html.includes('<span class="private">alpha</span> <span class="meta">· 20 tasks</span><span class="path">/home/dev/projects/alpha</span>'));
  // Recent + warnings.
  assert.ok(html.includes('<section id="recent">'));
  assert.ok(html.includes('<details><summary>2 warnings</summary>'));
  assert.ok(html.includes('unknown entry type &quot;foo&quot;'));
  assert.ok(html.includes('<code>claude-haiku-4-5</code> (3 tasks)'));
});

test('recent tasks: last 50 by startedAt, prompt cut to 120 chars', () => {
  const tasks = many(60, (i) => ({
    prompt: `P${String(i).padStart(2, '0')} ` + 'x'.repeat(200),
    startedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
  }));
  const html = renderReport(input(tasks));
  const recent = html.slice(html.indexOf('<section id="recent">'), html.indexOf('<section id="warnings">'));
  assert.equal(recent.match(/<td class="l prompt"/g)?.length, 50);
  assert.ok(recent.includes('P59 '));
  assert.ok(recent.includes('P10 '));
  assert.ok(!recent.includes('P09 '));
  assert.ok(recent.indexOf('P59 ') < recent.indexOf('P58 '), 'newest first');
  assert.ok(recent.includes('P59 ' + 'x'.repeat(116) + '…<'));
});

test('empty scan renders without crashing', () => {
  const html = renderReport(input([]));
  assert.ok(html.includes('No tasks.'));
  assertOffline(html);
});

test('fixture: renders to a temp file via writeReport', () => {
  const tasks = JSON.parse(readFileSync(FIXTURE, 'utf8')) as ScoredTask[];
  const html = renderReport(input(tasks, { warnings: ['fake-session-2.jsonl line 14: unparseable JSON'] }));
  const dir = mkdtempSync(join(tmpdir(), 'benchstick-report-'));
  try {
    const out = writeReport(html, join(dir, 'nested', 'deeper', 'report.html'));
    assert.ok(isAbsolute(out));
    assert.ok(existsSync(out));
    const written = readFileSync(out, 'utf8');
    assert.equal(written, html);
    assertOffline(written);
    // Fixture: 20 sonnet tasks (enough), 6 haiku tasks (not enough). Subagent haiku usage is ignored.
    assert.match(written, /<tr><td class="l" data-v="claude-code \+ claude-sonnet-4-5">[^<]*<\/td><td data-v="20">20<\/td>/);
    assert.match(written, /<tr class="insufficient"><td class="l" data-v="claude-code \+ claude-haiku-4-5">[^<]*<span class="tag">not enough data<\/span><\/td><td data-v="6">6<\/td>/);
    assert.ok(written.includes('&lt;T&gt; generics &amp; &quot;strict&quot; types'));
    assert.ok(written.includes('(unknown project)'));
    assert.ok(written.includes('<code>claude-future-9</code> (1 task)'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
