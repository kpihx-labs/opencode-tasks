import { TaskDatabase } from "../db.js";
import { RegimeEvaluator, isDue } from "../scheduler.js";
import { readAllTasks } from "./read.js";
import { parseTimeout } from "./parse.js";

const SCHEDULER_PATH = new URL(import.meta.url).pathname;

export async function runTick(): Promise<void> {
  const db = new TaskDatabase();
  try {
    const staleCount = db.cleanupStaleRuns();
    if (staleCount > 0) log(`Cleaned up ${staleCount} stale running record(s)`);

    const { tasks, errors } = readAllTasks();
    for (const { file, error } of errors) log(`Error parsing task file "${file}": ${error}`, "error");

    reapWorkers(db, tasks);

    for (const task of tasks) {
      if (!task.enabled) continue;
      if (db.hasRunningTask(task.name)) continue;
      const lastRun = db.getLastSuccessfulTaskRun(task.name);
      if (!isDue(task.when, lastRun?.startedAt)) continue;

      const regime = new RegimeEvaluator({
        T: { cron: task.when }, G: task.G, B: task.B,
        F: task.F, J: task.J, L: task.L, S: task.S,
      });
      if (!regime.evaluateGuard()) {
        log(`Task "${task.name}" skipped: guard not satisfied`);
        continue;
      }

      log(`Spawning worker for recurring task: ${task.name}`);
      const run = db.createTaskRun(task.name);
      try {
        const pid = spawnWorker(SCHEDULER_PATH, run.id, false);
        db.setTaskRunPid(run.id, pid);
        log(`  Worker spawned (PID ${pid}, run ${run.id})`);
      } catch (err) {
        db.completeTaskRun(run.id, "failed", { error: `Failed to spawn worker: ${err}` });
        log(`  Failed to spawn worker: ${err}`, "error");
      }
    }

    for (const task of db.getDueOneoffTasks()) {
      if (db.hasRunningOneoffTask(task.id)) continue;
      log(`Spawning worker for one-off task: ${task.description} (${task.id})`);
      db.updateOneoffTaskStatus(task.id, "running");
      try {
        const pid = spawnWorker(SCHEDULER_PATH, task.id, true);
        db.updateOneoffTaskStatus(task.id, "running", { pid });
        log(`  Worker spawned (PID ${pid})`);
      } catch (err) {
        db.updateOneoffTaskStatus(task.id, "failed", { error: `Failed to spawn worker: ${err}` });
        log(`  Failed to spawn worker: ${err}`, "error");
      }
    }
  } finally {
    // keep DB open for the process lifetime
  }
}

function reapWorkers(db: any, tasks: any[]): void {
  for (const run of db.getRunningTaskRuns()) {
    if (!run.pid) continue;
    const timeoutMs = tasks.find((t: any) => t.name === run.taskName)?.timeoutMs ?? 3600000;
    if (hasTaskRunTimedOut(run.startedAt, timeoutMs)) {
      if (killWorkerProcessTree(run.pid)) {
        db.completeTaskRun(run.id, "failed", { error: `Task timed out after ${timeoutMs}ms` });
        log(`Terminated timed-out worker for "${run.taskName}" (PID ${run.pid})`, "error");
      }
      continue;
    }
    if (!isProcessAlive(run.pid)) {
      db.completeTaskRun(run.id, "failed", { error: `Worker process (PID ${run.pid}) exited unexpectedly` });
      log(`Reaped crashed worker for "${run.taskName}" (PID ${run.pid})`, "error");
    }
  }
}

function hasTaskRunTimedOut(startedAt: string, timeoutMs: number, now = new Date()): boolean {
  return now.getTime() - new Date(startedAt).getTime() > timeoutMs;
}
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function killWorkerProcessTree(pid: number): boolean {
  try {
    const pt = require("node:child_process").execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    const children = new Map<number, number[]>();
    for (const line of pt.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
    }
    const visit = (p: number) => { for (const c of children.get(p) ?? []) { visit(c); try { process.kill(c, "SIGKILL"); } catch {} } };
    visit(pid);
    process.kill(pid, "SIGKILL");
  } catch { return !isProcessAlive(pid); }
  return true;
}
function spawnWorker(schedulerPath: string, runId: string, isOneoff: boolean): number {
  const args = ["--exec-task", runId];
  if (isOneoff) args.push("--oneoff");
  const child = require("node:child_process").spawn(process.execPath, [schedulerPath, ...args], { detached: true, stdio: "ignore" });
  child.unref();
  if (!child.pid) throw new Error("Failed to spawn worker process");
  return child.pid;
}
function log(message: string, level: "info" | "error" = "info"): void {
  console.log(`${new Date().toISOString()} ${level === "error" ? "[ERROR] " : ""}${message}`);
}
