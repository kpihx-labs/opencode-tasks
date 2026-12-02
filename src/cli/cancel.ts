import { resolve } from "node:path";
import { TaskDatabase } from "../db.js";
import { RegimeEvaluator } from "../scheduler.js";
import { readAllTasks } from "./read.js";
import { execTask } from "./exec.js";
import { abortSession, sendGoalCommand } from "./opencode-api.js";
import { graceSecondsToMs, gracefulStopProcessTree, type StopOutcome } from "./stop.js";

const CLI_ENTRY_PATH = resolve(import.meta.dirname, "..", "dist", "cli.js");

/**
 * Stop-path side effects, injectable so tests never talk to a live server or
 * signal a real process tree.
 */
export interface StopHooks {
  /** Native /goal control (`pause` before a stop, `resume` after). */
  goalCommand?: (sessionId: string, text: "pause" | "resume") => boolean;
  /** Session abort: tears down the in-flight turn and its background shells. */
  abortSession?: (sessionId: string) => boolean;
  /** SIGTERM -> grace -> SIGKILL on the worker tree. */
  gracefulStop?: (pid: number, graceMs: number) => Promise<StopOutcome>;
}

function resolveStopHooks(opts: StopHooks): Required<StopHooks> {
  return {
    goalCommand: opts.goalCommand ?? sendGoalCommand,
    abortSession: opts.abortSession ?? abortSession,
    gracefulStop:
      opts.gracefulStop ??
      ((pid: number, graceMs: number) => gracefulStopProcessTree(pid, { graceMs })),
  };
}

/** Human-readable description of a graceful stop outcome for CLI details. */
function describeStop(pid: number | null, outcome: StopOutcome, graceMs: number): string {
  switch (outcome) {
    case "killed":
      return `SIGKILLed PID ${pid} (still alive after ${graceMs}ms grace)`;
    case "terminated":
      return `SIGTERMed PID ${pid} (exited within ${graceMs}ms grace)`;
    case "already-dead":
      return `PID ${pid} already gone`;
    default:
      return pid ? `no signal sent to PID ${pid}` : "no worker PID";
  }
}

export async function pauseTask(
  taskName: string,
  // `graceMs` overrides the task's `wrap_up.grace_seconds` for SIGTERM -> SIGKILL.
  opts: { kill?: boolean; reason?: string; graceMs?: number } & StopHooks = {}
): Promise<{ ok: boolean; message: string; details: string[] }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found`, details: [] };
  }

  const hooks = resolveStopHooks(opts);
  const db = new TaskDatabase();
  try {
    db.setTaskState(taskName, "paused", opts.reason ?? "Paused via CLI");
    const details: string[] = [];

    if (opts.kill !== false) {
      // Default grace comes from the task's `wrap_up.grace_seconds` (15s).
      const graceMs = opts.graceMs ?? graceSecondsToMs(task.wrapUp?.graceSeconds);
      // Pause the native /goal FIRST so the judge cannot steer new work while
      // the worker drains, then ask the worker tree to stop gracefully.
      const sid = db.getTaskSessionId(taskName);
      if (sid && hooks.goalCommand(sid, "pause")) {
        details.push(`paused /goal in ${sid}`);
      }
      // Abort the live session too: SIGTERM only kills the `opencode run` CLI,
      // while the server keeps the session (and its background shells) alive.
      if (sid && hooks.abortSession(sid)) {
        details.push(`aborted session ${sid}`);
      }
      const running = db.getRunningRunsForTask(taskName);
      for (const run of running) {
        const outcome = run.pid ? await hooks.gracefulStop(run.pid, graceMs) : "skipped";
        details.push(describeStop(run.pid, outcome, graceMs));
        db.completeTaskRun(run.id, "failed", opts.reason ?? "Paused by user");
      }
    }

    const suffix = details.length ? ` (${details.join(", ")})` : "";
    return { ok: true, message: `Task "${taskName}" paused${suffix}`, details };
  } finally {
    db.close();
  }
}

export async function resumeTask(
  taskName: string,
  opts: { resumeGoal?: boolean; freshSession?: boolean; reason?: string } = {}
): Promise<{ ok: boolean; message: string; details: string[] }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found`, details: [] };
  }

  const db = new TaskDatabase();
  try {
    db.setTaskState(taskName, "active", opts.reason ?? "Resumed via CLI");
    const details: string[] = [];
    if (opts.freshSession) {
      // Clear first: --goal cannot meaningfully resume in a session we are
      // about to discard, and the next launch will create a fresh one.
      const cleared = db.deleteSessionMappingsForTask(taskName);
      details.push(
        cleared > 0
          ? `cleared ${cleared} session mapping(s) — fresh session on next run`
          : "fresh session on next run"
      );
    }
    if (opts.resumeGoal && !opts.freshSession) {
      const sid = db.getTaskSessionId(taskName);
      if (sid && sendGoalCommand(sid, "resume")) {
        details.push(`resumed /goal in ${sid}`);
      }
    }
    const suffix = details.length ? ` (${details.join(", ")})` : "";
    return { ok: true, message: `Task "${taskName}" active${suffix}`, details };
  } finally {
    db.close();
  }
}

