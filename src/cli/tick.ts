import { resolve } from "node:path";
import { TaskDatabase } from "../db.js";
import {
  getOpenWindowStart,
  getPreviousRunTime,
  isWrapUpDue,
  remainingBeforeHardStop,
  RegimeEvaluator,
} from "../scheduler.js";
import { readNativeGoalState } from "./list.js";
import { decideLaunch, type PromptMode } from "./launch-guard.js";
import { abortSession, sendGoalCommand, sendSessionPrompt } from "./opencode-api.js";
import {
  graceSecondsToMs,
  gracefulStopProcessTree,
  type StopOutcome,
} from "./stop.js";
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
  /** Overrides `wrap_up.grace_seconds` for SIGTERM -> SIGKILL (default 15s). */
  gracefulStopMs?: number;
  /** Injectable graceful stop (tests never signal real processes). */
  gracefulStop?: (pid: number, graceMs: number) => Promise<StopOutcome>;
  /** Injectable wrap-up prompt delivery (defaults to the OpenCode API). */
  sendWrapUp?: (sessionId: string, prompt: string) => boolean;
  /** Injectable /goal pause (defaults to the OpenCode API). */
  pauseGoal?: (sessionId: string) => boolean;
  /** Injectable session abort — kills the in-flight turn and its shells. */
  abortSession?: (sessionId: string) => boolean;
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

    await reapWorkers(db, tasks, now, opts);
    sendWrapUps(db, tasks, now, opts);
    await enforceOnClose(db, tasks, now, opts);

    for (const task of tasks) {
      if (!task.enabled) continue;

      const regime = new RegimeEvaluator({
        T: task.T,
        G: task.G,
        B: task.B,
        F: task.F,
        J: task.J,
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
      const pausedGoalReason = recoverableGoalPauseReason(db, task, lastRun);
      const recoveryEligible =
        !continuous && (lastRun?.status === "failed" || Boolean(pausedGoalReason));
      const due = cronDue || recoveryEligible;

      const decision = decideLaunch({
        now,
        due,
        guardOpen,
        activeRun: db.hasRunningTask(task.name),
        activeGoal: hasBlockingGoal(db, task),
        pausedGoalReason,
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

function resolveRunSessionId(db: TaskDatabase, task: any, run: any): string | null {
  return (
    run.session_id ??
    (task?.session_name ? db.getSessionMapping(task.session_name)?.session_id ?? null : null) ??
    (task?.name ? db.getTaskSessionId(task.name) : null)
  );
}

/**
 * Recoverable judge pauses (NOT user or system stops). `opencode.goal` pauses
 * on every verdict other than continue/done/wait, including a "Goal not met:"
 * reason caused by a transient external blocker. Those must re-open a bounded
 * resume worker; explicit user/system pauses stay terminal.
 */
const RECOVERABLE_GOAL_PAUSE_RE =
  /^(Goal not met:|Reached the limit of \d+ rounds$|Not making progress:|The goal reviewer gave no usable verdict$|The goal reviewer's request is too large for the model$|Nothing ran for \d+ minutes)/i;

function recoverableGoalPauseReason(db: TaskDatabase, task: any, lastRun: any): string | null {
  if (!task.J?.enabled) return null;
  const sid = resolveRunSessionId(db, task, lastRun ?? {});
  if (!sid) return null;
  const goal = readNativeGoalState(sid);
  if (!goal || goal.status !== "paused") return null;
  if (typeof goal.objective === "string" && task.J?.objective && goal.objective !== task.J.objective) return null;
  const reason = typeof goal.reason === "string" ? goal.reason : "";
  return RECOVERABLE_GOAL_PAUSE_RE.test(reason) ? reason : null;
}

async function reapWorkers(db: TaskDatabase, tasks: any[], now: Date, opts: TickOptions): Promise<void> {
  for (const run of db.getRunningTaskRuns()) {
    if (!run.pid) continue;
    const task = tasks.find((t: any) => t.name === run.task_name);
    const timeoutMs = task?.timeoutMs ?? 3600000;
    if (hasTaskRunTimedOut(run.started_at, timeoutMs, now)) {
      // Timeout reaping is graceful too: a wrap-up already fired minutes ago,
      // so the worker gets SIGTERM + grace before anything is SIGKILLed.
      await shutdownWorker(db, task, run, `Task timed out after ${timeoutMs}ms`, now, opts);
      continue;
    }
    if (!isProcessAlive(run.pid)) {
      db.completeTaskRun(run.id, "failed", `Worker process (PID ${run.pid}) exited unexpectedly`, now.toISOString());
      log(`Reaped crashed worker for "${run.task_name}" (PID ${run.pid})`, "error");
    }
  }
}

/**
 * Graceful wrap-up: when a run is still active and the remaining time before
 * its hard stop (window close or wall-clock timeout) falls inside
 * `wrap_up.minutes`, inject the wrap-up prompt EXACTLY ONCE per run and stamp
 * `task_runs.wrap_up_sent_at`. Enabled by default for windowed/timed tasks.
 */
function sendWrapUps(db: TaskDatabase, tasks: any[], now: Date, opts: TickOptions): void {
  const send = opts.sendWrapUp ?? sendSessionPrompt;
  for (const run of db.getRunningTaskRuns()) {
    if (run.wrap_up_sent_at) continue;
    const task = tasks.find((t: any) => t.name === run.task_name);
    const wrapUp = task?.wrapUp;
    if (!task || !wrapUp?.enabled) continue;

    const regime = new RegimeEvaluator({
      T: task.T, G: task.G, B: task.B, F: task.F, J: task.J,
    });
    // A closed window means enforceOnClose owns the shutdown this tick; never
    // waste the one-shot wrap-up on a run that is already being stopped.
    if (!regime.evaluateGuard(now)) continue;
    const budgetRemainingMs = task.B?.type === "unlimited" ? Infinity : regime.getRemainingBudget(now);
    const remainingMs = remainingBeforeHardStop({
      now,
      startedAt: run.started_at,
      timeoutMs: task.timeoutMs ?? 3600000,
      budgetRemainingMs,
    });
    if (!isWrapUpDue(remainingMs, wrapUp)) continue;

    const sid = resolveRunSessionId(db, task, run);
    if (!sid) {
      log(`Wrap-up due for "${task.name}" but no OpenCode session is known yet — will retry next tick`);
      continue;
    }
    if (!send(sid, wrapUp.prompt)) {
      log(`Wrap-up injection FAILED for "${task.name}" in ${sid} — will retry next tick`, "error");
      continue;
    }
    db.markWrapUpSent(run.id, now.toISOString());
    const minutesLeft = Math.max(0, Math.round(remainingMs / 60_000));
    log(
      `Wrap-up prompt sent for "${task.name}" (${minutesLeft}m before hard stop, run ${run.id}, ${sid}) — one-shot`
    );
  }
}

/**
 * `schedule.on_close: stop` (continuous window tasks): stop a live worker as
 * soon as its window closes. Shutdown is graceful — pause /goal, SIGTERM,
 * `wrap_up.grace_seconds` (default 15s) grace, SIGKILL only if the worker is
 * still alive. Periodic tasks are unaffected.
 */
async function enforceOnClose(db: TaskDatabase, tasks: any[], now: Date, opts: TickOptions): Promise<void> {
  for (const run of db.getRunningTaskRuns()) {
    if (!run.pid) continue;
    const task = tasks.find((t: any) => t.name === run.task_name);
    if (!task?.T?.continuous || task.B?.type !== "until_guard_closes") continue;
    const regime = new RegimeEvaluator({
      T: task.T, G: task.G, B: task.B, F: task.F, J: task.J,
    });
    if (regime.evaluateGuard(now)) continue;
    await shutdownWorker(db, task, run, "Guard window closed (schedule.on_close: stop)", now, opts);
  }
}

/**
 * Shared graceful shutdown of one run: pause the native /goal first (so the
 * judge stops steering the session), abort the live session (so OpenCode tears
 * down the in-flight turn and the background shells SIGTERM cannot reach),
 * SIGTERM the worker tree, wait the grace period, SIGKILL only if it is still
 * alive, then record the terminal state.
 */
async function shutdownWorker(
  db: TaskDatabase,
  task: any,
  run: any,
  reason: string,
  now: Date,
  opts: TickOptions
): Promise<void> {
  const details: string[] = [];
  const sid = resolveRunSessionId(db, task, run);
  if (sid) {
    const pause = opts.pauseGoal ?? ((id: string) => sendGoalCommand(id, "pause"));
    if (pause(sid)) details.push(`paused /goal in ${sid}`);
    // SIGTERM kills the `opencode run` CLI only; the server keeps owning the
    // session and its opencode-pty shells survive. Abort it explicitly.
    const abort = opts.abortSession ?? abortSession;
    if (abort(sid)) details.push(`aborted session ${sid}`);
  }

  const graceMs = opts.gracefulStopMs ?? graceSecondsToMs(task?.wrapUp?.graceSeconds);
  const stop = opts.gracefulStop ?? ((pid: number, grace: number) => gracefulStopProcessTree(pid, { graceMs: grace }));
  const outcome: StopOutcome = run.pid ? await stop(run.pid, graceMs) : "skipped";
  details.push(
    outcome === "killed"
      ? `SIGTERM + ${graceMs}ms grace + SIGKILL`
      : outcome === "terminated"
        ? `SIGTERM (exited within ${graceMs}ms grace)`
        : `worker ${outcome}`
  );

  db.completeTaskRun(run.id, "failed", `${reason} [${details.join("; ")}]`, now.toISOString());
  log(`Stopped worker for "${run.task_name}": ${reason} (PID ${run.pid}, ${details.join("; ")})`);
}

function hasTaskRunTimedOut(startedAt: string, timeoutMs: number, now = new Date()): boolean {
  const startedMs = new Date(startedAt).getTime();
  if (Number.isNaN(startedMs)) return false;
  return now.getTime() - startedMs > timeoutMs;
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Back-compat re-export: cancel.ts used to import this from tick.ts.
export { killWorkerProcessTree } from "./stop.js";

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
