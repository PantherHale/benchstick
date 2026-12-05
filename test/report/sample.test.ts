/**
 * The shipped sample report (docs/sample/report.html, made by
 * scripts/sample-report.ts) must stay clearly fake: labelled as a sample,
 * fictional model names only, no paths from the machine that built it.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SAMPLE = join(import.meta.dirname, '..', '..', 'docs', 'sample', 'report.html');

test('sample report: labelled as invented data at the top of the page', { skip: !existsSync(SAMPLE) && 'not built' }, () => {
  const html = readFileSync(SAMPLE, 'utf8');
  const body = html.indexOf('<body');
  const banner = html.indexOf('<strong>Sample report.</strong>');
  assert.ok(body >= 0 && banner > body && banner - body < 300, 'banner is the first thing in <body>');
  assert.match(html, /Every number here is invented/);
});

test('sample report: fictional model names only, no real ones', { skip: !existsSync(SAMPLE) && 'not built' }, () => {
  const html = readFileSync(SAMPLE, 'utf8');
  assert.doesNotMatch(html, /claude-(opus|sonnet|haiku|fable|mythos)|gpt-\d|gemini-\d|grok-\d|deepseek|qwen/i);
  assert.match(html, /alpha-large/);
});

test('sample report: no paths from the build machine', { skip: !existsSync(SAMPLE) && 'not built' }, () => {
  const html = readFileSync(SAMPLE, 'utf8');
  assert.doesNotMatch(html, /\/tmp\/|\/home\/user|\/root\/|benchstick-sample/);
});
