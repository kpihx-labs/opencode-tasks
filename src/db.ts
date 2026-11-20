import { resolve } from "node:path";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import type { TaskFrontmatter, SevenDimConfig, TaskState, SpawnRole } from "./types.js";

export interface TaskRecord {
  id: string;
  name: string;
  description: string;
  cwd: string;
  session_name: string | null;
  agent: string | null;
  when: string;
  guard_json: string | null;
  budget_json: string | null;
  models_json: string | null;
  fallback_json: string | null;
  goal_json: string | null;
  loop_json: string | null;
  spawn_json: string | null;
  enabled: number;
  timeout_ms: number;
  permission_json: string | null;
  created_at: string;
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
}

export interface SessionLoopRecord {
  id: string;
  session_id: string;
  prompt: string;
  schedule: string;
  interval_label: string | null;
  cwd: string;
  enabled: number;
  created_at: string;
  last_run_at: string | null;
  expires_at: string | null;
}

export interface SessionMapRecord {
  session_name: string;
  session_id: string;
  task_name: string | null;
  updated_at: string;
}

export interface SpawnRecord {
  id: string;
  parent_task_id: string;
  child_task_name: string;
  role: string;
  activation: string;
  state: string;
  created_at: string;
  activated_at: string | null;
}

export class TaskDatabase {
  private db: Database;

  constructor(dbPath?: string) {
    const path = dbPath ?? resolve(homedir(), ".config", "opencode", "sovereign-tasks.db");
    mkdirSync(resolve(path, ".."), { recursive: true });
    this.db = new Database(path);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        description TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_name TEXT,
        agent TEXT,
        "when" TEXT NOT NULL,
        guard_json TEXT,
        budget_json TEXT,
        models_json TEXT,
        fallback_json TEXT,
        goal_json TEXT,
        loop_json TEXT,
        spawn_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 3600000,
        permission_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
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
        pid INTEGER
      );

