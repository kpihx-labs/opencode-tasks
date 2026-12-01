import { resolve } from "node:path";
import { TaskDatabase } from "../db.js";
import {
  getOpenWindowStart,
  getPreviousRunTime,
  RegimeEvaluator,
} from "../scheduler.js";
import { readNativeGoalState } from "./list.js";
import { decideLaunch, type PromptMode } from "./launch-guard.js";
import { readAllTasks } from "./read.js";

// dist/cli.js is the compiled CLI binary entrypoint
const CLI_ENTRY_PATH = resolve(import.meta.dirname, "..", "dist", "cli.js");

export interface TickOptions {
  /** Injectable clock so anti-loop windows are deterministic in tests. */
  now?: Date;
  /** Injectable worker spawner so tick behavior can be tested without processes. */
  spawnWorker?: (cliPath: string, runId: string, isOneoff: boolean, mode: PromptMode) => number;
  cooldownMs?: number;
  maxRecoveries?: number;
}

export async function runTick(opts: TickOptions = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const spawn = opts.spawnWorker ?? spawnWorker;
  const db = new TaskDatabase();
  try {
    const staleCount = db.cleanupStaleRuns(now);
    if (staleCount > 0) log(`Cleaned up ${staleCount} stale running record(s)`);

    const { tasks, errors } = readAllTasks();
    for (const { file, error } of errors) log(`Error parsing task file "${file}": ${error}`, "error");

    reapWorkers(db, tasks, now);
    enforceOnClose(db, tasks, now);

    for (const task of tasks) {
      if (!task.enabled) continue;

      const regime = new RegimeEvaluator({
        T: task.T,
        G: task.G,
        B: task.B,
        F: task.F,
        J: task.J,
        S: task.S,
      });
      const guardOpen = regime.evaluateGuard(now);
      if (!guardOpen) {
        // A new window generation starts fresh: clear any spent circuit budget.
        db.clearGuardState(task.name);
        continue;
      }

      const lastRun = db.getLastTaskRun(task.name);
      const continuous = Boolean(task.T?.continuous);
      const windowKey = continuous
        // Guard-expression-only tasks have no windows to derive a boundary from;
        // a stable key still caps them at one launch until the guard closes.
        ? getOpenWindowStart(now, task.G?.allowed_windows ?? [], task.G?.timezone)?.toISOString() ?? "continuous-open"
        : previousCronBucket(task.T?.cron, now);

      // Periodic tasks use the last-run cron gate; a crashed periodic run is
      // still eligible for one bounded recovery inside the same bucket.
      const cronDue = regime.isDue(lastRun?.started_at, now);
      const recoveryEligible = !continuous && lastRun?.status === "failed";
      const due = cronDue || recoveryEligible;

      const decision = decideLaunch({
        now,
        due,
        guardOpen,
        activeRun: db.hasRunningTask(task.name),
        activeGoal: hasBlockingGoal(db, task),
        lastRun,
        windowKey,
        state: db.getGuardState(task.name),
        cooldownMs: opts.cooldownMs,
        maxRecoveries: opts.maxRecoveries,
      });

      if (!decision.launch) {
        if (decision.reason !== "not-due") {
          log(`Task "${task.name}" held (${decision.reason}) — no prompt re-injection`);
        }
        continue;
      }

      log(
        decision.mode === "resume"
          ? `Bounded recovery for "${task.name}": sending continuation nudge (not the full brief)`
          : `Spawning worker for ${continuous ? "window" : "recurring"} task: ${task.name}`
      );
      const run = db.createTaskRun(task.name, { promptMode: decision.mode, startedAt: now.toISOString() });
      db.recordLaunch(task.name, windowKey ?? "", decision.mode, now.toISOString());
      try {
        const pid = spawn(CLI_ENTRY_PATH, run.id, false, decision.mode);
        db.setTaskRunPid(run.id, pid);
        log(`  Worker spawned (PID ${pid}, run ${run.id}, mode ${decision.mode})`);
      } catch (err) {
        db.completeTaskRun(run.id, "failed", `Failed to spawn worker: ${err}`, now.toISOString());
        log(`  Failed to spawn worker: ${err}`, "error");
      }
    }

    for (const task of db.getDueOneoffTasks()) {
      if (db.hasRunningOneoffTask(task.id)) continue;
      log(`Spawning worker for one-off task: ${task.description} (${task.id})`);
      db.updateOneoffTaskStatus(task.id, "running");
      try {
        const pid = spawn(CLI_ENTRY_PATH, task.id, true, "full");
        db.updateOneoffTaskStatus(task.id, "running", { pid });
        log(`  Worker spawned (PID ${pid})`);
      } catch (err) {
        db.updateOneoffTaskStatus(task.id, "failed", { error: `Failed to spawn worker: ${err}` });
        log(`  Failed to spawn worker: ${err}`, "error");
      }
    }
  } finally {
    db.close();
  }
}

