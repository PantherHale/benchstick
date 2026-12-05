import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recheckStoredTasks } from '../src/recheck.ts';
import { Store, type StoredTask } from '../src/store/db.ts';
import { computeSignals } from '../src/signals/index.ts';
import { defaultRuleConfig } from '../src/signals/instructions.ts';
import { classifyTask } from '../src/tasks/classify.ts';
import type { TaskSurvival } from '../src/survival/survival.ts';
import { assistant, bash, prompt, resetClock, session, task } from './helpers/build-session.ts';

const SURVIVAL = { status: 'measured', checkpoints: [] } as unknown as TaskSurvival;

/** A stored task where the AI committed after "push it", scored by an older check that flagged it. */
function staleTask(sessionId: string): StoredTask {
  resetClock();
  const t = task([prompt('push it'), assistant({ toolCalls: [bash('b1', 'git add -A && git commit -m x && git push')] })], `${sessionId}#0`);
  return {
    task: t,
    signals: computeSignals(t),
    cost: { usd: 1, unpricedModels: [], priceTableDate: '2026-11-03' },
    projectPath: '/home/dev/example',
    tool: 'claude-code',
    truth: {
      classification: classifyTask(t),
      violations: [{ rule: 'unrequested-commit', detail: 'git commit', timestamp: t.startedAt, source: 'default', blocked: false }],
      survival: SURVIVAL,
    },
  };
}

test('tasks whose logs are gone are scored again with today\'s checks; survival is kept; scanned sessions are left alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchstick-recheck-'));
  const store = new Store(join(dir, 'c.db'));
  try {
    store.saveSession(session([], 'gone'), [staleTask('gone')]);
    store.saveSession(session([], 'scanned'), [staleTask('scanned')]);

    const changed = recheckStoredTasks(store, new Set(['scanned']), () => defaultRuleConfig());
    assert.equal(changed, 1);
    const byId = new Map(store.loadTasks().map((t) => [t.task.id, t]));
    assert.deepEqual(byId.get('gone#0')?.truth?.violations, [], '"push it" asked for the commit');
    assert.deepEqual(byId.get('gone#0')?.truth?.survival, SURVIVAL);
    assert.equal(byId.get('scanned#0')?.truth?.violations?.length, 1, 'a session read from disk this scan was already scored');

    assert.equal(recheckStoredTasks(store, new Set(['scanned']), () => defaultRuleConfig()), 0, 'nothing to write the second time');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