export async function cancelTaskRunByName(
  taskName: string,
  // `graceMs` overrides the task's `wrap_up.grace_seconds` for SIGTERM -> SIGKILL.
  opts: { pause?: boolean; graceMs?: number } & StopHooks = {}
): Promise<{ ok: boolean; message: string }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found` };
  }

  const hooks = resolveStopHooks(opts);
  const db = new TaskDatabase();
  try {
    const details: string[] = [];
    // Default grace comes from the task's `wrap_up.grace_seconds` (15s).
    const graceMs = opts.graceMs ?? graceSecondsToMs(task.wrapUp?.graceSeconds);
    const sid = db.getTaskSessionId(taskName);
    // Pause the goal before stopping the worker: graceful drain, no new turns.
    if (sid && hooks.goalCommand(sid, "pause")) {
      details.push(`paused /goal in ${sid}`);
    }
    // Abort the session as well — SIGTERM on the CLI PID leaves the session's
    // background shells (opencode-pty) running on the server.
    if (sid && hooks.abortSession(sid)) {
      details.push(`aborted session ${sid}`);
    }
    for (const run of db.getRunningRunsForTask(taskName)) {
      const outcome = run.pid ? await hooks.gracefulStop(run.pid, graceMs) : "skipped";
      details.push(describeStop(run.pid, outcome, graceMs));
      db.completeTaskRun(run.id, "failed", "Cancelled by user");
    }
    if (opts.pause) {
      db.setTaskState(taskName, "paused", "Cancelled and paused via CLI");
      details.push("schedule paused");
    }
    if (!details.length) {
      return { ok: true, message: `No running worker or active /goal for "${taskName}"` };
    }
    return { ok: true, message: `Cancelled "${taskName}" (${details.join(", ")})` };
  } finally {
    db.close();
  }
}

export async function runTaskNow(
  taskName: string,
  opts: { force?: boolean; wait?: boolean; model?: string; agent?: string; freshSession?: boolean } = {}
): Promise<{ ok: boolean; message: string; runId?: string; pid?: number }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found` };
  }

  const db = new TaskDatabase();
  try {
    if (db.hasRunningTask(taskName)) {
      return { ok: false, message: `Task "${taskName}" already has a running worker` };
    }

    if (!opts.force) {
      if (!task.enabled) {
        return {
          ok: false,
          message: `Task "${taskName}" is paused (use \`opencode-task resume ${taskName}\` or pass \`--force\`)`,
        };
      }
      const regime = new RegimeEvaluator({
        T: task.T,
        G: task.G,
        B: task.B,
        F: task.F,
        J: task.J,
      });
      if (!regime.evaluateGuard()) {
        return {
          ok: false,
          message: `Task "${taskName}" guard window is currently closed (pass \`--force\` to override)`,
        };
      }
    }

    // --new drops the mapping before the worker resolves its session, so both
    // detached and --wait launches create a brand-new OpenCode session.
    const freshNote = opts.freshSession ? " (fresh session)" : "";
    if (opts.freshSession) db.deleteSessionMappingsForTask(taskName);

    const run = db.createTaskRun(taskName);
    if (opts.wait) {
      db.setTaskRunPid(run.id, process.pid);
      db.close();
      if (opts.model) process.env.OPENCODE_TASKS_OVERRIDE_MODEL = opts.model;
      if (opts.agent) process.env.OPENCODE_TASKS_OVERRIDE_AGENT = opts.agent;
      await execTask(run.id, false);
      return { ok: true, message: `Task "${taskName}" finished (run ${run.id})${freshNote}`, runId: run.id };
    }

    const childEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
    if (opts.model) childEnv.OPENCODE_TASKS_OVERRIDE_MODEL = opts.model;
    if (opts.agent) childEnv.OPENCODE_TASKS_OVERRIDE_AGENT = opts.agent;

    const child = require("node:child_process").spawn(process.execPath, [CLI_ENTRY_PATH, "--exec-task", run.id], {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    });
    child.unref();
    if (!child.pid) {
      db.completeTaskRun(run.id, "failed", "Failed to spawn worker process");
      return { ok: false, message: `Failed to spawn worker for "${taskName}"` };
    }
    db.setTaskRunPid(run.id, child.pid);
    return {
      ok: true,
      message: `Spawned "${taskName}" (PID ${child.pid}, run ${run.id})${freshNote}`,
      runId: run.id,
      pid: child.pid,
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export async function setTaskEnabled(taskName: string, enabled: boolean, reason?: string): Promise<string> {
  const res = enabled
    ? await resumeTask(taskName, { reason })
    : await pauseTask(taskName, { reason });
  return res.message;
}

export async function cancelTask(taskName: string): Promise<string> {
  const res = await cancelTaskRunByName(taskName);
  return res.message;
}
