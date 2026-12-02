import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import { getDefaultDbPath } from "./cli/read.js";

export interface TaskStateRecord {
  task_name: string;
  state: "active" | "paused";
  frontmatter_enabled: number;
  reason: string | null;
  updated_at: string;
}

export interface TaskRunRecord {
  id: string;
  task_name: string;
  started_at: string;
  completed_at: string | null;
  status: string;
  session_id: string | null;
  error: string | null;
  pid: number | null;
  /** "full" injects the task brief; "resume" sends only a short continuation nudge. */
  prompt_mode: "full" | "resume" | string | null;
  /** Set once the graceful wrap-up prompt has been injected for this run. */
  wrap_up_sent_at: string | null;
}

export interface GuardStateRecord {
  task_name: string;
  window_key: string;
  launches: number;
  recoveries: number;
  last_launch_at: string | null;
  last_outcome: "completed" | "failed" | null;
  updated_at: string;
}

export interface SessionMapRecord {
  session_name: string;
  session_id: string;
  task_name: string | null;
  updated_at: string;
}

export class TaskDatabase {
  private db: Database;

  constructor(dbPath?: string) {
    const path = dbPath ?? getDefaultDbPath();
    mkdirSync(resolve(path, ".."), { recursive: true });
    this.db = new Database(path);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_states (
        task_name TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'active',
        frontmatter_enabled INTEGER NOT NULL DEFAULT 1,
        reason TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        session_id TEXT,
        error TEXT,
        pid INTEGER,
        prompt_mode TEXT NOT NULL DEFAULT 'full',
        wrap_up_sent_at TEXT
      );

      CREATE TABLE IF NOT EXISTS session_map (
        session_name TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_name TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS oneoff_tasks (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_name TEXT,
        model TEXT,
        agent TEXT,
        permission TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Anti-loop circuit breaker: one launch per continuous window generation,
      -- plus a bounded number of resume-mode recoveries after a crashed run.
      CREATE TABLE IF NOT EXISTS task_guard_state (
        task_name TEXT PRIMARY KEY,
        window_key TEXT NOT NULL DEFAULT '',
        launches INTEGER NOT NULL DEFAULT 0,
        recoveries INTEGER NOT NULL DEFAULT 0,
        last_launch_at TEXT,
        last_outcome TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // Additive migration for databases created before prompt_mode existed.
    const cols = this.db.prepare("PRAGMA table_info(task_runs)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "prompt_mode")) {
      this.db.exec("ALTER TABLE task_runs ADD COLUMN prompt_mode TEXT NOT NULL DEFAULT 'full'");
    }
    // Additive migration: graceful wrap-up bookkeeping (once per run).
    if (!cols.some((c) => c.name === "wrap_up_sent_at")) {
      this.db.exec("ALTER TABLE task_runs ADD COLUMN wrap_up_sent_at TEXT");
    }
  }

  // ===== Runtime Task State (keeps git-tracked .md clean on pause/resume) =====
  syncTaskState(taskName: string, frontmatterEnabled: boolean): TaskStateRecord {
    const fmVal = frontmatterEnabled ? 1 : 0;
    const existing = this.getTaskState(taskName);
    if (!existing) {
      const initialState = frontmatterEnabled ? "active" : "paused";
      const reason = frontmatterEnabled ? null : "Disabled in task frontmatter";
      this.db
        .prepare(
          `INSERT INTO task_states (task_name, state, frontmatter_enabled, reason, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'))`
        )
        .run(taskName, initialState, fmVal, reason);
      return this.getTaskState(taskName)!;
    }

    // If the operator explicitly changed `enabled:` in the .md file, honor that update
    if (existing.frontmatter_enabled !== fmVal) {
      const nextState = frontmatterEnabled ? "active" : "paused";
      const reason = frontmatterEnabled ? "Enabled in task frontmatter" : "Disabled in task frontmatter";
      this.db
        .prepare(
          `UPDATE task_states SET state = ?, frontmatter_enabled = ?, reason = ?, updated_at = datetime('now')
           WHERE task_name = ?`
        )
        .run(nextState, fmVal, reason, taskName);
      return this.getTaskState(taskName)!;
    }

    return existing;
  }

  getTaskState(taskName: string): TaskStateRecord | null {
    return this.db.prepare("SELECT * FROM task_states WHERE task_name = ?").get(taskName) as TaskStateRecord | null;
  }

  setTaskState(taskName: string, state: "active" | "paused", reason?: string | null): void {
    const existing = this.getTaskState(taskName);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO task_states (task_name, state, frontmatter_enabled, reason, updated_at)
           VALUES (?, ?, 1, ?, datetime('now'))`
        )
        .run(taskName, state, reason ?? null);
      return;
    }
    this.db
      .prepare(
        `UPDATE task_states SET state = ?, reason = ?, updated_at = datetime('now')
         WHERE task_name = ?`
      )
      .run(state, reason ?? null, taskName);
  }

  deleteTaskState(taskName: string): void {
    this.db.prepare("DELETE FROM task_states WHERE task_name = ?").run(taskName);
  }

  // ===== Task Runs =====
  hasRunningTask(name: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM task_runs WHERE task_name = ? AND status = 'running'").get(name);
    return !!row;
  }

  getLastSuccessfulTaskRun(taskName: string): TaskRunRecord | null {
    return this.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE task_name = ? AND status = 'completed'
         ORDER BY completed_at DESC LIMIT 1`
      )
      .get(taskName) as TaskRunRecord | null;
  }

  getLastTaskRun(taskName: string): TaskRunRecord | null {
    return this.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE task_name = ?
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(taskName) as TaskRunRecord | null;
  }

  getRecentTaskRuns(limit = 20, taskName?: string, status?: string): TaskRunRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (taskName) {
      clauses.push("task_name = ?");
      params.push(taskName);
    }
    if (status && status !== "all") {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(`SELECT * FROM task_runs ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params) as TaskRunRecord[];
  }

  createTaskRun(
    taskName: string,
    options: { promptMode?: "full" | "resume"; startedAt?: string } = {}
  ): { id: string; started_at: string } {
    const id = crypto.randomUUID();
    const started_at = options.startedAt ?? new Date().toISOString();
    this.db
      .prepare("INSERT INTO task_runs (id, task_name, started_at, status, prompt_mode) VALUES (?, ?, ?, 'running', ?)")
      .run(id, taskName, started_at, options.promptMode ?? "full");
    return { id, started_at };
  }

  getRunningTaskRuns(): TaskRunRecord[] {
    return this.db.prepare("SELECT * FROM task_runs WHERE status = 'running'").all() as TaskRunRecord[];
  }

  getRunningRunsForTask(taskName: string): TaskRunRecord[] {
    return this.db
      .prepare("SELECT * FROM task_runs WHERE task_name = ? AND status = 'running'")
      .all(taskName) as TaskRunRecord[];
  }

  setTaskRunPid(runId: string, pid: number): void {
    this.db.prepare("UPDATE task_runs SET pid = ? WHERE id = ?").run(pid, runId);
  }

  setTaskRunSessionId(runId: string, sessionId: string): void {
    this.db.prepare("UPDATE task_runs SET session_id = ? WHERE id = ?").run(sessionId, runId);
  }

  /**
   * Record the one-time wrap-up injection for this run. The column doubles as
   * the idempotency flag: a run is wrapped up at most once per window/timeout.
   */
  markWrapUpSent(runId: string, at = new Date().toISOString()): void {
    this.db.prepare("UPDATE task_runs SET wrap_up_sent_at = ? WHERE id = ?").run(at, runId);
  }

  clearWrapUpSent(runId: string): void {
    this.db.prepare("UPDATE task_runs SET wrap_up_sent_at = NULL WHERE id = ?").run(runId);
  }

  completeTaskRun(runId: string, status: "completed" | "failed", error?: string, completedAt?: string): void {
    const run = this.db.prepare("SELECT task_name FROM task_runs WHERE id = ?").get(runId) as { task_name: string } | null;
    this.db
      .prepare(
        `UPDATE task_runs SET completed_at = ?, status = ?, error = ?
         WHERE id = ?`
      )
      .run(completedAt ?? new Date().toISOString(), status, error ?? null, runId);
    // Keep the anti-loop state's last outcome in sync. One-off tasks have no
    // task_runs row, so this is a no-op for them.
    if (run?.task_name) this.recordOutcome(run.task_name, status);
  }

  // ===== Anti-loop guard state =====
  getGuardState(taskName: string): GuardStateRecord | null {
    return this.db.prepare("SELECT * FROM task_guard_state WHERE task_name = ?").get(taskName) as GuardStateRecord | null;
  }

  /**
   * Record a launch in `windowKey`. A new key starts a fresh counter (new cron
   * interval or newly opened continuous window); a resume-mode launch consumes
   * one of the bounded recovery attempts.
   */
  recordLaunch(taskName: string, windowKey: string, mode: "full" | "resume", now = new Date().toISOString()): void {
    const existing = this.getGuardState(taskName);
    const sameWindow = existing?.window_key === windowKey;
    const launches = (sameWindow ? existing!.launches : 0) + 1;
    const recoveries = (sameWindow ? existing!.recoveries : 0) + (mode === "resume" ? 1 : 0);
    this.db
      .prepare(
        `INSERT INTO task_guard_state
           (task_name, window_key, launches, recoveries, last_launch_at, last_outcome, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(task_name) DO UPDATE SET
           window_key = excluded.window_key,
           launches = excluded.launches,
           recoveries = excluded.recoveries,
           last_launch_at = excluded.last_launch_at,
           last_outcome = NULL,
           updated_at = excluded.updated_at`
      )
      .run(taskName, windowKey, launches, recoveries, now, now);
  }

  recordOutcome(taskName: string, outcome: "completed" | "failed", now = new Date().toISOString()): void {
    if (!this.getGuardState(taskName)) return;
    this.db
      .prepare("UPDATE task_guard_state SET last_outcome = ?, updated_at = ? WHERE task_name = ?")
      .run(outcome, now, taskName);
  }

  /** Called when a window closes so the next open window starts fresh. */
  clearGuardState(taskName: string): void {
    this.db.prepare("DELETE FROM task_guard_state WHERE task_name = ?").run(taskName);
  }

  // ===== One-off Tasks =====
  getOneoffTask(id: string): any {
    return this.db.prepare("SELECT * FROM oneoff_tasks WHERE id = ?").get(id);
  }

  getDueOneoffTasks(): any[] {
    return this.db.prepare("SELECT * FROM oneoff_tasks WHERE status = 'pending'").all();
  }

  hasRunningOneoffTask(id: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM oneoff_tasks WHERE id = ? AND status = 'running'").get(id);
    return !!row;
  }

  updateOneoffTaskStatus(id: string, status: string, extra?: { pid?: number; error?: string }): void {
    const updates = ["status = ?"];
    const params: any[] = [status];
    if (extra?.pid) {
      updates.push("pid = ?");
      params.push(extra.pid);
    }
    if (extra?.error) {
      updates.push("error = ?");
      params.push(extra.error);
    }
    params.push(id);
    this.db.prepare(`UPDATE oneoff_tasks SET ${updates.join(", ")} WHERE id = ?`).run(...params);
  }

  // ===== Session Map =====
  getSessionMapping(sessionName: string): SessionMapRecord | null {
    return this.db.prepare("SELECT * FROM session_map WHERE session_name = ?").get(sessionName) as SessionMapRecord | null;
  }

  getSessionTaskName(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT task_name FROM session_map WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(sessionId) as { task_name: string | null } | null;
    return row?.task_name ?? null;
  }

  getTaskSessionId(taskName: string): string | null {
    const row = this.db
      .prepare("SELECT session_id FROM session_map WHERE task_name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(taskName) as { session_id: string } | null;
    return row?.session_id ?? null;
  }

  upsertSessionMapping(sessionName: string, sessionId: string, taskName?: string): void {
    this.db
      .prepare(
        `INSERT INTO session_map (session_name, session_id, task_name, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(session_name) DO UPDATE SET
           session_id = excluded.session_id,
           task_name = COALESCE(excluded.task_name, session_map.task_name),
           updated_at = datetime('now')`
      )
      .run(sessionName, sessionId, taskName ?? null);
  }

  /**
   * Drop every session_map row owned by a task. `execTask` falls back to
   * `--title <session_name>` when no mapping exists, so a cleared task starts
   * cleanly in a brand-new OpenCode session on its next run.
   */
  deleteSessionMappingsForTask(taskName: string): number {
    const result = this.db.prepare("DELETE FROM session_map WHERE task_name = ?").run(taskName);
    return Number(result.changes);
  }

  // ===== Cleanup =====
  cleanupStaleRuns(now: Date = new Date()): number {
    const running = this.db
      .prepare("SELECT id, pid, started_at FROM task_runs WHERE status = 'running'")
      .all() as Array<{ id: string; pid: number | null; started_at: string }>;
    let cleaned = 0;
    const nowMs = now.getTime();
    for (const run of running) {
      if (!run.pid) {
        const ageMs = nowMs - new Date(run.started_at).getTime();
        if (Number.isNaN(ageMs) || ageMs > 15_000) {
          this.completeTaskRun(run.id, "failed", "Stale run cleaned up (no PID recorded)");
          cleaned++;
        }
        continue;
      }
      let alive = false;
      try {
        process.kill(run.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (!alive) {
        this.completeTaskRun(run.id, "failed", "Stale run cleaned up (PID dead)");
        cleaned++;
      }
    }
    return cleaned;
  }

  close(): void {
    this.db.close();
  }
}

export { getDefaultDbPath } from "./cli/read.js";
