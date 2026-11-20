import { TaskDatabase } from "../db.js";
import { readAllTasks } from "./read.js";

export async function execTask(runId: string, isOneoff: boolean): Promise<void> {
  const db = new TaskDatabase();
  try {
    let config: any;

    if (isOneoff) {
      const task = db.getOneoffTask(runId);
      if (!task) throw new Error(`One-off task not found: ${runId}`);
      config = {
        name: `oneoff-${task.id.slice(0, 8)}`,
        prompt: task.prompt,
        cwd: task.cwd,
        sessionName: task.session_name,
        model: task.model,
        agent: task.agent,
        permission: task.permission ? JSON.parse(task.permission) : undefined,
        timeoutMs: 3600000,
        G: {}, B: { type: "until_guard_closes" },
        F: { models: task.model ? [task.model] : [] },
        J: { enabled: false }, L: { enabled: false },
        S: { role: "worker", children: [], activation: "manual" },
      };
    } else {
      const run = db.getRunningTaskRuns().find((r) => r.id === runId);
      if (!run) throw new Error(`Task run not found: ${runId}`);
      const { tasks } = readAllTasks();
      const task = tasks.find((t) => t.name === run.task_name);
      if (!task) throw new Error(`Task not found: ${run.task_name}`);
      config = task;
    }

    await executeWorker(config, db, runId);
    db.completeTaskRun(runId, "completed");
  } catch (error) {
    console.error(`Task execution failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

async function executeWorker(config: any, db: TaskDatabase, runId: string): Promise<void> {
  const { spawn } = require("node:child_process");

  // Resolve model via 3-constant fallback
  const models: string[] = config.F?.models ?? (config.model ? [config.model] : []);
  const responseWait = config.F?.response_wait_sec ?? 45;
  const testCount = config.F?.test_count ?? 5;
  const testInterval = config.F?.test_interval_sec ?? 1800;

  let selected: string | null = null;
  for (let attempt = 1; attempt <= testCount; attempt++) {
    for (const model of models) {
      const available = await probeModel(model, responseWait);
      if (available) { selected = model; break; }
    }
    if (selected) break;
    if (attempt < testCount) await new Promise((r) => setTimeout(r, Math.min(testInterval, 5000)));
  }
  if (!selected) {
    console.log(`[${config.name}] No model available after ${testCount} sweeps — clean stop`);
    return;
  }

  // Resolve session via session_name map or create new
  const args = ["run", "--format", "json", "--model", selected];
  if (config.agent) args.push("--agent", config.agent);
  let goalSessionId: string | null = null;
  if (config.session_name) {
    const mapping = db.getSessionMapping(config.session_name);
    if (mapping) { args.push("--session", mapping.session_id); goalSessionId = mapping.session_id; }
    else args.push("--title", config.session_name);
  } else {
    args.push("--title", `${config.name} - ${new Date().toISOString()}`);
  }

  // Native /goal injection happens AFTER the child has started: OpenCode's goal
  // plugin pauses goals found active at process start ("left by an earlier process").
  // Injecting before spawn would therefore be immediately overwritten.
  const goalObjective: string | undefined = config.J?.enabled ? config.J?.objective : undefined;
  let goalInjected = false;
  if (config.permission) process.env.OPENCODE_PERMISSION = JSON.stringify(config.permission);
  // timeout is enforced by the scheduler's SIGKILL reaper, not by `opencode run` (no such flag)
  args.push(config.prompt);

  const cwd = expandPath(config.cwd);

  // NO built-in loop. The loop is an OPTION disabled by default (config.L.loop.enabled=false).
  // Continuity is driven by the native /goal judge: when the agent goes idle, OpenCode
  // re-prompts it toward the active goal. The worker simply launches one opencode run
  // in the persistent session; the scheduler re-invokes on the next tick if needed.
  const child = spawn(getOpenCodeBin(), args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        const sid = ev.sessionID ?? ev.properties?.sessionID ?? ev.properties?.info?.id;
        if (sid?.startsWith?.("ses_") && config.session_name) {
          db.upsertSessionMapping(config.session_name, sid, config.name);
          db.setTaskRunSessionId(runId, sid);
          // Inject the native /goal AFTER the child has started (the goal plugin
          // pauses goals found active at process startup). Once per worker.
          if (!goalInjected && goalObjective) {
            goalInjected = true;
            setNativeGoal(sid, goalObjective, config.name);
          }
        }
      } catch {}
    }
  });
  child.stderr.on("data", (d: Buffer) => console.error(`[${config.name}] ${d.toString()}`));
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
}

function checkWindow(cwd: string): boolean {
  // The DSI window script is the single source of truth. This machine has no
  // `python` alias — only `python3`. Try both so the supervisor never mistakes
  // a missing interpreter for a closed window (which caused premature exits).
  const script = resolve(cwd, "scripts", "check_window.py");
  for (const py of ["python3", "python"]) {
    try {
      require("node:child_process").execFileSync(py, [script], { encoding: "utf8", timeout: 10000 });
      return true; // exit 0 = window open
    } catch (err: any) {
      // exit code 1 = window genuinely closed → stop; ENOENT = interpreter missing → try next
      if (err?.status === 1) return false;
      if (err?.code === "ENOENT") continue;
      return false; // fail-safe on any other error
    }
  }
  return false;
}

import { homedir } from "node:os";
import { resolve } from "node:path";

function getOpenCodeBin(): string {
  return process.env.OPENCODE_BIN ?? resolve(homedir(), ".opencode", "bin", "opencode");
}

/**
 * Inject the NATIVE OpenCode /goal into a session through the same public API
 * the TUI itself uses: POST /api/session/:id/command {name:"goal", text}.
 * The objective comes from the task MD frontmatter (goal.objective) — no SQL,
 * no manual storage writes, no bricolage.
 */
function setNativeGoal(sessionId: string, objective: string, taskName: string): void {
  try {
    const payload = JSON.stringify({ name: "goal", text: objective });
    require("node:child_process").execFileSync(
      getOpenCodeBin(),
      ["api", "POST", `/api/session/${sessionId}/command`, "--data", payload],
      { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }
    );
    console.log(`[${taskName}] native /goal injected into ${sessionId}`);
  } catch (err: any) {
    const detail = err?.stderr?.toString?.()?.slice(0, 200) ?? String(err).slice(0, 200);
    console.error(`[${taskName}] FAILED to inject native /goal: ${detail}`);
  }
}

function expandPath(p: string): string {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

async function probeModel(model: string, timeoutSec: number): Promise<boolean> {
  try {
    const result = require("node:child_process").execFileSync(
      getOpenCodeBin(), ["models"], { encoding: "utf8", timeout: timeoutSec * 1000 }
    );
    return result.includes(model);
  } catch {
    return false;
  }
}