/** Stable idempotency bucket for a cron task's current interval. */
function previousCronBucket(cron: string | null | undefined, now: Date): string | null {
  if (!cron) return null;
  try {
    return getPreviousRunTime(cron, now).toISOString();
  } catch {
    return "cron-unknown";
  }
}

/**
 * True when the task's mapped session already has a live native /goal for the
 * same objective. The worker may be gone while the goal judge keeps running —
 * in that case re-opening `opencode run` would duplicate the whole brief.
 */
function hasBlockingGoal(db: TaskDatabase, task: any): boolean {
  if (!task.J?.enabled) return false;
  const sid = (task.session_name ? db.getSessionMapping(task.session_name)?.session_id : null)
    ?? db.getTaskSessionId(task.name);
  const goal = readNativeGoalState(sid);
  if (!goal || goal.status !== "active") return false;
  const objective: string | undefined = task.J?.enabled ? task.J?.objective : undefined;
  return !objective || goal.objective === objective;
}

function reapWorkers(db: TaskDatabase, tasks: any[], now: Date): void {
  for (const run of db.getRunningTaskRuns()) {
    if (!run.pid) continue;
    const timeoutMs = tasks.find((t: any) => t.name === run.task_name)?.timeoutMs ?? 3600000;
    if (hasTaskRunTimedOut(run.started_at, timeoutMs, now)) {
      if (killWorkerProcessTree(run.pid)) {
        db.completeTaskRun(run.id, "failed", `Task timed out after ${timeoutMs}ms`, now.toISOString());
        log(`Terminated timed-out worker for "${run.task_name}" (PID ${run.pid})`, "error");
      }
      continue;
    }
    if (!isProcessAlive(run.pid)) {
      db.completeTaskRun(run.id, "failed", `Worker process (PID ${run.pid}) exited unexpectedly`, now.toISOString());
      log(`Reaped crashed worker for "${run.task_name}" (PID ${run.pid})`, "error");
    }
  }
}

/**
 * `schedule.on_close: stop` (continuous window tasks): stop a live worker as
 * soon as its window closes instead of letting it run until the wall-clock
 * timeout. Periodic tasks are unaffected.
 */
function enforceOnClose(db: TaskDatabase, tasks: any[], now: Date): void {
  for (const run of db.getRunningTaskRuns()) {
    if (!run.pid) continue;
    const task = tasks.find((t: any) => t.name === run.task_name);
    if (!task?.T?.continuous || task.B?.type !== "until_guard_closes") continue;
    const regime = new RegimeEvaluator({
      T: task.T, G: task.G, B: task.B, F: task.F, J: task.J, S: task.S,
    });
    if (regime.evaluateGuard(now)) continue;
    if (killWorkerProcessTree(run.pid)) {
      db.completeTaskRun(run.id, "failed", "Guard window closed (schedule.on_close: stop)", now.toISOString());
      log(`Stopped worker for "${run.task_name}": window closed (PID ${run.pid})`);
    }
  }
}

function hasTaskRunTimedOut(startedAt: string, timeoutMs: number, now = new Date()): boolean {
  const startedMs = new Date(startedAt).getTime();
  if (Number.isNaN(startedMs)) return false;
  return now.getTime() - startedMs > timeoutMs;
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function killWorkerProcessTree(pid: number): boolean {
  try {
    const pt = require("node:child_process").execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    const children = new Map<number, number[]>();
    for (const line of pt.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
    }
    const visit = (p: number) => {
      for (const c of children.get(p) ?? []) {
        visit(c);
        try { process.kill(c, "SIGKILL"); } catch {}
      }
    };
    visit(pid);
    process.kill(pid, "SIGKILL");
  } catch {
    return !isProcessAlive(pid);
  }
  return true;
}

function spawnWorker(cliPath: string, runId: string, isOneoff: boolean): number {
  const args = ["--exec-task", runId];
  if (isOneoff) args.push("--oneoff");
  const child = require("node:child_process").spawn(process.execPath, [cliPath, ...args], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (!child.pid) throw new Error("Failed to spawn worker process");
  return child.pid;
}

function log(message: string, level: "info" | "error" = "info"): void {
  console.log(`${new Date().toISOString()} ${level === "error" ? "[ERROR] " : ""}${message}`);
}