      CREATE TABLE IF NOT EXISTS session_loops (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule TEXT NOT NULL,
        interval_label TEXT,
        cwd TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_run_at TEXT,
        expires_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_session_loops_session ON session_loops(session_id);
      CREATE INDEX IF NOT EXISTS idx_session_loops_enabled ON session_loops(enabled);

      CREATE TABLE IF NOT EXISTS session_map (
        session_name TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_name TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS task_spawns (
        id TEXT PRIMARY KEY,
        parent_task_id TEXT NOT NULL,
        child_task_name TEXT NOT NULL,
        role TEXT NOT NULL,
        activation TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        activated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS goal_states (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE,
        objective TEXT,
        state TEXT NOT NULL DEFAULT 'inactive',
        checkin_minutes INTEGER DEFAULT 30,
        last_checkin TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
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
    `);
  }

  // ===== Tasks =====
  createTask(task: Omit<TaskRecord, "id" | "created_at" | "updated_at"> & { id: string }): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tasks (id, name, description, cwd, session_name, agent, when, guard_json, budget_json, models_json, fallback_json, goal_json, loop_json, spawn_json, enabled, timeout_ms, permission_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id, task.name, task.description, task.cwd, task.session_name, task.agent,
      task.when, task.guard_json, task.budget_json, task.models_json, task.fallback_json,
      task.goal_json, task.loop_json, task.spawn_json, task.enabled, task.timeout_ms,
      task.permission_json, new Date().toISOString(), new Date().toISOString()
    );
  }

  getTask(name: string): TaskRecord | null {
    return this.db.prepare("SELECT * FROM tasks WHERE name = ?").get(name) as TaskRecord | null;
  }

  getTaskById(id: string): TaskRecord | null {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRecord | null;
  }

  listTasks(): TaskRecord[] {
    return this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all() as TaskRecord[];
  }

  updateTaskEnabled(name: string, enabled: boolean): void {
    this.db.prepare("UPDATE tasks SET enabled = ?, updated_at = ? WHERE name = ?").run(enabled ? 1 : 0, new Date().toISOString(), name);
  }

  deleteTask(name: string): void {
    this.db.prepare("DELETE FROM tasks WHERE name = ?").run(name);
  }

  hasRunningTask(name: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM task_runs WHERE task_name = ? AND status = 'running'").get(name);
    return !!row;
  }

  getLastSuccessfulTaskRun(taskName: string): TaskRunRecord | null {
    return this.db.prepare(`
      SELECT * FROM task_runs
      WHERE task_name = ? AND status = 'completed'
      ORDER BY completed_at DESC LIMIT 1
    `).get(taskName) as TaskRunRecord | null;
  }

  // ===== Task Runs =====
  createTaskRun(taskName: string): { id: string; started_at: string } {
    const id = crypto.randomUUID();
    const started_at = new Date().toISOString();
    this.db.prepare("INSERT INTO task_runs (id, task_name, started_at, status) VALUES (?, ?, ?, 'running')").run(id, taskName, started_at);
    return { id, started_at };
  }

  getRunningTaskRuns(): TaskRunRecord[] {
    return this.db.prepare("SELECT * FROM task_runs WHERE status = 'running'").all() as TaskRunRecord[];
  }

  setTaskRunPid(runId: string, pid: number): void {
    this.db.prepare("UPDATE task_runs SET pid = ? WHERE id = ?").run(pid, runId);
  }

  setTaskRunSessionId(runId: string, sessionId: string): void {
    this.db.prepare("UPDATE task_runs SET session_id = ? WHERE id = ?").run(sessionId, runId);
  }

  completeTaskRun(runId: string, status: "completed" | "failed", error?: string): void {
    this.db.prepare(`
      UPDATE task_runs SET completed_at = ?, status = ?, error = ?
      WHERE id = ?
    `).run(new Date().toISOString(), status, error ?? null, runId);
  }

  getLastSuccessfulTaskRun(taskName: string): TaskRunRecord | null {
    return this.db.prepare(`
      SELECT * FROM task_runs
      WHERE task_name = ? AND status = 'completed'
      ORDER BY completed_at DESC LIMIT 1
    `).get(taskName) as TaskRunRecord | null;
  }

  // ===== One-off Tasks =====
  createOneoffTask(task: { id: string; description: string; prompt: string; cwd: string; sessionName?: string; model?: string; agent?: string; permission?: any }): void {
    this.db.prepare(`
      INSERT INTO oneoff_tasks (id, description, prompt, cwd, session_name, model, agent, permission, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(task.id, task.description, task.prompt, task.cwd, task.sessionName ?? null, task.model ?? null, task.agent ?? null, JSON.stringify(task.permission ?? null), new Date().toISOString());
  }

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
    const params = [status];
    if (extra?.pid) { updates.push("pid = ?"); params.push(extra.pid); }
    if (extra?.error) { updates.push("error = ?"); params.push(extra.error); }
    params.push(id);
    this.db.prepare(`UPDATE oneoff_tasks SET ${updates.join(", ")} WHERE id = ?`).run(...params);
  }

  // ===== Session Map =====
  getSessionMapping(sessionName: string): { session_name: string; session_id: string; task_name: string | null } | null {
    return this.db.prepare("SELECT * FROM session_map WHERE session_name = ?").get(sessionName) as any;
  }

  upsertSessionMapping(sessionName: string, sessionId: string, taskName?: string): void {
    this.db.prepare(`
      INSERT INTO session_map (session_name, session_id, task_name, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(session_name) DO UPDATE SET
        session_id = excluded.session_id,
        task_name = COALESCE(excluded.task_name, session_map.task_name),
        updated_at = datetime('now')
    `).run(sessionName, sessionId, taskName ?? null);
  }

  // ===== Session Loops =====
  createSessionLoop(loop: { sessionId: string; prompt: string; schedule: string; intervalLabel?: string; cwd: string; expiresAt?: string }): { id: string } {
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO session_loops (id, session_id, prompt, schedule, interval_label, cwd, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, loop.sessionId, loop.prompt, loop.schedule, loop.intervalLabel ?? null, loop.cwd, loop.expiresAt ?? null);
    return { id };
  }

  getSessionLoop(id: string): any {
    return this.db.prepare("SELECT * FROM session_loops WHERE id = ?").get(id);
  }

  listLoopsForSession(sessionId: string): any[] {
    return this.db.prepare("SELECT * FROM session_loops WHERE session_id = ? ORDER BY created_at ASC").all(sessionId);
  }

  listEnabledLoopsForSession(sessionId: string): any[] {
    return this.db.prepare("SELECT * FROM session_loops WHERE session_id = ? AND enabled = 1 ORDER BY created_at ASC").all(sessionId);
  }

  setLoopLastRun(id: string, lastRunAt: string): void {
    this.db.prepare("UPDATE session_loops SET last_run_at = ? WHERE id = ?").run(lastRunAt, id);
  }

  disableSessionLoop(id: string): boolean {
    const result = this.db.prepare("UPDATE session_loops SET enabled = 0 WHERE id = ? AND enabled = 1").run(id);
    return result.changes > 0;
  }

  disableLoopsForSession(sessionId: string): number {
    const result = this.db.prepare("UPDATE session_loops SET enabled = 0 WHERE session_id = ? AND enabled = 1").run(sessionId);
    return result.changes;
  }

  deleteLoopsForSession(sessionId: string): number {
    return this.db.prepare("DELETE FROM session_loops WHERE session_id = ?").run(sessionId).changes;
  }

  deleteSessionLoop(id: string): boolean {
    const result = this.db.prepare("DELETE FROM session_loops WHERE id = ?").run(id);
    return result.changes > 0;
  }

  // ===== Task Spawns =====
  createSpawn(spawn: { parent_task_id: string; child_task_name: string; role: string; activation: string }): { id: string } {
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO task_spawns (id, parent_task_id, child_task_name, role, activation, state, created_at)
      VALUES (?, ?, ?, ?, ?, 'idle', datetime('now'))
    `).run(id, spawn.parent_task_id, spawn.child_task_name, spawn.role, spawn.activation);
    return { id };
  }

  getSpawnsForParent(parentTaskId: string): any[] {
    return this.db.prepare("SELECT * FROM task_spawns WHERE parent_task_id = ?").all(parentTaskId);
  }

  activateSpawn(spawnId: string): void {
    this.db.prepare("UPDATE task_spawns SET state = 'running', activated_at = datetime('now') WHERE id = ?").run(spawnId);
  }

  completeSpawn(spawnId: string, state: "completed" | "failed"): void {
    this.db.prepare("UPDATE task_spawns SET state = ? WHERE id = ?").run(state, spawnId);
  }

  // ===== Goal States =====
  upsertGoalState(sessionId: string, objective: string | null, checkinMinutes: number): void {
    this.db.prepare(`
      INSERT INTO goal_states (id, session_id, objective, state, checkin_minutes, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, datetime('now'), datetime('now'))
      ON CONFLICT(session_id) DO UPDATE SET
        objective = excluded.objective,
        state = 'active',
        checkin_minutes = excluded.checkin_minutes,
        updated_at = datetime('now')
    `).run(crypto.randomUUID(), sessionId, objective, checkinMinutes);
  }

  getGoalState(sessionId: string): any {
    return this.db.prepare("SELECT * FROM goal_states WHERE session_id = ?").get(sessionId);
  }

  updateGoalState(sessionId: string, updates: { state?: string; last_checkin?: string; objective?: string }): void {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.state) { sets.push("state = ?"); params.push(updates.state); }
    if (updates.last_checkin) { sets.push("last_checkin = ?"); params.push(updates.last_checkin); }
    if (updates.objective) { sets.push("objective = ?"); params.push(updates.objective); }
    sets.push("updated_at = datetime('now')");
    params.push(sessionId);
    this.db.prepare(`UPDATE goal_states SET ${sets.join(", ")} WHERE session_id = ?`).run(...params);
  }

  // ===== Cleanup =====
  cleanupStaleRuns(): number {
    // A run is stale ONLY if its PID is genuinely dead. A live agent (even one
    // that has been running for days over a weekend) must NEVER be killed by a
    // scheduler tick — otherwise every 60s tick spawns a duplicate agent.
    const running = this.db.prepare("SELECT id, pid FROM task_runs WHERE status = 'running' AND pid IS NOT NULL").all() as any[];
    let cleaned = 0;
    for (const run of running) {
      if (!run.pid) continue;
      let alive = false;
      try { process.kill(run.pid, 0); alive = true; } catch { alive = false; }
      if (!alive) {
        this.db.prepare(`
          UPDATE task_runs SET status = 'failed', error = 'Stale run cleaned up (PID dead)', completed_at = datetime('now')
          WHERE id = ?
        `).run(run.id);
        cleaned++;
      }
    }
    return cleaned;
  }

  close(): void {
    this.db.close();
  }
}

export function getDefaultDbPath(): string {
  const { homedir } = require("node:os");
  const { resolve } = require("node:path");
  return resolve(homedir(), ".config", "opencode", "sovereign-tasks.db");
}