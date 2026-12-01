import { resolve } from "node:path";
import { homedir } from "node:os";
import { TaskDatabase } from "../db.js";
import { RegimeEvaluator } from "../scheduler.js";
import { readAllTasks } from "./read.js";
import { execTask } from "./exec.js";
import { killWorkerProcessTree } from "./tick.js";

const CLI_ENTRY_PATH = resolve(import.meta.dirname, "..", "dist", "cli.js");

function getOpenCodeArgsPrefix(): string[] {
  const server = process.env.OPENCODE_SERVER_URL;
  return server ? ["--server", server] : [];
}

function sendGoalCommand(sessionId: string, text: "pause" | "resume"): boolean {
  try {
    const bin = process.env.OPENCODE_BIN ?? resolve(homedir(), ".opencode", "bin", "opencode");
    const payload = JSON.stringify({ name: "goal", text });
    require("node:child_process").execFileSync(
      bin,
      [...getOpenCodeArgsPrefix(), "api", "POST", `/api/session/${sessionId}/command`, "--data", payload],
      { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] }
    );
    return true;
  } catch {
    return false;
  }
}

export async function pauseTask(
  taskName: string,
  opts: { kill?: boolean; reason?: string } = {}
): Promise<{ ok: boolean; message: string; details: string[] }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found`, details: [] };
  }

  const db = new TaskDatabase();
  try {
    db.setTaskState(taskName, "paused", opts.reason ?? "Paused via CLI");
    const details: string[] = [];

    if (opts.kill !== false) {
      const running = db.getRunningRunsForTask(taskName);
      for (const run of running) {
        if (run.pid) {
          killWorkerProcessTree(run.pid);
          details.push(`killed PID ${run.pid}`);
        }
        db.completeTaskRun(run.id, "failed", opts.reason ?? "Paused by user");
      }
      const sid = db.getTaskSessionId(taskName);
      if (sid && sendGoalCommand(sid, "pause")) {
        details.push(`paused /goal in ${sid}`);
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
  opts: { pause?: boolean } = {}
): Promise<{ ok: boolean; message: string }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return { ok: false, message: `Task "${taskName}" not found` };
  }

  const db = new TaskDatabase();
  try {
    const details: string[] = [];
    for (const run of db.getRunningRunsForTask(taskName)) {
      if (run.pid) {
        killWorkerProcessTree(run.pid);
        details.push(`killed PID ${run.pid}`);
      }
      db.completeTaskRun(run.id, "failed", "Cancelled by user");
    }
    const sid = db.getTaskSessionId(taskName);
    if (sid && sendGoalCommand(sid, "pause")) {
      details.push(`paused /goal in ${sid}`);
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
        S: task.S,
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
