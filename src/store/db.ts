/**
 * Local SQLite store (node:sqlite, built into Node 24, no dependency).
 *
 * Only data that has already been redacted by the adapter is stored here.
 * The database never leaves the machine; nothing in this file does I/O other
 * than the local database file.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathSpeller } from '../paths.ts';
import type { CostBreakdown, Session, Task, TaskSignals, ToolSource } from '../types.ts';
import type { TaskTruth } from '../truth.ts';
import type { HarvestStatus, ReplayRun, ReplayTask, StoredReplayTask } from '../replay/types.ts';
import type { JudgeOverride, JudgePair, RunGrade } from '../grade/types.ts';

/**
 * v2 (P1): tasks.truth_json (classification, rule violations, survival).
 * v3 (P2): agent_runs (neutral-agent runs; transcripts already redacted).
 * v4 (P3): replay_tasks (harvested tasks + the user's approval) and
 *          replay_runs (one row per replay run; output tails redacted, the
 *          raw patch lives on disk, see src/replay/sandbox.ts).
 * v5 (P4): run_grades (one grade per replay run), judge_pairs (pairwise
 *          judge panel results) and judge_overrides (your decisions, which
 *          win over the panel and feed the taste rubric).
 */
export const SCHEMA_VERSION = 5;

/**
 * The columns Benchstick queries on; the full (already redacted) run record is
 * kept as JSON. Never contains API keys: the agent record has none.
 */
export interface AgentRunRow {
  id: string;
  startedAt: string;
  endedAt: string;
  provider: string;
  company: string;
  model: string;
  configHash: string;
  stopReason: string;
  costUsd: number | null;
  /** The whole run record as JSON-serialisable data. */
  record: unknown;
}

export interface StoredTask {
  task: Task;
  signals: TaskSignals;
  cost: CostBreakdown;
  projectPath: string | null;
  tool: ToolSource;
  /** P1 truth signals; absent for rows stored by P0. */
  truth?: TaskTruth;
}

