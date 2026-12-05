import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScan, renderFromDb } from '../src/scan.ts';

const ISOLATED = mkdtempSync(join(tmpdir(), 'cal-cost-home-'));
process.env.BENCHSTICK_HOME = join(ISOLATED, 'benchstick');
process.env.CLAUDE_CONFIG_DIR = join(ISOLATED, 'claude');

const SID = '33333333-aaaa-4bbb-8ccc-000000000003';
const line = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: SID, cwd: '/home/dev/app', ...o });

test('a full scan compares its prices with the tool\'s own total inside the run\'s window, and shows effort levels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cal-cost-'));
  try {
    const root = join(dir, 'projects', '-home-dev-app');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, `${SID}.jsonl`),
      [
        line({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', turnOrigin: 'human', message: { role: 'user', content: 'fix the login bug' } }),
        line({ type: 'api-request', id: 'r1', timestamp: '2026-12-01T10:00:01.000Z', querySource: 'sdk', params: { model: 'claude-opus-5-5', output_config: { effort: 'high' } } }),
        line({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T10:00:05.000Z', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100000, output_tokens: 10000 } } }),
        line({ type: 'cost-state', totalCostUSD: 0.75, startTime: Date.parse('2026-12-01T09:59:00.000Z'), modelUsage: {}, hasUnknownModelCost: false }),
      ].join('\n'),
    );
    const dbPath = join(dir, 'c.db');
    const reportPath = join(dir, 'report.html');
    const r = runScan({ logsRoot: join(dir, 'projects'), dbPath, reportPath, pricesPath: join(dir, 'none.json'), skipSurvival: true });
    assert.equal(r.costCheck?.sessions, 1);
    assert.equal(r.costCheck?.toolUsd, 0.75);
    assert.ok((r.costCheck?.benchstickUsd ?? 0) > 0);
    const html = readFileSync(reportPath, 'utf8');
    assert.match(html, /<strong>Cost check<\/strong>/);
    assert.match(html, /<section id="effort" class="effort"><h2>Effort level<\/h2>/);
    assert.match(html, /<td>claude-opus-5-5<\/td><td>high<\/td>/);
    assert.match(html, /<a href="#effort">Effort level<\/a>/, 'the section is in the side menu');
    renderFromDb({ dbPath, reportPath });
    assert.match(readFileSync(reportPath, 'utf8'), /Cost check/, 'a re-render from the database keeps the note');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
