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
  if (config.session_name) {
    const mapping = db.getSessionMapping(config.session_name);
    if (mapping) args.push("--session", mapping.session_id);
    else args.push("--title", config.session_name);
  } else {
    args.push("--title", `${config.name} - ${new Date().toISOString()}`);
  }
  if (config.permission) process.env.OPENCODE_PERMISSION = JSON.stringify(config.permission);
  // timeout is enforced by the scheduler's SIGKILL reaper, not by `opencode run` (no such flag)
  args.push(config.prompt);

  const cwd = expandPath(config.cwd);
  const startedAt = Date.now();
  const budgetMs = config.timeoutMs ?? 3600000;

  // Continuation prompt: keeps the SAME session alive across turns instead of
  // re-injecting the full task prompt each time. The native /goal judge and the
  // DSI window script decide when to keep going vs stop cleanly.
  const continuation = [
    "Continue autonomously toward your active goal in this same session.",
    "1) Run `python scripts/check_window.py`. If the DSI window is CLOSED: flush all atomic checkpoints, terminate remote GPU jobs cleanly, empty CUDA cache, and STOP.",
    "2) Evaluate the goal: if the verified leakage-free k=2 cross-fitted gate is >= 0.765, report the final state and STOP.",
    "3) Otherwise keep researching: pick the next concrete experiment (pre-filter candidates, extract, guard, integrate) and EXECUTE it. Never merely report that work remains.",
  ].join(" ");

  let turn = 0;
  while (true) {
    // Hard wall-clock budget (scheduler deadline).
    if (Date.now() - startedAt >= budgetMs) {
      console.log(`[${config.name}] Budget ${budgetMs}ms reached — clean stop`);
      break;
    }

    // Guard: DSI window. If closed, stop cleanly instead of relaunching.
    const windowOpen = checkWindow(cwd);
    if (!windowOpen) {
      console.log(`[${config.name}] DSI window closed — flush checkpoints and clean stop`);
      break;
    }

    const prompt = turn === 0 ? config.prompt : continuation;
    const turnArgs = [...args.slice(0, -1), prompt]; // replace trailing prompt
    const child = spawn(getOpenCodeBin(), turnArgs, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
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
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d: Buffer) => console.error(`[${config.name}] ${d.toString()}`));
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    turn++;
    // Brief pause before the next turn to avoid a tight relaunch loop.
    await new Promise((r) => setTimeout(r, 5000));
  }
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