export interface ScanRun {
  id: number;
  startedAt: string;
  finishedAt: string;
  scannedFiles: number;
  sessions: number;
  tasks: number;
  warnings: string[];
  priceTableDate: string;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // busy_timeout: the end-of-task hook, the MCP server and a terminal scan can touch the database at the same time.
    try {
      this.db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.migrate();
    } catch (err) {
      // Release the file handle (Windows keeps open files locked) before reporting.
      this.db.close();
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        file_path TEXT NOT NULL,
        project_path TEXT,
        git_branch TEXT,
        tool_version TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        models_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        tool TEXT NOT NULL,
        project_path TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cost_usd REAL,
        task_json TEXT NOT NULL,
        signals_json TEXT NOT NULL,
        cost_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_session ON tasks(session_id);
      CREATE INDEX IF NOT EXISTS tasks_started ON tasks(started_at);
      CREATE TABLE IF NOT EXISTS scan_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        scanned_files INTEGER NOT NULL,
        sessions INTEGER NOT NULL,
        tasks INTEGER NOT NULL,
        warnings_json TEXT NOT NULL,
        price_table_date TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        provider TEXT NOT NULL,
        company TEXT NOT NULL,
        model TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        stop_reason TEXT NOT NULL,
        cost_usd REAL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_runs_started ON agent_runs(started_at);
      CREATE TABLE IF NOT EXISTS replay_tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        decided_at TEXT,
        replayable INTEGER NOT NULL,
        harvested_at TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replay_runs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        setup TEXT NOT NULL,
        run_index INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        status TEXT NOT NULL,
        cost_usd REAL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS replay_runs_batch ON replay_runs(batch_id);
      CREATE INDEX IF NOT EXISTS replay_runs_task ON replay_runs(task_id, setup);
      CREATE TABLE IF NOT EXISTS run_grades (
        run_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        setup TEXT NOT NULL,
        graded_at TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_grades_batch ON run_grades(batch_id);
      CREATE TABLE IF NOT EXISTS judge_pairs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS judge_pairs_batch ON judge_pairs(batch_id);
      CREATE TABLE IF NOT EXISTS judge_overrides (
        pair_id TEXT PRIMARY KEY,
        winner TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      );
    `);
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as
      | { value: string }
      | undefined;
    if (row && Number(row.value) > SCHEMA_VERSION) {
      throw new Error(
        `Database schema v${row.value} is newer than this Benchstick (v${SCHEMA_VERSION}). Upgrade Benchstick.`,
      );
    }
    // v1 -> v2: add truth_json. Old rows keep NULL = "not measured".
    const cols = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'truth_json')) this.db.exec('ALTER TABLE tasks ADD COLUMN truth_json TEXT');
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
  }

  /** Replace a session and all of its tasks (re-scans are idempotent). */
  saveSession(session: Session, tasks: StoredTask[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(session.id);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO sessions
           (id, source, file_path, project_path, git_branch, tool_version, started_at, ended_at, models_json, warnings_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.source,
          session.filePath,
          session.projectPath,
          session.gitBranch,
          session.toolVersion,
          session.startedAt,
          session.endedAt,
          JSON.stringify(session.models),
          JSON.stringify(session.warnings),
        );
      const ins = this.db.prepare(
        `INSERT INTO tasks
         (id, session_id, idx, tool, project_path, started_at, ended_at, prompt, cost_usd, task_json, signals_json, cost_json, truth_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of tasks) {
        ins.run(
          t.task.id,
          session.id,
          t.task.index,
          t.tool,
          t.projectPath,
          t.task.startedAt,
          t.task.endedAt,
          t.task.prompt,
          t.cost.usd,
          JSON.stringify(t.task),
          JSON.stringify(t.signals),
          JSON.stringify(t.cost),
          t.truth ? JSON.stringify(t.truth) : null,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  loadTasks(): StoredTask[] {
    const rows = this.db
      .prepare('SELECT tool, project_path, task_json, signals_json, cost_json, truth_json FROM tasks ORDER BY started_at, id')
      .all() as Array<{
      tool: string;
      project_path: string | null;
      task_json: string;
      signals_json: string;
      cost_json: string;
      truth_json: string | null;
    }>;
    // One spelling per folder (`c:\app` and `C:\app` are one project on Windows).
    const spell = pathSpeller();
    return rows.map((r) => ({
      task: JSON.parse(r.task_json) as Task,
      signals: JSON.parse(r.signals_json) as TaskSignals,
      cost: JSON.parse(r.cost_json) as CostBreakdown,
      projectPath: spell(r.project_path),
      tool: r.tool as ToolSource,
      ...(r.truth_json !== null && { truth: JSON.parse(r.truth_json) as TaskTruth }),
    }));
  }

  /** Stored truth per task id for one session (used to keep final survival results across re-scans). */
  truthForSession(sessionId: string): Map<string, TaskTruth> {
    const rows = this.db
      .prepare('SELECT id, truth_json FROM tasks WHERE session_id = ? AND truth_json IS NOT NULL')
      .all(sessionId) as Array<{ id: string; truth_json: string }>;
    return new Map(rows.map((r) => [r.id, JSON.parse(r.truth_json) as TaskTruth]));
  }

  updateTruth(taskId: string, truth: TaskTruth): void {
    this.db.prepare('UPDATE tasks SET truth_json = ? WHERE id = ?').run(JSON.stringify(truth), taskId);
  }

  /** Replace a stored task's signals and truth (re-scored with newer checks). */
  updateScores(taskId: string, signals: TaskSignals, truth: TaskTruth): void {
    this.db.prepare('UPDATE tasks SET signals_json = ?, truth_json = ? WHERE id = ?').run(JSON.stringify(signals), JSON.stringify(truth), taskId);
  }

  saveAgentRun(r: AgentRunRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_runs
         (id, started_at, ended_at, provider, company, model, config_hash, stop_reason, cost_usd, record_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.startedAt, r.endedAt, r.provider, r.company, r.model, r.configHash, r.stopReason, r.costUsd, JSON.stringify(r.record));
  }

  loadAgentRuns(): AgentRunRow[] {
    const rows = this.db
      .prepare(
        'SELECT id, started_at, ended_at, provider, company, model, config_hash, stop_reason, cost_usd, record_json FROM agent_runs ORDER BY started_at, id',
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      startedAt: r.started_at as string,
      endedAt: r.ended_at as string,
      provider: r.provider as string,
      company: r.company as string,
      model: r.model as string,
      configHash: r.config_hash as string,
      stopReason: r.stop_reason as string,
      costUsd: (r.cost_usd as number | null) ?? null,
      record: JSON.parse(r.record_json as string) as unknown,
    }));
  }

  /**
   * Store harvested tasks. A task the user already approved or rejected keeps
   * that decision, unless it is no longer replayable (then it goes back to
   * 'candidate' so a stale approval can never run).
   */
  saveReplayTasks(tasks: readonly ReplayTask[]): void {
    const get = this.db.prepare('SELECT status, decided_at FROM replay_tasks WHERE id = ?');
    const put = this.db.prepare(
      `INSERT OR REPLACE INTO replay_tasks (id, status, decided_at, replayable, harvested_at, record_json) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      for (const t of tasks) {
        const prev = get.get(t.id) as { status: string; decided_at: string | null } | undefined;
        let status: HarvestStatus = 'candidate';
        let decided: string | null = null;
        if (prev && (prev.status === 'approved' || prev.status === 'rejected')) {
          if (prev.status === 'rejected' || t.replayable) {
            status = prev.status;
            decided = prev.decided_at;
          }
        }
        put.run(t.id, status, decided, t.replayable ? 1 : 0, t.harvestedAt, JSON.stringify(t));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  loadReplayTasks(status?: HarvestStatus): StoredReplayTask[] {
    const rows = (
      status
        ? this.db.prepare('SELECT status, decided_at, record_json FROM replay_tasks WHERE status = ? ORDER BY id').all(status)
        : this.db.prepare('SELECT status, decided_at, record_json FROM replay_tasks ORDER BY id').all()
    ) as Array<{ status: string; decided_at: string | null; record_json: string }>;
    return rows.map((r) => ({ task: JSON.parse(r.record_json) as ReplayTask, status: r.status as HarvestStatus, decidedAt: r.decided_at }));
  }

  /**
   * Approve / reject / reset tasks. Approving an unreplayable task is refused.
   * Returns the ids changed and the ids refused (unknown or not replayable).
   */
  setReplayTaskStatus(ids: readonly string[], status: HarvestStatus, at: string = new Date().toISOString()): { changed: string[]; refused: string[] } {
    const get = this.db.prepare('SELECT replayable FROM replay_tasks WHERE id = ?');
    const upd = this.db.prepare('UPDATE replay_tasks SET status = ?, decided_at = ? WHERE id = ?');
    const changed: string[] = [];
    const refused: string[] = [];
    for (const id of ids) {
      const row = get.get(id) as { replayable: number } | undefined;
      if (!row || (status === 'approved' && row.replayable !== 1)) {
        refused.push(id);
        continue;
      }
      upd.run(status, status === 'candidate' ? null : at, id);
      changed.push(id);
    }
    return { changed, refused };
  }

  saveReplayRun(r: ReplayRun): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO replay_runs (id, batch_id, task_id, setup, run_index, started_at, status, cost_usd, record_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.batchId, r.taskId, r.setup.id, r.runIndex, r.startedAt, r.status, r.costUsd, JSON.stringify(r));
  }

  loadReplayRuns(batchId?: string): ReplayRun[] {
    const rows = (
      batchId
        ? this.db.prepare('SELECT record_json FROM replay_runs WHERE batch_id = ? ORDER BY started_at, id').all(batchId)
        : this.db.prepare('SELECT record_json FROM replay_runs ORDER BY started_at, id').all()
    ) as Array<{ record_json: string }>;
    return rows.map((r) => JSON.parse(r.record_json) as ReplayRun);
  }

  saveRunGrade(g: RunGrade): void {
    this.db
      .prepare('INSERT OR REPLACE INTO run_grades (run_id, batch_id, task_id, setup, graded_at, record_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(g.runId, g.batchId, g.taskId, g.setup, g.gradedAt, JSON.stringify(g));
  }

  loadRunGrades(batchId?: string): RunGrade[] {
    const rows = (
      batchId
        ? this.db.prepare('SELECT record_json FROM run_grades WHERE batch_id = ? ORDER BY task_id, setup, run_id').all(batchId)
        : this.db.prepare('SELECT record_json FROM run_grades ORDER BY batch_id, task_id, setup, run_id').all()
    ) as Array<{ record_json: string }>;
    return rows.map((r) => JSON.parse(r.record_json) as RunGrade);
  }

  saveJudgePair(p: JudgePair): void {
    this.db.prepare('INSERT OR REPLACE INTO judge_pairs (id, batch_id, task_id, record_json) VALUES (?, ?, ?, ?)').run(p.id, p.batchId, p.taskId, JSON.stringify(p));
  }

  /** Judge pairs with your current overrides applied (an override made after judging still wins). */
  loadJudgePairs(batchId?: string): JudgePair[] {
    const rows = (
      batchId
        ? this.db.prepare('SELECT record_json FROM judge_pairs WHERE batch_id = ? ORDER BY id').all(batchId)
        : this.db.prepare('SELECT record_json FROM judge_pairs ORDER BY batch_id, id').all()
    ) as Array<{ record_json: string }>;
    const overrides = this.loadJudgeOverrides();
    return rows.map((r) => {
      const p = JSON.parse(r.record_json) as JudgePair;
      const o = overrides.get(p.id);
      p.override = o ? { winner: o.winner, note: o.note, at: o.at } : null;
      p.final = p.override ? p.override.winner : p.panel;
      return p;
    });
  }

  saveJudgeOverride(o: JudgeOverride): void {
    this.db.prepare('INSERT OR REPLACE INTO judge_overrides (pair_id, winner, note, created_at) VALUES (?, ?, ?, ?)').run(o.pairId, o.winner, o.note, o.at);
  }

  deleteJudgeOverride(pairId: string): boolean {
    return Number(this.db.prepare('DELETE FROM judge_overrides WHERE pair_id = ?').run(pairId).changes) > 0;
  }

  loadJudgeOverrides(): Map<string, JudgeOverride> {
    const rows = this.db.prepare('SELECT pair_id, winner, note, created_at FROM judge_overrides').all() as Array<{ pair_id: string; winner: string; note: string | null; created_at: string }>;
    return new Map(rows.map((r) => [r.pair_id, { pairId: r.pair_id, winner: r.winner as JudgeOverride['winner'], note: r.note, at: r.created_at }]));
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  getMeta(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return r ? r.value : null;
  }

  /** Remove a session and its tasks (e.g. one later found to be automated). */
  forgetSession(sessionId: string): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  countSessions(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
  }

  recordRun(run: Omit<ScanRun, 'id'>): void {
    this.db
      .prepare(
        `INSERT INTO scan_runs (started_at, finished_at, scanned_files, sessions, tasks, warnings_json, price_table_date)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.startedAt,
        run.finishedAt,
        run.scannedFiles,
        run.sessions,
        run.tasks,
        JSON.stringify(run.warnings),
        run.priceTableDate,
      );
  }

  lastRun(): ScanRun | null {
    const r = this.db.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT 1').get() as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      id: Number(r.id),
      startedAt: String(r.started_at),
      finishedAt: String(r.finished_at),
      scannedFiles: Number(r.scanned_files),
      sessions: Number(r.sessions),
      tasks: Number(r.tasks),
      warnings: JSON.parse(String(r.warnings_json)) as string[],
      priceTableDate: String(r.price_table_date),
    };
  }

  close(): void {
    this.db.close();
  }
}
